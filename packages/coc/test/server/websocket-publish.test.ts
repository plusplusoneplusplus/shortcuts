/**
 * ProcessWebSocketServer publishing.
 *
 * Server events feed the change feed (`onProcessEvent`, behind
 * EventService.Watch) and, for git-changed, the git-info cache. `/ws` clients
 * get only `process-updated` (the dashboard's browser-control relay settles a
 * finished turn on it); everything else reaches clients through Watch.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { FrontPageSockets } from '../../src/server/streaming/front-page-sockets';
import { ProcessWebSocketServer, type ServerMessage } from '../../src/server/streaming/websocket';

describe('ProcessWebSocketServer publishing', () => {
    let server: ProcessWebSocketServer;
    /** What the `/ws` pages get. */
    let toPages: ReturnType<typeof vi.fn>;
    let published: Array<{ message: ServerMessage; workspaceId: string | undefined }>;

    beforeEach(() => {
        const pages = new FrontPageSockets('data');
        server = new ProcessWebSocketServer(pages);
        toPages = vi.fn();
        pages.listen(toPages);
        published = [];
        server.onProcessEvent((message, workspaceId) => published.push({ message, workspaceId }));
    });

    it('publishes git-changed to the change feed and git listeners, not to /ws clients', () => {
        const git = vi.fn();
        server.onGitChanged(git);

        server.broadcastGitChanged('ws-1', 'stage');

        expect(git).toHaveBeenCalledExactlyOnceWith('ws-1');
        expect(published).toEqual([{
            message: { type: 'git-changed', workspaceId: 'ws-1', trigger: 'stage', timestamp: expect.any(Number) },
            workspaceId: 'ws-1',
        }]);
        expect(toPages).not.toHaveBeenCalled();
    });

    it('publishes a refreshed git-info to the change feed without calling git listeners', () => {
        const git = vi.fn();
        server.onGitChanged(git);

        server.broadcastGitInfoRefreshed('ws-1');

        expect(git).not.toHaveBeenCalled();
        expect(published).toEqual([{
            message: { type: 'git-changed', workspaceId: 'ws-1', trigger: 'git-info-refresh', timestamp: expect.any(Number) },
            workspaceId: 'ws-1',
        }]);
    });

    it.each(['folder/file.md', '100%.md', 'literal%2Fname.md'])('publishes file events for %s unchanged, not to /ws clients', filePath => {
        server.broadcastFileEvent(filePath, { type: 'comment-added', filePath: '', comment: { id: 'c' } } as unknown as ServerMessage);

        expect(published).toHaveLength(1);
        expect((published[0].message as { filePath: string }).filePath).toBe(filePath);
        expect(toPages).not.toHaveBeenCalled();
    });

    it('publishes every event with its workspace, sending /ws clients only process-updated', () => {
        const topology = { type: 'workspace-topology-changed' as const, workspaceId: 'ws-a', action: 'updated' as const, timestamp: 1 };
        const added = { type: 'process-added' as const, process: { id: 'p', workspaceId: 'ws-a', status: 'running', promptPreview: '', startTime: '' } };
        const updated = { type: 'process-updated' as const, process: { ...added.process, status: 'completed' } };
        server.broadcastProcessEvent(topology);
        server.broadcastProcessEvent(added);
        server.broadcastProcessEvent(updated);

        expect(published.map(({ message, workspaceId }) => [message.type, workspaceId])).toEqual([
            ['workspace-topology-changed', 'ws-a'], ['process-added', 'ws-a'], ['process-updated', 'ws-a'],
        ]);
        expect(toPages.mock.calls).toEqual([[{ finish: { workspaceId: 'ws-a', processId: 'p' } }], [{ all: JSON.stringify(updated) }]]);
    });

    it.each<ServerMessage & { workspaceId: string }>([
        { type: 'tool-inventory-changed', workspaceId: 'ws-1', processId: 'proc-1', turnId: 'new-turn', state: 'pending' },
        { type: 'tasks-changed', workspaceId: 'ws-1', timestamp: 1 },
    ])('publishes $type unchanged with its workspace', message => {
        server.broadcastProcessEvent(message);

        expect(published).toEqual([{ message, workspaceId: 'ws-1' }]);
        expect(toPages).not.toHaveBeenCalled();
    });

    it('keeps publishing when a listener throws', () => {
        server.onProcessEvent(() => { throw new Error('boom'); });
        const after = vi.fn();
        server.onProcessEvent(after);

        server.broadcastGitChanged('ws-1', 'commit');

        expect(after).toHaveBeenCalledOnce();
    });
});

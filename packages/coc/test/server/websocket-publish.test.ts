/**
 * ProcessWebSocketServer publishing.
 *
 * Server events feed the change feed (`onProcessEvent`, behind
 * EventService.Watch) and, for git-changed, the git-info cache. `/ws` clients
 * get only `process-updated` (the dashboard's browser-control relay settles a
 * finished turn on it); everything else reaches clients through Watch.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ProcessWebSocketServer, type ServerMessage, type WSClient } from '../../src/server/streaming/websocket';

function createMockClient(id: string): WSClient {
    return { socket: {} as any, id, send: vi.fn(), close: vi.fn(), lastSeen: Date.now() };
}

function addClientToServer(server: ProcessWebSocketServer, client: WSClient): void {
    (server as any).clients.add(client);
}

describe('ProcessWebSocketServer publishing', () => {
    let server: ProcessWebSocketServer;
    let client: WSClient;
    let published: Array<{ message: ServerMessage; workspaceId: string | undefined }>;

    beforeEach(() => {
        server = new ProcessWebSocketServer();
        client = createMockClient('c1');
        addClientToServer(server, client);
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
        expect(client.send).not.toHaveBeenCalled();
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
        expect(client.send).not.toHaveBeenCalled();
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
        expect(client.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify(updated));
    });

    it('keeps publishing when a listener throws', () => {
        server.onProcessEvent(() => { throw new Error('boom'); });
        const after = vi.fn();
        server.onProcessEvent(after);

        server.broadcastGitChanged('ws-1', 'commit');

        expect(after).toHaveBeenCalledOnce();
    });
});

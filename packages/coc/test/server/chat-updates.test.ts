/**
 * createChatUpdates().move — the copy-and-archive move behind
 * ChatService.UpdateChat's project_id (pin, archive, resolve and folder are
 * covered end to end through the RPC in pin-archive-handler and
 * chat-folder-handler tests).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createChatUpdates, ChatUpdateError, type ChatUpdateStore } from '../../src/server/processes/chat-updates';
import type { ChatFolderGroupStore } from '../../src/server/processes/chat-folder-handler';
import { createMockProcessStore, type MockProcessStore } from './helpers/mock-process-store';

describe('createChatUpdates().move', () => {
    let store: MockProcessStore;
    let forkSpy: ReturnType<typeof vi.fn>;
    let broadcastSpy: ReturnType<typeof vi.fn>;
    let move: (id: string, workspaceId: string) => Promise<string>;

    beforeEach(async () => {
        store = createMockProcessStore();
        forkSpy = vi.fn().mockImplementation(async (sourceId: string, newId: string, _upTo: unknown, options: any) => {
            const source = store.processes.get(sourceId)!;
            const moved = {
                ...source, id: newId, sdkSessionId: undefined,
                metadata: { ...source.metadata, forkSourceId: sourceId, workspaceId: options.workspaceId },
                workingDirectory: options.workingDirectory,
            };
            store.processes.set(newId, moved as any);
            return moved;
        });
        (store as any).forkProcess = forkSpy;
        await store.registerWorkspace({ id: 'group-p', name: 'P', rootPath: '/tmp/data/repos/group-p' } as any);
        await store.addProcess({
            id: 'chat-1', type: 'chat', status: 'completed', startTime: new Date(), promptPreview: 'hello',
            title: 'Global chat', sdkSessionId: 'sdk-1', workingDirectory: '/tmp/global',
            metadata: { type: 'chat', workspaceId: 'global-workspace-00' },
        } as any);
        broadcastSpy = vi.fn();
        const updates = createChatUpdates({
            store: store as unknown as ChatUpdateStore,
            folders: {} as ChatFolderGroupStore,
            getWsServer: () => ({ broadcastProcessEvent: broadcastSpy }) as any,
        });
        move = updates.move;
    });

    it('copies the chat into the target workspace folder and archives the source', async () => {
        const movedId = await move('chat-1', 'group-p');
        expect(forkSpy).toHaveBeenCalledWith('chat-1', movedId, undefined, {
            workspaceId: 'group-p', workingDirectory: '/tmp/data/repos/group-p', keepTitle: true,
        });
        expect(store.processes.get(movedId)?.metadata?.workspaceId).toBe('group-p');
        const source = store.processes.get('chat-1')!;
        expect(source.archived).toBe(true);
        expect(source.metadata?.movedToProcessId).toBe(movedId);
        expect(broadcastSpy).toHaveBeenCalledWith(expect.objectContaining({
            type: 'process-added',
            process: expect.objectContaining({ id: movedId, workspaceId: 'group-p' }),
        }));
    });

    it('rejects a missing, unknown or same workspace, and an unknown chat', async () => {
        await expect(move('chat-1', ' ')).rejects.toMatchObject({ status: 400 });
        await expect(move('chat-1', 'nope')).rejects.toMatchObject({ status: 404 });
        await expect(move('chat-1', 'global-workspace-00')).rejects.toMatchObject({ status: 400 });
        await expect(move('missing', 'group-p')).rejects.toBeInstanceOf(ChatUpdateError);
        expect(forkSpy).not.toHaveBeenCalled();
    });

    it('refuses to move a running chat', async () => {
        store.processes.get('chat-1')!.status = 'running';
        await expect(move('chat-1', 'group-p')).rejects.toMatchObject({ status: 409 });
        expect(forkSpy).not.toHaveBeenCalled();
    });
});

/**
 * ChatActions: fork, queued-message delete and usage-limit retry, the logic
 * behind ChatService.ForkChat, DeleteMessage (queued id) and RetryNow.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createChatActions } from '../../src/server/processes/chat-actions';
import { createMockProcessStore } from './helpers/mock-process-store';
import type { MockProcessStore } from './helpers/mock-process-store';

describe('createChatActions', () => {
    let store: MockProcessStore;
    let broadcast: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        store = createMockProcessStore();
        (store as any).forkProcess = vi.fn().mockImplementation(async (sourceId: string, newId: string) => {
            const source = store.processes.get(sourceId)!;
            const forked = {
                ...source, id: newId, status: 'completed' as const, sdkSessionId: undefined, activeProviderSession: undefined,
                title: `[Fork] ${source.title || source.promptPreview}`, metadata: { ...source.metadata, forkSourceId: sourceId },
                startTime: new Date(),
            };
            store.processes.set(newId, forked as any);
            return forked;
        });
        broadcast = vi.fn();
    });

    const actions = (extra: Partial<Parameters<typeof createChatActions>[0]> = {}) =>
        createChatActions({ store: store as any, getWsServer: () => ({ broadcastProcessEvent: broadcast }) as any, ...extra });

    it('refuses to fork an unknown chat with 404', async () => {
        await expect(actions().fork('nonexistent')).rejects.toMatchObject({ status: 404 });
    });

    it('forks a chat without its provider session and announces it to the workspace', async () => {
        await store.addProcess({
            id: 'proc-1', type: 'chat', status: 'completed', startTime: new Date(), promptPreview: 'hello world',
            sdkSessionId: 'sdk-123', title: 'My Chat', metadata: { type: 'chat', workspaceId: 'ws-test' },
        });
        const forked = await actions().fork('proc-1');
        expect(forked.id).not.toBe('proc-1');
        expect(forked.sdkSessionId).toBeUndefined();
        expect(forked.title).toBe('[Fork] My Chat');
        expect(forked.metadata?.forkSourceId).toBe('proc-1');
        expect((store as any).forkProcess).toHaveBeenCalledWith('proc-1', expect.any(String));
        expect(broadcast).toHaveBeenCalledWith(expect.objectContaining({
            type: 'process-added',
            process: expect.objectContaining({ id: forked.id, workspaceId: 'ws-test' }),
        }));
    });

    it('fires a pending usage-limit retry, and reports when there is none', async () => {
        await store.addProcess({ id: 'proc-2', type: 'chat', status: 'failed', startTime: new Date(), promptPreview: 'x' });
        const retryNow = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
        const a = actions({ getUsageLimitRetry: () => ({ retryNow }) });
        expect(await a.retryUsageLimitNow('proc-2')).toBe(true);
        expect(await a.retryUsageLimitNow('proc-2')).toBe(false);
        expect(retryNow).toHaveBeenCalledWith('proc-2');
        expect(await actions().retryUsageLimitNow('proc-2')).toBe(false);
    });

    it('cancels the queue task a deleted queued message was handed to', async () => {
        await store.addProcess({ id: 'proc-3', type: 'chat', status: 'running', startTime: new Date(), promptPreview: 'x' });
        const cancelQueuedTask = vi.fn();
        await actions({ cancelQueuedTask }).deleteQueued('proc-3', 'm1');
        expect(cancelQueuedTask).toHaveBeenCalledWith('pending-proc-3-m1');
    });
});

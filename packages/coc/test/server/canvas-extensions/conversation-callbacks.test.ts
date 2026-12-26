import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { denyAllPermissions, type ISDKService } from '../../../src/agents';
import { createCanvasExtensionCallbacks } from '../../../src/server/canvas-extensions/conversation-callbacks';
import { canvasAgent, installExtension, startCanvasExtensions, type RunningCanvasExtensions } from '../../helpers/canvas-extensions';
import { CANVAS_COMPLETE_TIMEOUT_MS, MAX_CANVAS_COMPLETE_PROMPT_CHARS } from '../../../src/server/canvas-extensions/completion';
import { writeRepoPreferences } from '../../../src/server/preferences-handler';
import { createMockSDKService } from '../../helpers/mock-sdk-service';

const owner = { workspaceId: 'group-1', processId: 'conversation-1' };
const extensionKey = 'member-1:counter';

describe('canvas extension conversation callbacks', () => {
    let root: string, store: SqliteProcessStore, enabled: boolean;
    let callbacks: ReturnType<typeof createCanvasExtensionCallbacks>;
    let service: ReturnType<typeof createMockSDKService>['service'];
    let sendMessage: MockInstance<ISDKService['sendMessage']>;
    let resolveAiService: ReturnType<typeof vi.fn>;
    let log: ReturnType<typeof vi.fn>;

    beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), 'canvas-callbacks-'));
        store = new SqliteProcessStore({ dbPath: join(root, 'processes.db') });
        await store.registerWorkspace({ id: owner.workspaceId, name: 'Group', rootPath: root, virtual: true });
        for (const [id, workspaceId] of [[owner.processId, owner.workspaceId], ['sibling', 'other-workspace']]) {
            await store.addProcess({ id, type: 'chat', status: 'completed', promptPreview: 'Canvas',
                fullPrompt: 'Canvas', startTime: new Date(), workingDirectory: root,
                metadata: { type: 'chat', workspaceId, provider: 'copilot', mode: 'autopilot', model: 'gpt-6.1-sol' } });
        }
        enabled = true;
        service = createMockSDKService().service;
        sendMessage = vi.spyOn(service, 'sendMessage').mockResolvedValue({ success: true, response: 'One-shot answer' });
        resolveAiService = vi.fn(() => service);
        log = vi.fn();
        callbacks = createCanvasExtensionCallbacks({
            config: () => ({ canvasExtensions: { enabled } }), store, dataDir: root, resolveAiService, log,
        });
    });

    afterEach(async () => {
        store.close();
        vi.restoreAllMocks();
        await rm(root, { recursive: true, force: true });
    });

    it.each([
        ['copilot', 'gpt-6.1-sol'], ['codex', 'gpt-6.1-sol'], ['claude', 'sonnet'], ['freehand', 'provider/model'],
    ] as const)('uses the active %s conversation provider and model with no tools, ambient MCP or conversation turn', async (provider, model) => {
        await store.updateProcess(owner.processId, {
            metadata: { type: 'chat', workspaceId: owner.workspaceId, provider: 'copilot', model },
            activeProviderSession: { provider, segmentId: 'current', firstTurnIndex: 0 },
        });
        expect(await callbacks.ephemeralQuery(owner, extensionKey, 'How many?')).toEqual({ answer: 'One-shot answer' });
        expect(resolveAiService).toHaveBeenCalledExactlyOnceWith(provider);
        expect(sendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            prompt: 'How many?', model, workingDirectory: root, timeoutMs: CANVAS_COMPLETE_TIMEOUT_MS,
            loadDefaultMcpConfig: false, tools: undefined, onPermissionRequest: expect.any(Function),
        }));
        const options = sendMessage.mock.calls[0][0];
        expect(options.onPermissionRequest).toBe(denyAllPermissions);
        expect(options.sessionId).toBeUndefined();
        expect((await store.getProcess(owner.processId))?.conversationTurns ?? []).toEqual([]);
        expect(log).toHaveBeenCalledWith(expect.stringContaining(`canvas=${extensionKey}`));
    });

    it('uses the follow-up model policy, not the canvas quick-ask default, when the conversation has no model', async () => {
        await store.updateProcess(owner.processId, { metadata: { type: 'chat', workspaceId: owner.workspaceId } },
            (await store.getProcess(owner.processId))?.metadata);
        writeRepoPreferences(root, owner.workspaceId, { defaultModels: { followUp: 'gpt-6.1-sol', quickAsk: 'gpt-6-astra' } });
        await callbacks.ephemeralQuery(owner, extensionKey, 'Question');
        expect(sendMessage.mock.calls[0][0].model).toBe('gpt-6.1-sol');
        writeRepoPreferences(root, owner.workspaceId, { defaultModels: { quickAsk: 'gpt-6-astra' } });
        await callbacks.ephemeralQuery(owner, extensionKey, 'Question');
        expect(sendMessage.mock.calls[1][0].model).toBeUndefined();
    });

    it.each(['disabled', 'archived', 'deleted', 'wrong-workspace'])('rejects callbacks for a %s owner', async state => {
        if (state === 'disabled') enabled = false;
        if (state === 'archived') store.archiveProcess(owner.processId);
        if (state === 'deleted') await store.removeProcess(owner.processId);
        const target = state === 'wrong-workspace' ? { ...owner, workspaceId: 'other-workspace' } : owner;
        await expect(callbacks.ephemeralQuery(target, extensionKey, 'Question')).rejects.toThrow();
        expect(sendMessage).not.toHaveBeenCalled();
    });

    it('rejects empty or oversized queries without contacting a model', async () => {
        await expect(callbacks.ephemeralQuery(owner, extensionKey, ' ')).rejects.toThrow('non-empty');
        await expect(callbacks.ephemeralQuery(owner, extensionKey, 'x'.repeat(MAX_CANVAS_COMPLETE_PROMPT_CHARS + 1)))
            .rejects.toThrow('over the');
        expect(sendMessage).not.toHaveBeenCalled();
    });

    it('surfaces provider failures without a success-shaped response', async () => {
        sendMessage.mockResolvedValueOnce({ success: false, error: 'Completion failed' });
        await expect(callbacks.ephemeralQuery(owner, extensionKey, 'Question')).rejects.toThrow('Completion failed');
        resolveAiService.mockImplementationOnce(() => { throw new Error('Provider disabled'); });
        await expect(callbacks.ephemeralQuery(owner, extensionKey, 'Question')).rejects.toThrow('Provider disabled');
        expect((await store.getProcess(owner.processId))?.conversationTurns ?? []).toEqual([]);
    });

    it('rechecks the live gate before publishing a delayed completion', async () => {
        sendMessage.mockImplementationOnce(async () => {
            enabled = false;
            return { success: true, response: 'Late answer' };
        });
        await expect(callbacks.ephemeralQuery(owner, extensionKey, 'Question')).rejects.toThrow('disabled');
    });

    it('serves real SDK fixture callbacks through the conversation-bound registry', async () => {
        const chat = { workspaceId: 'other-workspace', processId: 'sibling' };
        installExtension(root, 'counter', resolve('test/fixtures/canvas-extensions/minimal/extension.mjs'));
        await store.registerWorkspace({ id: chat.workspaceId, name: 'Repo', rootPath: root });
        const running = await startCanvasExtensions({ ...callbacks, dataDir: root, enabled: () => enabled });
        try {
            const agent = canvasAgent(running);
            await agent.open(chat, 'other-workspace:counter', { canvasId: 'counter', instanceId: 'counter-1' });
            const result = await agent.invoke(chat, { instanceId: 'counter-1', actionName: 'callbacks' });
            expect(result).toEqual({ messageId: expect.any(String), answer: 'One-shot answer', eventId: expect.any(String) });
            expect((await store.getProcess(chat.processId))?.pendingMessages).toHaveLength(1);
            expect((await store.getProcess(owner.processId))?.pendingMessages ?? []).toEqual([]);
            expect(sendMessage).toHaveBeenCalledOnce();
        } finally { await running.close(); }
    }, 60_000);
});

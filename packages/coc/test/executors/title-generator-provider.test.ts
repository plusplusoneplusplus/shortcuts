/** A chat's title comes from the chat's own provider, on that provider's cheapest model. */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ConversationTurn } from '@plusplusoneplusplus/forge';
import { TitleGenerationService, type TitleGenerationServiceOptions } from '../../src/server/executors/title-generator';

const TURNS = [
    { role: 'user', content: 'Fix the Safari export', timestamp: new Date(), turnIndex: 0 },
    { role: 'assistant', content: 'Done', timestamp: new Date(), turnIndex: 1 },
] as unknown as ConversationTurn[];

describe('TitleGenerationService provider routing', () => {
    let process: Record<string, unknown>;
    let store: { getProcess: ReturnType<typeof vi.fn>; updateProcess: ReturnType<typeof vi.fn> };
    let transform: ReturnType<typeof vi.fn>;
    let resolveAiService: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        process = { id: 'p1', metadata: { workspaceId: 'ws1' } };
        store = {
            getProcess: vi.fn(async () => process),
            updateProcess: vi.fn(async (_id: string, updates: object) => { Object.assign(process, updates); }),
        };
        transform = vi.fn(async (_prompt: string, options: { model: string }) =>
            ({ success: true, text: 'Fix Safari export', effectiveModel: options.model }));
        resolveAiService = vi.fn(() => ({ transform }));
    });

    async function generate(options: Partial<TitleGenerationServiceOptions> = {}) {
        new TitleGenerationService({ store: store as any, resolveAiService: resolveAiService as any, ...options })
            .generateIfNeeded('p1', TURNS);
        for (let i = 0; i < 10; i++) await new Promise(resolve => setTimeout(resolve, 0));
    }

    it.each([
        ['copilot', 'copilot', { model: 'gpt-6-luna' }],
        ['codex', 'codex', { model: 'gpt-6-luna', reasoningEffort: 'low' }],
        ['claude', 'claude', { model: 'haiku' }],
        ['freehand', 'copilot', { model: 'gpt-6-luna' }],
    ])('titles a %s chat with %s', async (chat, provider, policy) => {
        process.metadata = { provider: chat };
        await generate();
        expect(resolveAiService.mock.calls).toEqual([[provider]]);
        expect(transform.mock.calls[0][1]).toEqual({ ...policy, timeoutMs: 30_000, cwd: undefined });
        expect(process.title).toBe('Fix Safari export');
    });

    it('follows the provider a chat switched to', async () => {
        process.metadata = { provider: 'copilot' };
        process.activeProviderSession = { provider: 'claude' };
        await generate();
        expect(resolveAiService).toHaveBeenCalledWith('claude');
    });

    it('uses the server default for a chat that recorded no provider', async () => {
        await generate({ defaultProvider: 'codex' });
        expect(resolveAiService).toHaveBeenCalledWith('codex');
    });

    it('does not fall back to another provider when its own is disabled or fails', async () => {
        process.metadata = { provider: 'claude' };
        resolveAiService.mockImplementationOnce(() => { throw new Error('Claude provider is currently disabled.'); });
        await generate();
        expect(transform).not.toHaveBeenCalled();

        transform.mockResolvedValueOnce({ success: false, text: '', error: 'limit reached' });
        await generate();
        expect(resolveAiService.mock.calls).toEqual([['claude'], ['claude']]);
        expect(process.title).toBeUndefined();
    });

    it('rejects a title written by an unexpected model', async () => {
        process.metadata = { provider: 'claude' };
        transform.mockResolvedValueOnce({ success: true, text: 'Nope', effectiveModel: 'opus' });
        await generate();
        expect(store.updateProcess).not.toHaveBeenCalled();
    });

    it("hands Claude and Codex the chat's environment, and Copilot none", async () => {
        const resolveEnvironment = vi.fn(async () => ({ ANTHROPIC_API_KEY: 'k' }));
        process.metadata = { provider: 'claude', workspaceId: 'ws1' };
        await generate({ resolveEnvironment });
        expect(resolveEnvironment).toHaveBeenCalledWith('ws1');
        expect(transform.mock.calls[0][1].environmentVariables).toEqual({ ANTHROPIC_API_KEY: 'k' });

        process = { id: 'p1', metadata: { provider: 'copilot' } };
        await generate({ resolveEnvironment });
        expect(transform.mock.calls[1][1]).not.toHaveProperty('environmentVariables');
    });
});

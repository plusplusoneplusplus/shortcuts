import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import {
    PromptAutocompleteService,
} from '../../src/server/processes/prompt-autocomplete-service';

let tmpDir: string;

beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'prompt-autocomplete-service-'));
});

afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
});

function makeStore() {
    return {
        getBestPromptCompletion: vi.fn(),
        getPromptAutocompleteContext: vi.fn(),
    };
}

async function writePrefs(promptAutocomplete: unknown): Promise<void> {
    await fs.writeFile(
        path.join(tmpDir, 'preferences.json'),
        JSON.stringify({ global: { promptAutocomplete } }),
    );
}

function makeContext() {
    return {
        exactPrefixMatches: [{
            text: 'fix the queue autocomplete tests',
            source: 'initial' as const,
            workspaceId: 'ws1',
            processId: 'p1',
            timestamp: '2024-06-01T12:00:00.000Z',
            prefixMatch: true,
        }],
        recentWorkspacePrompts: [],
        recentProcessTurns: [],
        historyFingerprint: '1:2024-06-01T12:00:00.000Z:1',
    };
}

describe('PromptAutocompleteService', () => {
    it('reads the recorded Haiku response and uses low effort on an automatic small model', async () => {
        await writePrefs({ enabled: true });
        const recorded = JSON.parse(await fs.readFile(path.resolve(__dirname,
            '../../../coc-native/rust/core/tests/fixtures/chat_tools/haiku-4.5-autocomplete.json'), 'utf8'));
        const aiService = {
            listModels: vi.fn(async () => [
                { id: 'auto', name: 'Auto' },
                { id: 'current-small', name: 'Small', supportedReasoningEfforts: ['low', 'high'] },
            ]),
            sendMessage: vi.fn().mockResolvedValue({ success: true, response: recorded.response }),
        };
        const service = new PromptAutocompleteService({ store: makeStore() as any, dataDir: tmpDir, aiService: aiService as any });
        expect(await service.getCompletion({ prefix: recorded.prefix, mode: 'ai' })).toEqual({ completion: recorded.completion, source: 'ai' });
        expect(aiService.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
            model: 'current-small', reasoningEffort: 'low', prompt: recorded.prompt,
        }));
    });

    it.each(['A normal sentence.', '{"completion":42}', '{}', ''])('reports an unusable reply only in settings: %j', async response => {
        await writePrefs({ enabled: true });
        const aiService = {
            listModels: vi.fn(async () => [{ id: 'small-model' }]),
            sendMessage: vi.fn().mockResolvedValue({ success: true, response }),
        };
        const service = new PromptAutocompleteService({ store: makeStore() as any, dataDir: tmpDir, aiService: aiService as any });
        expect(await service.getCompletion({ prefix: 'write a ', mode: 'ai' })).toEqual({ completion: null });
        expect(await service.status()).toEqual({
            model: 'small-model', error: 'Model "small-model" answered, but not with a usable suggestion.',
        });
    });

    it.each([
        '{"completion":null}',
        '{"completion":""}',
        '{"completion":"Sure, here is more."}',
        JSON.stringify({ completion: 'x'.repeat(161) }),
        'repeat-prefix',
    ])('keeps the model and clears failures after three valid empty or filtered answers: %j', async response => {
        await writePrefs({ enabled: true });
        const aiService = {
            listModels: vi.fn(async () => [{ id: 'first-small' }, { id: 'next-small' }]),
            sendMessage: vi.fn().mockResolvedValue({ success: true, response: 'bad' }),
        };
        const service = new PromptAutocompleteService({ store: makeStore() as any, dataDir: tmpDir, aiService: aiService as any });
        for (let i = 0; i < 2; i++) {
            await service.getCompletion({ prefix: `invalid prompt ${i} `, mode: 'ai' });
        }
        expect(await service.status()).toHaveProperty('error');
        for (let i = 0; i < 3; i++) {
            const prefix = `valid prompt ${i} `;
            aiService.sendMessage.mockResolvedValue({
                success: true,
                response: response === 'repeat-prefix' ? JSON.stringify({ completion: prefix }) : response,
            });
            expect(await service.getCompletion({ prefix, mode: 'ai' })).toEqual({ completion: null });
            expect(await service.status()).toEqual({ model: 'first-small' });
        }
        expect(aiService.sendMessage).toHaveBeenCalledTimes(5);
        expect(aiService.sendMessage.mock.calls.every(([options]) => options.model === 'first-small')).toBe(true);
    });

    it('skips an automatic model after three unusable replies, not cache reads', async () => {
        await writePrefs({ enabled: true });
        const aiService = {
            listModels: vi.fn(async () => [{ id: 'first-small' }, { id: 'next-small' }]),
            sendMessage: vi.fn().mockImplementation(async ({ model }) => ({
                success: true, response: model === 'first-small' ? 'Not JSON.' : '{"completion":"test"}',
            })),
        };
        const service = new PromptAutocompleteService({ store: makeStore() as any, dataDir: tmpDir, aiService: aiService as any });
        await service.getCompletion({ prefix: 'first prompt ', mode: 'ai' });
        await service.getCompletion({ prefix: 'first prompt ', mode: 'ai' });
        expect(aiService.sendMessage).toHaveBeenCalledTimes(1);
        await service.getCompletion({ prefix: 'second prompt ', mode: 'ai' });
        expect(await service.status()).toMatchObject({ model: 'first-small', error: expect.stringContaining('usable suggestion') });
        await service.getCompletion({ prefix: 'third prompt ', mode: 'ai' });
        expect(await service.status()).toEqual({ model: 'next-small' });
        expect(await service.getCompletion({ prefix: 'fourth prompt ', mode: 'ai' })).toEqual({ completion: 'test', source: 'ai' });
        expect(aiService.sendMessage.mock.calls.map(([options]) => options.model)).toEqual([
            'first-small', 'first-small', 'first-small', 'next-small',
        ]);
    });

    it('resets the consecutive failure count after a valid answer', async () => {
        await writePrefs({ enabled: true });
        const aiService = {
            listModels: vi.fn(async () => [{ id: 'first-small' }, { id: 'next-small' }]),
            sendMessage: vi.fn()
                .mockResolvedValueOnce({ success: true, response: 'bad' })
                .mockResolvedValueOnce({ success: true, response: 'bad' })
                .mockResolvedValueOnce({ success: true, response: '{"completion":"test"}' })
                .mockResolvedValue({ success: true, response: 'bad' }),
        };
        const service = new PromptAutocompleteService({ store: makeStore() as any, dataDir: tmpDir, aiService: aiService as any });
        for (let i = 0; i < 5; i++) {
            await service.getCompletion({ prefix: `prompt ${i} `, mode: 'ai' });
        }
        expect(await service.status()).toMatchObject({ model: 'first-small' });
        await service.getCompletion({ prefix: 'prompt five ', mode: 'ai' });
        expect(await service.status()).toEqual({ model: 'next-small' });
    });

    it('never replaces an explicit model, and a usable explicit retry restores automatic eligibility', async () => {
        await writePrefs({ enabled: true, ai: { model: 'first-small' } });
        const aiService = {
            listModels: vi.fn(async () => [{ id: 'first-small' }, { id: 'next-small' }]),
            sendMessage: vi.fn().mockResolvedValue({ success: true, response: 'bad' }),
        };
        const service = new PromptAutocompleteService({ store: makeStore() as any, dataDir: tmpDir, aiService: aiService as any });
        for (let i = 0; i < 4; i++) {
            await service.getCompletion({ prefix: `prompt ${i} `, mode: 'ai' });
            expect(await service.status()).toMatchObject({ model: 'first-small', error: expect.stringContaining('usable suggestion') });
        }
        expect(aiService.sendMessage.mock.calls.every(([options]) => options.model === 'first-small')).toBe(true);
        aiService.sendMessage.mockResolvedValue({ success: true, response: '{"completion":"test"}' });
        await service.getCompletion({ prefix: 'retry prompt ', mode: 'ai' });
        await writePrefs({ enabled: true });
        expect(await service.status()).toEqual({ model: 'first-small' });
    });

    it('keeps the last unusable-model reason when every automatic candidate is skipped', async () => {
        await writePrefs({ enabled: true });
        const aiService = {
            listModels: vi.fn(async () => [{ id: 'only-small' }]),
            sendMessage: vi.fn().mockResolvedValue({ success: true, response: 'bad' }),
        };
        const service = new PromptAutocompleteService({ store: makeStore() as any, dataDir: tmpDir, aiService: aiService as any });
        for (let i = 0; i < 4; i++) {
            await service.getCompletion({ prefix: `prompt ${i} `, mode: 'ai' });
        }
        expect(aiService.sendMessage).toHaveBeenCalledTimes(3);
        expect(await service.status()).toEqual({
            model: 'only-small', error: 'Model "only-small" answered, but not with a usable suggestion.',
        });
    });

    it('reads diagnostics from the completion owner, not the settings owner', async () => {
        await writePrefs({ enabled: true });
        const aiService = {
            listModels: vi.fn(async () => [{ id: 'node-model', name: 'Node' }]),
        };
        const serverStatus = vi.fn()
            .mockResolvedValueOnce({ model: 'server-model', error: 'Model "server-model" is not available.' })
            .mockResolvedValueOnce(undefined);
        const service = new PromptAutocompleteService({
            store: makeStore() as any, dataDir: tmpDir, aiService: aiService as any, serverStatus,
        });
        expect(await service.status()).toEqual({ model: 'server-model', error: 'Model "server-model" is not available.' });
        expect(aiService.listModels).not.toHaveBeenCalled();
        expect(await service.status()).toEqual({ model: 'node-model' });
    });

    it('does not replace an unavailable explicit model or expose errors while typing', async () => {
        await writePrefs({ enabled: true, ai: { model: 'retired-model' } });
        const aiService = {
            listModels: vi.fn(async () => [{ id: 'available-model', name: 'Available' }]),
            sendMessage: vi.fn(),
        };
        const service = new PromptAutocompleteService({ store: makeStore() as any, dataDir: tmpDir, aiService: aiService as any });
        expect(await service.getCompletion({ prefix: 'write a ', mode: 'ai' })).toEqual({ completion: null });
        expect(aiService.sendMessage).not.toHaveBeenCalled();
        expect(await service.status()).toEqual({ model: 'retired-model', error: 'Model "retired-model" is not available.' });
    });

    it('keeps inference errors in settings and clears them after a successful retry', async () => {
        await writePrefs({ enabled: true });
        const aiService = {
            listModels: vi.fn(async () => [{ id: 'available-model', name: 'Available' }]),
            sendMessage: vi.fn()
                .mockResolvedValueOnce({ success: false, error: 'Model "available-model" is not available.' })
                .mockResolvedValue({ success: true, response: '{"completion":"test"}' }),
        };
        const service = new PromptAutocompleteService({ store: makeStore() as any, dataDir: tmpDir, aiService: aiService as any });
        expect(await service.getCompletion({ prefix: 'write a ', mode: 'ai' })).toEqual({ completion: null });
        expect(await service.status()).toEqual({ model: 'available-model', error: 'Model "available-model" is not available.' });
        expect(await service.getCompletion({ prefix: 'add a ', mode: 'ai' })).toEqual({ completion: 'test', source: 'ai' });
        expect(await service.status()).toEqual({ model: 'available-model' });
    });

    it('discovers a replacement when an automatic model disappears', async () => {
        await writePrefs({ enabled: true });
        const aiService = {
            listModels: vi.fn()
                .mockResolvedValueOnce([{ id: 'first', name: 'First' }])
                .mockResolvedValue([{ id: 'second', name: 'Second' }]),
            sendMessage: vi.fn().mockResolvedValue({ success: false, error: 'Model "first" is not available.' }),
        };
        const service = new PromptAutocompleteService({ store: makeStore() as any, dataDir: tmpDir, aiService: aiService as any });
        await service.getCompletion({ prefix: 'write a ', mode: 'ai' });
        expect(await service.status()).toEqual({ model: 'second' });
    });

    it('shows empty-catalog and discovery errors only in settings, and retries discovery', async () => {
        await writePrefs({ enabled: true });
        const aiService = {
            listModels: vi.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('Sign in required'))
                .mockResolvedValue([{ id: 'recovered', name: 'Recovered' }]),
            sendMessage: vi.fn(),
        };
        const service = new PromptAutocompleteService({ store: makeStore() as any, dataDir: tmpDir, aiService: aiService as any });
        expect(await service.getCompletion({ prefix: 'write a ', mode: 'ai' })).toEqual({ completion: null });
        expect(await service.status()).toEqual({ error: 'No available model for typing suggestions.' });
        const later = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
        try {
            expect(await service.status()).toEqual({ error: 'Sign in required' });
            expect(await service.status()).toEqual({ model: 'recovered' });
        } finally {
            later.mockRestore();
        }
        expect(aiService.sendMessage).not.toHaveBeenCalled();
    });

    it('does not prewarm a Copilot client while autocomplete is off', async () => {
        const aiService = { listModels: vi.fn(async () => [{ id: "available-fast", name: "Fast" }, { id: "explicit-model", name: "Explicit" }]), sendMessage: vi.fn(), createClient: vi.fn(async () => ({})) };
        const service = new PromptAutocompleteService({ store: makeStore() as any, dataDir: tmpDir, aiService: aiService as any });
        await service.prewarm();
        await writePrefs({ enabled: false, ai: { enabled: true } });
        await service.prewarm();
        await writePrefs({ enabled: true, ai: { enabled: false } });
        await service.prewarm();
        expect(aiService.createClient).not.toHaveBeenCalled();
        expect(aiService.sendMessage).not.toHaveBeenCalled();
    });

    it('prewarms one client with a tiny request when AI autocomplete is on', async () => {
        await writePrefs({ enabled: true });
        const client = {};
        const aiService = { listModels: vi.fn(async () => [{ id: "available-fast", name: "Fast" }, { id: "explicit-model", name: "Explicit" }]), sendMessage: vi.fn(async () => ({ success: true, response: '{"completion":null}' })), createClient: vi.fn(async () => client) };
        const service = new PromptAutocompleteService({ store: makeStore() as any, dataDir: tmpDir, aiService: aiService as any });
        await service.prewarm();
        expect(aiService.createClient).toHaveBeenCalledTimes(1);
        expect(aiService.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ client }));
    });

    it('returns deterministic history fallback when AI is disabled', async () => {
        await writePrefs({ enabled: true, ai: { enabled: false } });
        const store = makeStore();
        store.getBestPromptCompletion.mockReturnValue({ completion: 'queue test', source: 'initial' });
        const aiService = { listModels: vi.fn(async () => [{ id: "available-fast", name: "Fast" }, { id: "explicit-model", name: "Explicit" }]), sendMessage: vi.fn() };

        const service = new PromptAutocompleteService({ store: store as any, dataDir: tmpDir, aiService: aiService as any });
        const result = await service.getCompletion({ prefix: 'fix the ', workspaceId: 'ws1' });

        expect(result).toEqual({ completion: 'queue test', source: 'history', historySource: 'initial' });
        expect(aiService.sendMessage).not.toHaveBeenCalled();
    });

    it('returns null when global prompt autocomplete is disabled', async () => {
        await writePrefs({ enabled: false, ai: { enabled: true } });
        const store = makeStore();
        store.getBestPromptCompletion.mockReturnValue({ completion: 'queue test', source: 'initial' });

        const service = new PromptAutocompleteService({ store: store as any, dataDir: tmpDir });
        const result = await service.getCompletion({ prefix: 'fix the ', workspaceId: 'ws1' });

        expect(result).toEqual({ completion: null });
        expect(store.getBestPromptCompletion).not.toHaveBeenCalled();
    });

    it('returns null when promptAutocomplete preference is absent (disabled by default)', async () => {
        // No writePrefs() call — preferences file is missing entirely.
        const store = makeStore();
        store.getBestPromptCompletion.mockReturnValue({ completion: 'queue test', source: 'initial' });

        const service = new PromptAutocompleteService({ store: store as any, dataDir: tmpDir });
        const result = await service.getCompletion({ prefix: 'fix the ', workspaceId: 'ws1' });

        expect(result).toEqual({ completion: null });
        expect(store.getBestPromptCompletion).not.toHaveBeenCalled();
    });

    it('returns valid AI suffix when AI is enabled and grounded context exists', async () => {
        await writePrefs({ enabled: true, ai: { enabled: true } });
        const store = makeStore();
        store.getBestPromptCompletion.mockReturnValue({ completion: 'history suffix', source: 'initial' });
        store.getPromptAutocompleteContext.mockReturnValue(makeContext());
        const aiService = { listModels: vi.fn(async () => [{ id: "available-fast", name: "Fast" }, { id: "explicit-model", name: "Explicit" }]),
            sendMessage: vi.fn().mockResolvedValue({
                success: true,
                response: JSON.stringify({ completion: 'queue autocomplete tests' }),
            }),
        };

        const service = new PromptAutocompleteService({ store: store as any, dataDir: tmpDir, aiService: aiService as any });
        const result = await service.getCompletion({ prefix: 'fix the ', workspaceId: 'ws1', processId: 'p1', surface: 'follow-up' });

        expect(result).toEqual({ completion: 'queue autocomplete tests', source: 'ai' });
        expect(aiService.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
            model: 'available-fast',
            // Behind the 20 s after which the model is stopped.
            timeoutMs: 25000,
            loadDefaultMcpConfig: false,
        }));
        expect(aiService.sendMessage.mock.calls[0][0].prompt).toContain('Prefix: "fix the "');
    });

    it('stops the model and answers from history once the time is up', async () => {
        await writePrefs({ enabled: true, ai: { enabled: true, timeoutMs: 1000 } });
        const store = makeStore();
        store.getBestPromptCompletion.mockReturnValue({ completion: 'history suffix', source: 'initial' });
        store.getPromptAutocompleteContext.mockReturnValue(makeContext());
        // Never answers, not even when it is stopped.
        const aiService = { listModels: vi.fn(async () => [{ id: "available-fast", name: "Fast" }, { id: "explicit-model", name: "Explicit" }]), sendMessage: vi.fn(() => new Promise(() => {})) };

        const service = new PromptAutocompleteService({ store: store as any, dataDir: tmpDir, aiService: aiService as any });
        const result = await service.getCompletion({ prefix: 'fix the ', workspaceId: 'ws1' });

        expect(result).toEqual({ completion: 'history suffix', source: 'history', historySource: 'initial' });
        const [asked] = aiService.sendMessage.mock.calls[0] as unknown as [{ signal: AbortSignal; timeoutMs: number }];
        expect(asked.signal.aborted).toBe(true);
        expect(asked.timeoutMs).toBeGreaterThan(1000);
    });

    it('falls back to history when AI output is invalid', async () => {
        await writePrefs({ enabled: true, ai: { enabled: true } });
        const store = makeStore();
        store.getBestPromptCompletion.mockReturnValue({ completion: 'history suffix', source: 'follow-up' });
        store.getPromptAutocompleteContext.mockReturnValue(makeContext());
        const aiService = { listModels: vi.fn(async () => [{ id: "available-fast", name: "Fast" }, { id: "explicit-model", name: "Explicit" }]),
            sendMessage: vi.fn().mockResolvedValue({
                success: true,
                response: 'Sure, I can help with that.',
            }),
        };

        const service = new PromptAutocompleteService({ store: store as any, dataDir: tmpDir, aiService: aiService as any });
        const result = await service.getCompletion({ prefix: 'fix the ', workspaceId: 'ws1' });

        expect(result).toEqual({ completion: 'history suffix', source: 'history', historySource: 'follow-up' });
    });

    it('does not include workspace history context when no workspaceId and global history is disabled', async () => {
        await writePrefs({ enabled: true, ai: { enabled: true, includeGlobalHistory: false } });
        const store = makeStore();
        store.getBestPromptCompletion.mockReturnValue({ completion: 'history suffix', source: 'initial' });
        const aiService = { listModels: vi.fn(async () => [{ id: "available-fast", name: "Fast" }, { id: "explicit-model", name: "Explicit" }]),
            sendMessage: vi.fn().mockResolvedValue({
                success: true,
                response: JSON.stringify({ completion: 'queue test' }),
            }),
        };

        const service = new PromptAutocompleteService({ store: store as any, dataDir: tmpDir, aiService: aiService as any });
        const result = await service.getCompletion({ prefix: 'fix the ' });

        // AI is still called even without workspaceId (workspace-scoped privacy preserved by skipping history).
        expect(result).toEqual({ completion: 'queue test', source: 'ai' });
        expect(store.getPromptAutocompleteContext).not.toHaveBeenCalled();
        expect(aiService.sendMessage).toHaveBeenCalledTimes(1);
    });

    it('caches positive AI completions for repeated requests', async () => {
        await writePrefs({ enabled: true, ai: { enabled: true } });
        const store = makeStore();
        store.getBestPromptCompletion.mockReturnValue(null);
        store.getPromptAutocompleteContext.mockReturnValue(makeContext());
        const aiService = { listModels: vi.fn(async () => [{ id: "available-fast", name: "Fast" }, { id: "explicit-model", name: "Explicit" }]),
            sendMessage: vi.fn().mockResolvedValue({
                success: true,
                response: JSON.stringify({ completion: 'queue autocomplete tests' }),
            }),
        };
        const service = new PromptAutocompleteService({ store: store as any, dataDir: tmpDir, aiService: aiService as any });

        await service.getCompletion({ prefix: 'fix the ', workspaceId: 'ws1' });
        await service.getCompletion({ prefix: 'fix the ', workspaceId: 'ws1' });

        expect(aiService.sendMessage).toHaveBeenCalledTimes(1);
    });

    it('uses AI from the prefix even when history context is empty', async () => {
        await writePrefs({ enabled: true, ai: { enabled: true } });
        const store = makeStore();
        store.getBestPromptCompletion.mockReturnValue(null);
        store.getPromptAutocompleteContext.mockReturnValue({
            exactPrefixMatches: [],
            recentWorkspacePrompts: [],
            recentProcessTurns: [],
            historyFingerprint: '0::0',
        });
        const aiService = { listModels: vi.fn(async () => [{ id: "available-fast", name: "Fast" }, { id: "explicit-model", name: "Explicit" }]),
            sendMessage: vi.fn().mockResolvedValue({
                success: true,
                response: JSON.stringify({ completion: 'e' }),
            }),
        };
        const service = new PromptAutocompleteService({ store: store as any, dataDir: tmpDir, aiService: aiService as any });

        const result = await service.getCompletion({ prefix: 'Hello, please rebas', workspaceId: 'ws1' });

        expect(result).toEqual({ completion: 'e', source: 'ai' });
        expect(aiService.sendMessage).toHaveBeenCalledTimes(1);
    });

    it('treats mode=ai as an explicit AI opt-in when AI preferences are absent', async () => {
        await writePrefs({ enabled: true });
        const store = makeStore();
        store.getBestPromptCompletion.mockReturnValue(null);
        store.getPromptAutocompleteContext.mockReturnValue({
            exactPrefixMatches: [],
            recentWorkspacePrompts: [],
            recentProcessTurns: [],
            historyFingerprint: '0::0',
        });
        const aiService = { listModels: vi.fn(async () => [{ id: "available-fast", name: "Fast" }, { id: "explicit-model", name: "Explicit" }]),
            sendMessage: vi.fn().mockResolvedValue({
                success: true,
                response: JSON.stringify({ completion: 'e' }),
            }),
        };
        const service = new PromptAutocompleteService({ store: store as any, dataDir: tmpDir, aiService: aiService as any });

        const result = await service.getCompletion({ prefix: 'Hello, please rebas', workspaceId: 'ws1', mode: 'ai' });

        expect(result).toEqual({ completion: 'e', source: 'ai' });
        expect(aiService.sendMessage).toHaveBeenCalledTimes(1);
    });

    it('honors the promptAutocomplete.ai.model preference override', async () => {
        await writePrefs({ enabled: true, ai: { enabled: true, model: 'explicit-model' } });
        const store = makeStore();
        store.getBestPromptCompletion.mockReturnValue(null);
        store.getPromptAutocompleteContext.mockReturnValue({
            exactPrefixMatches: [],
            recentWorkspacePrompts: [],
            recentProcessTurns: [],
            historyFingerprint: '0::0',
        });
        const aiService = { listModels: vi.fn(async () => [{ id: "available-fast", name: "Fast" }, { id: "explicit-model", name: "Explicit" }]),
            sendMessage: vi.fn().mockResolvedValue({
                success: true,
                response: JSON.stringify({ completion: 'e' }),
            }),
        };
        const service = new PromptAutocompleteService({ store: store as any, dataDir: tmpDir, aiService: aiService as any });

        await service.getCompletion({ prefix: 'Hello, please rebas', workspaceId: 'ws1' });

        expect(aiService.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
            model: 'explicit-model',
        }));
    });

    it('uses AI from the prefix when the store has no history-context method', async () => {
        await writePrefs({ enabled: true });
        const store = {
            getBestPromptCompletion: vi.fn().mockReturnValue(null),
        };
        const aiService = { listModels: vi.fn(async () => [{ id: "available-fast", name: "Fast" }, { id: "explicit-model", name: "Explicit" }]),
            sendMessage: vi.fn().mockResolvedValue({
                success: true,
                response: JSON.stringify({ completion: 'e' }),
            }),
        };
        const service = new PromptAutocompleteService({ store: store as any, dataDir: tmpDir, aiService: aiService as any });

        const result = await service.getCompletion({ prefix: 'Hello, please rebas', workspaceId: 'ws1', mode: 'ai' });

        expect(result).toEqual({ completion: 'e', source: 'ai' });
        expect(aiService.sendMessage).toHaveBeenCalledTimes(1);
    });

    it('fires AI in hybrid mode when enabled and no ai config is set', async () => {
        // Master toggle on; `ai` section absent so DEFAULT_AI_CONFIG applies.
        await writePrefs({ enabled: true });
        const store = makeStore();
        store.getBestPromptCompletion.mockReturnValue(null);
        store.getPromptAutocompleteContext.mockReturnValue({
            exactPrefixMatches: [],
            recentWorkspacePrompts: [],
            recentProcessTurns: [],
            historyFingerprint: '0::0',
        });
        const aiService = { listModels: vi.fn(async () => [{ id: "available-fast", name: "Fast" }, { id: "explicit-model", name: "Explicit" }]),
            sendMessage: vi.fn().mockResolvedValue({
                success: true,
                response: JSON.stringify({ completion: 'e>' }),
            }),
        };
        const service = new PromptAutocompleteService({ store: store as any, dataDir: tmpDir, aiService: aiService as any });

        const result = await service.getCompletion({
            prefix: '<Hello, please rebas>',
            workspaceId: '<workspace-id>',
            processId: '<process-id>',
            surface: 'queue',
            mode: 'hybrid',
        });

        expect(result).toEqual({ completion: 'e>', source: 'ai' });
        expect(aiService.sendMessage).toHaveBeenCalledTimes(1);
    });

    it('fires AI in hybrid mode when enabled even without workspaceId', async () => {
        await writePrefs({ enabled: true });
        const store = makeStore();
        store.getBestPromptCompletion.mockReturnValue(null);
        const aiService = { listModels: vi.fn(async () => [{ id: "available-fast", name: "Fast" }, { id: "explicit-model", name: "Explicit" }]),
            sendMessage: vi.fn().mockResolvedValue({
                success: true,
                response: JSON.stringify({ completion: 'e' }),
            }),
        };
        const service = new PromptAutocompleteService({ store: store as any, dataDir: tmpDir, aiService: aiService as any });

        const result = await service.getCompletion({ prefix: 'Hello, please rebas', mode: 'hybrid' });

        expect(result).toEqual({ completion: 'e', source: 'ai' });
        expect(aiService.sendMessage).toHaveBeenCalledTimes(1);
        expect(store.getPromptAutocompleteContext).not.toHaveBeenCalled();
    });
});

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
    it('does not prewarm a Copilot client while autocomplete is off', async () => {
        const aiService = { sendMessage: vi.fn(), createClient: vi.fn(async () => ({})) };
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
        const aiService = { sendMessage: vi.fn(async () => ({ success: true, response: '{"completion":null}' })), createClient: vi.fn(async () => client) };
        const service = new PromptAutocompleteService({ store: makeStore() as any, dataDir: tmpDir, aiService: aiService as any });
        await service.prewarm();
        expect(aiService.createClient).toHaveBeenCalledTimes(1);
        expect(aiService.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ client }));
    });

    it('returns deterministic history fallback when AI is disabled', async () => {
        await writePrefs({ enabled: true, ai: { enabled: false } });
        const store = makeStore();
        store.getBestPromptCompletion.mockReturnValue({ completion: 'queue test', source: 'initial' });
        const aiService = { sendMessage: vi.fn() };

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
        const aiService = {
            sendMessage: vi.fn().mockResolvedValue({
                success: true,
                response: JSON.stringify({ completion: 'queue autocomplete tests' }),
            }),
        };

        const service = new PromptAutocompleteService({ store: store as any, dataDir: tmpDir, aiService: aiService as any });
        const result = await service.getCompletion({ prefix: 'fix the ', workspaceId: 'ws1', processId: 'p1', surface: 'follow-up' });

        expect(result).toEqual({ completion: 'queue autocomplete tests', source: 'ai' });
        expect(aiService.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
            model: 'gpt-4.1',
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
        const aiService = { sendMessage: vi.fn(() => new Promise(() => {})) };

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
        const aiService = {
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
        const aiService = {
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
        const aiService = {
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
        const aiService = {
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
        const aiService = {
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
        await writePrefs({ enabled: true, ai: { enabled: true, model: 'claude-haiku-4.5' } });
        const store = makeStore();
        store.getBestPromptCompletion.mockReturnValue(null);
        store.getPromptAutocompleteContext.mockReturnValue({
            exactPrefixMatches: [],
            recentWorkspacePrompts: [],
            recentProcessTurns: [],
            historyFingerprint: '0::0',
        });
        const aiService = {
            sendMessage: vi.fn().mockResolvedValue({
                success: true,
                response: JSON.stringify({ completion: 'e' }),
            }),
        };
        const service = new PromptAutocompleteService({ store: store as any, dataDir: tmpDir, aiService: aiService as any });

        await service.getCompletion({ prefix: 'Hello, please rebas', workspaceId: 'ws1' });

        expect(aiService.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
            model: 'claude-haiku-4.5',
        }));
    });

    it('uses AI from the prefix when the store has no history-context method', async () => {
        await writePrefs({ enabled: true });
        const store = {
            getBestPromptCompletion: vi.fn().mockReturnValue(null),
        };
        const aiService = {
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
        const aiService = {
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
        const aiService = {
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

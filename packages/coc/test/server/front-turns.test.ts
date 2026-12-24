import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { SandboxInfo } from '@plusplusoneplusplus/coc-shared/coc';
import { ClaudeSDKService, setClaudeBaseUrl, setCodexBaseUrl, type ISDKService } from '../../src/agents';
import { DEFAULT_CONFIG } from '../../src/config';
import { turnFrontRegistration, type FrontTurnDeps } from '../../src/server/executors/front-turns';

describe('what coc-server asks for a chat turn', () => {
    let dataDir: string;
    const evictWarm = vi.fn(async () => undefined);
    const listModels = vi.fn(async () => [{ id: 'm1', name: 'M1' }]);
    const service = { evictWarm, listModels } as unknown as ISDKService;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-front-turns-'));
        vi.clearAllMocks();
    });
    afterEach(() => { fs.rmSync(dataDir, { recursive: true, force: true }); });

    const ask = (name: string, body: Record<string, unknown>, deps: Partial<FrontTurnDeps> = {}) => turnFrontRegistration({
        dataDir, store: { getWorkspaces: async () => [] } as unknown as ProcessStore,
        config: () => ({ ...DEFAULT_CONFIG, timeout: 60 }),
        defaultProvider: 'copilot', aiService: service, prepareWorkspace: async () => undefined,
        resolveAiService: provider => {
            if (provider === 'codex') {throw new Error('Codex provider is currently disabled.');}
            return service;
        },
        ...deps,
    }).queries![name](body);
    const chat = { repoId: 'r', chatId: 'c', provider: '', folder: '/work', attachments: [] };

    it('answers the live settings, with the default provider filled in', async () => {
        expect(await ask('turn-context', chat)).toMatchObject({
            dataDir, home: os.homedir(), provider: 'copilot', folder: '/work', timeoutMs: 60_000,
            guardCommands: DEFAULT_CONFIG.dangerousCommandGuard.enabled, cloneFailures: [], codexBackgroundCompaction: false,
            orchestratorAutoCompactTokens: DEFAULT_CONFIG.chat.orchestratorAutoCompactTokens,
        });
        expect(evictWarm).not.toHaveBeenCalled();
        expect(await ask('turn-context', { chatId: 'c' })).toBeUndefined();
        setCodexBaseUrl('http://127.0.0.1:8080');
        expect(await ask('turn-context', chat)).toMatchObject({ codexBaseUrl: 'http://127.0.0.1:8080' });
        setCodexBaseUrl('');
        expect(await ask('turn-context', chat)).toMatchObject({ codexBaseUrl: '' });
    });

    it('moves a sandbox chat to its checkout as it is now', async () => {
        const rootPath = path.join(fs.realpathSync.native(dataDir), 'now', '1');
        fs.mkdirSync(path.join(rootPath, 'app'), { recursive: true });
        const prepareWorkspace = async () => ({ id: '1', workspaceId: 'sandbox-1', rootPath }) as SandboxInfo;
        expect(await ask('turn-context', { ...chat, repoId: 'sandbox-1', folder: '/before/1/app' }, { prepareWorkspace })).toMatchObject({ folder: path.join(rootPath, 'app') });
    });

    it('says why the turn cannot run', async () => {
        expect(await ask('turn-context', { ...chat, provider: 'codex' })).toEqual({ error: 'Codex provider is currently disabled.' });
        expect(await ask('turn-model', { provider: 'codex', model: 'm1' })).toEqual({ error: 'Codex provider is currently disabled.' });
        const prepareWorkspace = async () => { throw new Error('no disk'); };
        expect(await ask('turn-context', chat, { prepareWorkspace })).toEqual({ error: "Could not prepare this chat's sandbox: no disk" });
        const incoming = { ...chat, attachmentsDir: path.join(dataDir, 'incoming-1'), attachments: [], images: [] };
        expect(await ask('turn-context', incoming)).toEqual({ error: expect.stringContaining('saved images are missing') });
    });

    it('lets go of the provider an orchestrator chat leaves, also of one that is off', async () => {
        await ask('turn-context', { ...chat, left: 'claude' });
        expect(evictWarm).toHaveBeenCalledWith({ warmKey: 'c' });
        expect(await ask('turn-context', { ...chat, left: 'codex' })).toMatchObject({ provider: 'copilot' });
    });

    it('says where the Claude CLI is, or why it can not run', async () => {
        const claude = new ClaudeSDKService();
        const internals = claude as unknown as { availabilityCache: unknown; resolveClaudeExecutablePath: () => string | undefined };
        internals.availabilityCache = { available: true };
        internals.resolveClaudeExecutablePath = () => '/cli/claude';
        const resolveAiService = () => claude;
        setClaudeBaseUrl('https://proxy.example.com');
        try {
            expect(await ask('claude-cli', {}, { resolveAiService })).toEqual({
                command: '/cli/claude', sdkVersion: expect.any(String), baseUrl: 'https://proxy.example.com', cocHome: expect.any(String),
            });
        } finally {
            setClaudeBaseUrl('');
        }
        internals.resolveClaudeExecutablePath = () => undefined;
        expect(await ask('claude-cli', {}, { resolveAiService })).toEqual({ error: 'Claude Code is not installed.' });
        internals.availabilityCache = { available: false, error: 'no Claude' };
        expect(await ask('claude-cli', {}, { resolveAiService })).toEqual({ error: 'no Claude' });
        expect(await ask('claude-cli', {})).toEqual({ error: 'Claude is not available.' });
    });

    it("finds a model in the provider's own list", async () => {
        expect(await ask('turn-model', { provider: 'copilot', model: 'm1', own: true })).toEqual({ model: { id: 'm1', name: 'M1' } });
        expect(await ask('turn-model', { provider: 'claude', model: 'nope' })).toEqual({ model: undefined });
        expect(await ask('turn-model', {})).toBeUndefined();
    });
});

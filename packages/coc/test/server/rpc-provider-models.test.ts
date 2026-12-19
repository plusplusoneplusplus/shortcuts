import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Code } from '@connectrpc/connect';
import { ExtensionKind, ExtensionService, createCocClient, createCocTransport, type EffortTier } from '@plusplusoneplusplus/coc-api';
import type { CLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import type { ModelInfo } from '@plusplusoneplusplus/coc-shared';
import { RuntimeConfigService } from '../../src/config/runtime-config-service';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerExtensionService } from '../../src/server/rpc/extension-service';
import { toModel } from '../../src/server/rpc/provider-extensions';
import { clearProviderModelCache, type AgentProvidersRouteContext } from '../../src/server/agent-providers/agent-providers-routes';

const catalog: ModelInfo[] = [];
vi.mock('@plusplusoneplusplus/coc-agent-sdk', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-agent-sdk')>();
    return { ...actual, modelMetadataStore: { getAll: () => catalog } };
});

describe('Connect RPC: ExtensionService agent providers', () => {
    let rpc: http.Server;
    let baseUrl: string;
    let config: CLIConfig;
    let sendMessage: ReturnType<typeof vi.fn>;
    let getAccountQuota: ReturnType<typeof vi.fn>;
    let listModels: ReturnType<typeof vi.fn>;
    let sdkCatalog: ModelInfo[];
    let runtimeConfig: Record<string, unknown>;

    beforeEach(async () => {
        config = {};
        runtimeConfig = { codex: { enabled: true }, claude: { enabled: false } };
        catalog.splice(0, catalog.length,
            {
                id: 'gpt-5', name: 'GPT-5', supportedReasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high',
                capabilities: { supports: { vision: true, reasoningEffort: true }, limits: { max_context_window_tokens: 400000, max_prompt_tokens: 272000 } },
                billing: { multiplier: 1, tokenPrices: { longContext: { contextMax: 1000000 } } },
            } as ModelInfo,
            { id: 'mini', name: 'mini', capabilities: { supports: { vision: false, reasoningEffort: false }, limits: {} } } as ModelInfo,
        );
        sendMessage = vi.fn(async () => ({ success: true, response: 'pong', sessionId: 's-1' }));
        sdkCatalog = [...catalog];
        listModels = vi.fn(async () => sdkCatalog);
        getAccountQuota = vi.fn(async () => ({ quotaSnapshots: { premium_interactions: {
            isUnlimitedEntitlement: false, usedRequests: 30, entitlementRequests: 300, remainingPercentage: 0.9,
            usageAllowedWithExhaustedQuota: true, overage: 0, resetDate: '2027-01-01T00:00:00Z',
        } } }));
        const ctx: AgentProvidersRouteContext = {
            runtimeConfigService: new RuntimeConfigService({ fileConfig: runtimeConfig as never }),
            getCodexAvailability: async () => ({ available: false, error: 'not signed in' }),
            getClaudeAvailability: async () => ({ available: false }),
            getOpenCodeAvailability: async () => ({ available: false }),
            getCopilotSdkService: () => ({ sendMessage, getAccountQuota, listModels }) as never,
            loadConfigFile: () => config,
            writeConfigFile: (_p, c) => { config = c; },
            getConfigFilePath: () => '/fake/config.yaml',
        };
        const handleRpc = createRpcHandler(router => registerExtensionService(router, {
            dataDir: '/fake', isEnabled: () => false, skills: {} as never,
            providers: { agentProviders: ctx, getDefaultProvider: () => 'copilot' },
        }));
        rpc = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => rpc.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(rpc.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        clearProviderModelCache();
        rpc.closeAllConnections();
        await new Promise<void>(resolve => rpc.close(() => resolve()));
    });

    const ext = () => createCocClient(ExtensionService, createCocTransport({ baseUrl }));
    const get = async (provider: string) => (await ext().getExtension({ id: `provider:${provider}` })).extension!.agentProvider!;
    const update = async (provider: string, agentProvider: object, path: string) =>
        (await ext().updateExtension({ extension: { id: `provider:${provider}`, agentProvider }, updateMask: { paths: [`agent_provider.${path}`] } })).extension!.agentProvider!;
    const list = (flags: object = {}) => ext().listExtensions({ kinds: [ExtensionKind.PROVIDER], ...flags });
    const idOf = (id: string) => id.replace(/^provider:/, '');
    const setTiers = (tiers: Record<string, Partial<EffortTier>>) => update('copilot', { effortTiers: tiers }, 'effort_tiers');

    it('gets the whole catalog with limits, billing, efforts and the enabled flag', async () => {
        config = { models: { providers: { copilot: { enabled: ['gpt-5'] } } } } as CLIConfig;
        const { models, enabledModels } = await get('copilot');
        expect(enabledModels).toEqual(['gpt-5']);
        expect(models.map(m => [m.id, m.name, m.enabled])).toEqual([['gpt-5', 'GPT-5', true], ['mini', 'mini', false]]);
        expect(models[0]).toMatchObject({
            defaultEffort: 'high', vision: true, contextWindowTokens: 400000n, maxPromptTokens: 272000n, billingMultiplier: 1, longContextMaxTokens: 1000000n,
        });
        expect(models[0].efforts.map(e => [e.id, e.name])).toEqual([['low', 'Low'], ['high', 'High']]);
        expect(models[1]).toMatchObject({ efforts: [], contextWindowTokens: 0n, longContextMaxTokens: 0n });
    });

    it('saves enabled models and per-model efforts in the config', async () => {
        expect((await update('copilot', { enabledModels: ['mini'] }, 'enabled_models')).models.map(m => m.enabled)).toEqual([false, true]);
        expect((await update('copilot', { modelEfforts: { 'gpt-5': 'low' } }, 'model_efforts')).modelEfforts).toEqual({ 'gpt-5': 'low' });
        expect((await get('copilot')).modelEfforts).toEqual({ 'gpt-5': 'low' });
        expect((await update('copilot', { modelEfforts: {} }, 'model_efforts')).modelEfforts).toEqual({});
        expect(config.models?.providers?.copilot).toMatchObject({ enabled: ['mini'], reasoningEfforts: {} });
        await expect(ext().updateExtension({ extension: { id: 'provider:copilot' }, updateMask: { paths: ['name'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('answers NotFound for an unknown provider', async () => {
        await expect(get('nope')).rejects.toMatchObject({ code: Code.NotFound });
        await expect(update('nope', {}, 'effort_tiers')).rejects.toMatchObject({ code: Code.NotFound });
        await expect(ext().getExtension({ id: 'provider:' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('drops a default effort the model does not accept', () => {
        expect(toModel({ id: 'm', supportedReasoningEfforts: ['low'], defaultReasoningEffort: 'high' } as never).defaultEffort).toBe('');
    });

    it('lists provider statuses with the enabled flag, models only when asked', async () => {
        const all = await list();
        expect(all.extensions.map(p => [idOf(p.id), p.kind, p.enabled])).toEqual([
            ['copilot', ExtensionKind.PROVIDER, true], ['codex', ExtensionKind.PROVIDER, true], ['claude', ExtensionKind.PROVIDER, false],
            ['opencode', ExtensionKind.PROVIDER, false], ['freehand', ExtensionKind.PROVIDER, false],
        ]);
        expect(all.extensions.slice(0, 2).map(p => [idOf(p.id), p.enabled, p.agentProvider?.available, p.agentProvider?.unavailableReason])).toEqual([
            ['copilot', true, true, ''],
            ['codex', true, false, 'not signed in'],
        ]);
        expect(all.extensions[0].agentProvider).toMatchObject({ locked: true, models: [] });
        expect(all.defaultProvider).toBe('copilot');
        expect(all.extensions.find(p => p.id === 'provider:claude')).toMatchObject({ enabled: false, agentProvider: { installStatus: expect.any(String) } });

        const withModels = await list({ providerModels: true });
        expect(withModels.extensions[0].agentProvider!.models.map(m => m.id)).toEqual(['gpt-5', 'mini']);
    });

    it('serves the current Copilot catalog to the phone and discovers updates on refresh', async () => {
        sdkCatalog = [
            { ...catalog[0], id: 'claude-opus-5.5', name: 'Claude Opus 5.5' },
            { ...catalog[0], id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' },
            { ...catalog[0], id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        ];
        const first = await list({ providerModels: true });
        expect(first.extensions[0].agentProvider!.models.map(m => [m.id, m.name])).toEqual(
            sdkCatalog.map(m => [m.id, m.name]),
        );
        sdkCatalog = [{ ...catalog[0], id: 'future-model', name: 'Future model' }];
        const refreshed = await list({ providerModels: true, refresh: true });
        expect(refreshed.extensions[0].agentProvider!.models.map(m => [m.id, m.name])).toEqual([['future-model', 'Future model']]);
        expect(listModels).toHaveBeenCalledTimes(2);
    });

    it('reads default effort tiers and replaces the saved ones', async () => {
        const fresh = await get('copilot');
        expect(Object.keys(fresh.effortTiers).sort()).toEqual(['high', 'low', 'medium', 'very-low']);
        expect(fresh.effortTiers.low.source).toBe('default');
        expect(fresh.effortTierDefaults.low.model).toBe(fresh.effortTiers.low.model);

        const saved = await setTiers({ low: { model: 'gpt-5', effort: 'high' }, medium: { model: 'mini' } });
        expect(saved.effortTiers.low).toMatchObject({ model: 'gpt-5', effort: 'high', source: 'config' });
        expect(saved.effortTiers.medium).toMatchObject({ model: 'mini', effort: '', source: 'config' });
        expect(saved.effortTiers.high.source).toBe('default');
        expect(config.models?.providers?.copilot?.effortTiers).toEqual({
            low: { model: 'gpt-5', reasoningEffort: 'high' },
            medium: { model: 'mini', reasoningEffort: null },
        });
        expect((await get('copilot')).effortTiers.low.model).toBe('gpt-5');
    });

    it('rejects tiers with unknown keys, models or efforts', async () => {
        await expect(setTiers({ ultra: { model: 'gpt-5' } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(setTiers({ low: { model: 'nope' } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(setTiers({ low: { model: 'gpt-5', effort: 'medium' } })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('queries a model outside any chat', async () => {
        const res = await ext().queryModel({ provider: 'copilot', prompt: ' ping ', model: 'gpt-5', timeoutMs: 500 });
        expect(res).toMatchObject({ response: 'pong', model: 'gpt-5', sessionId: 's-1' });
        expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'ping', model: 'gpt-5', timeoutMs: 1000, mode: 'interactive' }));

        sendMessage.mockResolvedValueOnce({ success: false, error: JSON.stringify({ error: { message: 'quota exceeded' } }) });
        await expect(ext().queryModel({ provider: 'copilot', prompt: 'ping' })).rejects.toMatchObject({ code: Code.Unknown, rawMessage: 'quota exceeded' });
        await expect(ext().queryModel({ provider: 'copilot', prompt: '  ' })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(ext().queryModel({ provider: 'claude', prompt: 'ping' })).rejects.toMatchObject({ code: Code.FailedPrecondition });
        await expect(ext().queryModel({ provider: 'codex', prompt: 'ping' })).rejects.toMatchObject({ code: Code.Unavailable });
    });

    it('answers Unimplemented for installs when the server has no install directory', async () => {
        await expect(ext().installExtension({ kind: ExtensionKind.PROVIDER, source: 'codex' })).rejects.toMatchObject({ code: Code.Unimplemented });
    });

    it('answers account quota only when asked, from the quota cache', async () => {
        const plain = await list();
        expect(plain.extensions.some(p => p.agentProvider?.quota)).toBe(false);
        expect(plain.quotaUpdatedAt).toBe('');
        expect(getAccountQuota).not.toHaveBeenCalled();

        const res = await list({ providerQuota: true });
        const quotaOf = (id: string) => res.extensions.find(p => p.id === `provider:${id}`)?.agentProvider?.quota;
        expect(quotaOf('copilot')?.snapshots).toEqual([expect.objectContaining({
            type: 'premium_interactions', unlimited: false, usedRequests: 30, entitlementRequests: 300, remainingPercentage: 0.9,
            usageAllowedWithExhaustedQuota: true, resetDate: '2027-01-01T00:00:00Z',
        })]);
        expect(quotaOf('copilot')?.error).toBe('');
        // Codex is on but has no quota service here: an empty quota, not an error.
        expect(quotaOf('codex')?.snapshots).toEqual([]);
        expect(quotaOf('claude')).toBeUndefined();
        expect(Date.parse(res.quotaUpdatedAt)).not.toBeNaN();

        await list({ providerQuota: true });
        expect(getAccountQuota).toHaveBeenCalledTimes(1);
        await list({ providerQuota: true, refresh: true });
        expect(getAccountQuota).toHaveBeenCalledTimes(2);
    });
});

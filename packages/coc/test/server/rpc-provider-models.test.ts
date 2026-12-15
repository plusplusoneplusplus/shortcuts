import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Code } from '@connectrpc/connect';
import { ProviderService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import type { CLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import type { ModelInfo } from '@plusplusoneplusplus/coc-shared';
import { RuntimeConfigService } from '../../src/config/runtime-config-service';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerProviderService, toModel } from '../../src/server/rpc/provider-service';
import type { AgentProvidersRouteContext } from '../../src/server/agent-providers/agent-providers-routes';

const catalog: ModelInfo[] = [];
vi.mock('@plusplusoneplusplus/coc-agent-sdk', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-agent-sdk')>();
    return { ...actual, modelMetadataStore: { getAll: () => catalog } };
});

describe('Connect RPC: ProviderService', () => {
    let rpc: http.Server;
    let baseUrl: string;
    let config: CLIConfig;
    let sendMessage: ReturnType<typeof vi.fn>;
    let getAccountQuota: ReturnType<typeof vi.fn>;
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
        getAccountQuota = vi.fn(async () => ({ quotaSnapshots: { premium_interactions: {
            isUnlimitedEntitlement: false, usedRequests: 30, entitlementRequests: 300, remainingPercentage: 0.9,
            usageAllowedWithExhaustedQuota: true, overage: 0, resetDate: '2027-01-01T00:00:00Z',
        } } }));
        const ctx: AgentProvidersRouteContext = {
            runtimeConfigService: new RuntimeConfigService({ fileConfig: runtimeConfig as never }),
            getCodexAvailability: async () => ({ available: false, error: 'not signed in' }),
            getClaudeAvailability: async () => ({ available: false }),
            getOpenCodeAvailability: async () => ({ available: false }),
            getCopilotSdkService: () => ({ sendMessage, getAccountQuota }) as never,
            loadConfigFile: () => config,
            writeConfigFile: (_p, c) => { config = c; },
            getConfigFilePath: () => '/fake/config.yaml',
        };
        const handleRpc = createRpcHandler(router => registerProviderService(router, { agentProviders: ctx, getDefaultProvider: () => 'copilot' }));
        rpc = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => rpc.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(rpc.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        rpc.closeAllConnections();
        await new Promise<void>(resolve => rpc.close(() => resolve()));
    });

    const providers = () => createCocClient(ProviderService, createCocTransport({ baseUrl }));

    it('lists the whole catalog with limits, billing, efforts and the enabled flag', async () => {
        config = { models: { providers: { copilot: { enabled: ['gpt-5'] } } } } as CLIConfig;
        const { models } = await providers().listModels({ provider: 'copilot' });
        expect(models.map(m => [m.id, m.name, m.enabled])).toEqual([['gpt-5', 'GPT-5', true], ['mini', 'mini', false]]);
        expect(models[0]).toMatchObject({
            defaultEffort: 'high', vision: true, contextWindowTokens: 400000n, maxPromptTokens: 272000n, billingMultiplier: 1, longContextMaxTokens: 1000000n,
        });
        expect(models[0].efforts.map(e => [e.id, e.name])).toEqual([['low', 'Low'], ['high', 'High']]);
        expect(models[1]).toMatchObject({ efforts: [], contextWindowTokens: 0n, longContextMaxTokens: 0n });
    });

    it('saves enabled models and per-model efforts in the config', async () => {
        expect((await providers().setEnabledModels({ provider: 'copilot', modelIds: ['mini'] })).modelIds).toEqual(['mini']);
        expect((await providers().listModels({ provider: 'copilot' })).models.map(m => m.enabled)).toEqual([false, true]);
        expect((await providers().setModelEffort({ provider: 'copilot', modelId: 'gpt-5', effort: 'low' })).efforts).toEqual({ 'gpt-5': 'low' });
        expect((await providers().listModelEfforts({ provider: 'copilot' })).efforts).toEqual({ 'gpt-5': 'low' });
        expect((await providers().setModelEffort({ provider: 'copilot', modelId: 'gpt-5', effort: '' })).efforts).toEqual({});
        expect(config.models?.providers?.copilot).toMatchObject({ enabled: ['mini'], reasoningEfforts: {} });
    });

    it('answers InvalidArgument for an unknown or missing provider', async () => {
        await expect(providers().listModels({ provider: 'nope' })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(providers().listModels({ provider: '' })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(providers().getEffortTiers({ provider: 'nope' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('drops a default effort the model does not accept', () => {
        expect(toModel({ id: 'm', supportedReasoningEfforts: ['low'], defaultReasoningEffort: 'high' } as never).defaultEffort).toBe('');
    });

    it('lists provider statuses, turned-off ones only when asked', async () => {
        const on = await providers().listProviders({ statusOnly: true });
        expect(on.providers.map(p => [p.id, p.enabled, p.available, p.unavailableReason])).toEqual([
            ['copilot', true, true, ''],
            ['codex', true, false, 'not signed in'],
        ]);
        expect(on.providers[0]).toMatchObject({ locked: true, models: [] });
        expect(on.defaultProvider).toBe('copilot');

        const all = await providers().listProviders({ statusOnly: true, includeDisabled: true });
        expect(all.providers.map(p => p.id)).toEqual(['copilot', 'codex', 'claude', 'opencode', 'freehand']);
        expect(all.providers.find(p => p.id === 'claude')).toMatchObject({ enabled: false, installStatus: expect.any(String) });

        const withModels = await providers().listProviders({});
        expect(withModels.providers[0].models.map(m => m.id)).toEqual(['gpt-5', 'mini']);
    });

    it('reads default effort tiers and replaces the saved ones', async () => {
        const fresh = await providers().getEffortTiers({ provider: 'copilot' });
        expect(Object.keys(fresh.tiers).sort()).toEqual(['high', 'low', 'medium', 'very-low']);
        expect(fresh.tiers.low.source).toBe('default');
        expect(fresh.defaults.low.model).toBe(fresh.tiers.low.model);

        const saved = await providers().setEffortTiers({ provider: 'copilot', tiers: { low: { model: 'gpt-5', effort: 'high' }, medium: { model: 'mini' } } });
        expect(saved.tiers.low).toMatchObject({ model: 'gpt-5', effort: 'high', source: 'config' });
        expect(saved.tiers.medium).toMatchObject({ model: 'mini', effort: '', source: 'config' });
        expect(saved.tiers.high.source).toBe('default');
        expect(config.models?.providers?.copilot?.effortTiers).toEqual({
            low: { model: 'gpt-5', reasoningEffort: 'high' },
            medium: { model: 'mini', reasoningEffort: null },
        });
        expect((await providers().getEffortTiers({ provider: 'copilot' })).tiers.low.model).toBe('gpt-5');
    });

    it('rejects tiers with unknown keys, models or efforts', async () => {
        await expect(providers().setEffortTiers({ provider: 'copilot', tiers: { ultra: { model: 'gpt-5' } } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(providers().setEffortTiers({ provider: 'copilot', tiers: { low: { model: 'nope' } } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(providers().setEffortTiers({ provider: 'copilot', tiers: { low: { model: 'gpt-5', effort: 'medium' } } })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('queries a model outside any chat', async () => {
        const res = await providers().queryModel({ provider: 'copilot', prompt: ' ping ', model: 'gpt-5', timeoutMs: 500 });
        expect(res).toMatchObject({ response: 'pong', model: 'gpt-5', sessionId: 's-1' });
        expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'ping', model: 'gpt-5', timeoutMs: 1000, mode: 'interactive' }));

        sendMessage.mockResolvedValueOnce({ success: false, error: JSON.stringify({ error: { message: 'quota exceeded' } }) });
        await expect(providers().queryModel({ provider: 'copilot', prompt: 'ping' })).rejects.toMatchObject({ code: Code.Unknown, rawMessage: 'quota exceeded' });
        await expect(providers().queryModel({ provider: 'copilot', prompt: '  ' })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(providers().queryModel({ provider: 'claude', prompt: 'ping' })).rejects.toMatchObject({ code: Code.FailedPrecondition });
        await expect(providers().queryModel({ provider: 'codex', prompt: 'ping' })).rejects.toMatchObject({ code: Code.Unavailable });
    });

    it('answers Unimplemented for installs when the server has no install directory', async () => {
        await expect(providers().installProvider({ provider: 'codex' })).rejects.toMatchObject({ code: Code.Unimplemented });
    });
    it('answers account quota on ListProviders only when asked, from the quota cache', async () => {
        const plain = await providers().listProviders({ includeDisabled: true, statusOnly: true });
        expect(plain.providers.some(p => p.quota)).toBe(false);
        expect(plain.quotaUpdatedAt).toBe('');
        expect(getAccountQuota).not.toHaveBeenCalled();

        const res = await providers().listProviders({ includeDisabled: true, statusOnly: true, quota: true });
        const copilot = res.providers.find(p => p.id === 'copilot');
        expect(copilot?.quota?.snapshots).toEqual([expect.objectContaining({
            type: 'premium_interactions', unlimited: false, usedRequests: 30, entitlementRequests: 300, remainingPercentage: 0.9,
            usageAllowedWithExhaustedQuota: true, resetDate: '2027-01-01T00:00:00Z',
        })]);
        expect(copilot?.quota?.error).toBe('');
        // Codex is on but has no quota service here: an empty quota, not an error.
        expect(res.providers.find(p => p.id === 'codex')?.quota?.snapshots).toEqual([]);
        expect(res.providers.find(p => p.id === 'claude')?.quota).toBeUndefined();
        expect(Date.parse(res.quotaUpdatedAt)).not.toBeNaN();

        await providers().listProviders({ statusOnly: true, quota: true });
        expect(getAccountQuota).toHaveBeenCalledTimes(1);
        await providers().listProviders({ statusOnly: true, quota: true, refreshQuota: true });
        expect(getAccountQuota).toHaveBeenCalledTimes(2);
    });
});

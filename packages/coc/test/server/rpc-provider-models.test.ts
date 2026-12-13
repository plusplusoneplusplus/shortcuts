import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { ProviderService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { RuntimeConfigService } from '../../src/config/runtime-config-service';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerProviderService, toModel } from '../../src/server/rpc/provider-service';

describe('Connect RPC: ProviderService model settings', () => {
    let rest: http.Server;
    let rpc: http.Server;
    let baseUrl: string;
    let calls: { method: string; url: string; body?: unknown }[];
    let enabled: string[];
    let efforts: Record<string, string>;

    beforeEach(async () => {
        calls = [];
        enabled = ['gpt-5'];
        efforts = {};
        rest = http.createServer((req, res) => {
            let text = '';
            req.on('data', c => { text += c; });
            req.on('end', () => {
                const body = text ? JSON.parse(text) : undefined;
                calls.push({ method: req.method ?? '', url: req.url ?? '', body });
                const send = (status: number, json: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
                if (req.url === '/api/agent-providers/nope/models') {return send(400, { error: 'Invalid provider: nope' });}
                if (req.url === '/api/agent-providers/copilot/models') {
                    return send(200, { provider: 'copilot', models: [
                        { id: 'gpt-5', name: 'GPT-5', enabled: enabled.includes('gpt-5'), supportedReasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high',
                            capabilities: { supports: { vision: true }, limits: { max_context_window_tokens: 400000, max_prompt_tokens: 272000 } },
                            billing: { multiplier: 1, tokenPrices: { longContext: { contextMax: 1000000 } } } },
                        { id: 'mini', enabled: enabled.includes('mini') },
                    ] });
                }
                if (req.url === '/api/agent-providers/copilot/models/enabled' && req.method === 'PUT') {
                    enabled = body.enabledModels;
                    return send(200, { provider: 'copilot', enabledModels: enabled });
                }
                if (req.url === '/api/agent-providers/copilot/models/reasoning-efforts') {
                    if (req.method === 'PUT') {
                        if (body.effort) {efforts[body.modelId] = body.effort;} else {delete efforts[body.modelId];}
                    }
                    return send(200, { provider: 'copilot', reasoningEfforts: efforts });
                }
                send(404, { error: 'no route' });
            });
        });
        await new Promise<void>(resolve => rest.listen(0, '127.0.0.1', resolve));
        const restUrl = `http://127.0.0.1:${(rest.address() as AddressInfo).port}`;
        const handleRpc = createRpcHandler(router => registerProviderService(router, {
            agentProviders: {
                runtimeConfigService: new RuntimeConfigService({ fileConfig: {} }),
                getCodexAvailability: async () => ({ available: false }),
                getClaudeAvailability: async () => ({ available: false }),
                getOpenCodeAvailability: async () => ({ available: false }),
                loadConfigFile: () => undefined, writeConfigFile: () => undefined, getConfigFilePath: () => '',
            },
            getDefaultProvider: () => 'copilot',
            getLocalBaseUrl: () => restUrl,
        }));
        rpc = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => rpc.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(rpc.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        for (const server of [rpc, rest]) {
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });

    const providers = () => createCocClient(ProviderService, createCocTransport({ baseUrl }));

    it('lists the whole catalog with limits, billing, efforts and the enabled flag', async () => {
        const { models } = await providers().listModels({ provider: 'copilot' });
        expect(models.map(m => [m.id, m.name, m.enabled])).toEqual([['gpt-5', 'GPT-5', true], ['mini', 'mini', false]]);
        expect(models[0]).toMatchObject({
            defaultEffort: 'high', vision: true, contextWindowTokens: 400000n, maxPromptTokens: 272000n, billingMultiplier: 1, longContextMaxTokens: 1000000n,
        });
        expect(models[0].efforts.map(e => [e.id, e.name])).toEqual([['low', 'Low'], ['high', 'High']]);
        expect(models[1]).toMatchObject({ efforts: [], contextWindowTokens: 0n, longContextMaxTokens: 0n });
    });

    it('saves enabled models and per-model efforts through the REST routes', async () => {
        expect((await providers().setEnabledModels({ provider: 'copilot', modelIds: ['mini'] })).modelIds).toEqual(['mini']);
        expect((await providers().listModels({ provider: 'copilot' })).models.map(m => m.enabled)).toEqual([false, true]);
        expect((await providers().setModelEffort({ provider: 'copilot', modelId: 'gpt-5', effort: 'low' })).efforts).toEqual({ 'gpt-5': 'low' });
        expect((await providers().listModelEfforts({ provider: 'copilot' })).efforts).toEqual({ 'gpt-5': 'low' });
        expect((await providers().setModelEffort({ provider: 'copilot', modelId: 'gpt-5', effort: '' })).efforts).toEqual({});
        expect(calls.filter(c => c.method === 'PUT').map(c => [c.url, c.body])).toEqual([
            ['/api/agent-providers/copilot/models/enabled', { enabledModels: ['mini'] }],
            ['/api/agent-providers/copilot/models/reasoning-efforts', { modelId: 'gpt-5', effort: 'low' }],
            ['/api/agent-providers/copilot/models/reasoning-efforts', { modelId: 'gpt-5', effort: '' }],
        ]);
    });

    it('answers InvalidArgument for an unknown or missing provider', async () => {
        await expect(providers().listModels({ provider: 'nope' })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(providers().listModels({ provider: '' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('drops a default effort the model does not accept', () => {
        expect(toModel({ id: 'm', supportedReasoningEfforts: ['low'], defaultReasoningEffort: 'high' } as never).defaultEffort).toBe('');
    });
});

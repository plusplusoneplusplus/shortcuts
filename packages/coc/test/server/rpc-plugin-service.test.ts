import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { PluginScope, PluginService, PluginSetting, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerPluginService } from '../../src/server/rpc/plugin-service';

describe('Connect RPC: PluginService', () => {
    let state: { plugins: unknown[]; enablement: { global: Record<string, boolean>; projects: Record<string, Record<string, boolean>>; chats: Record<string, Record<string, boolean>> } };
    let requests: { method: string; url: string; body: unknown }[];
    let restServer: http.Server;
    let rpcServer: http.Server;
    let baseUrl: string;

    beforeEach(async () => {
        requests = [];
        state = {
            plugins: [
                { id: 'review@mk', name: 'review', marketplace: 'mk', version: '1.0.0', manifest: { description: 'Reviews diffs', providers: ['claude', 'copilot'], components: { skills: ['review'], commands: ['r'], agents: [], mcpServers: [] } } },
                { id: 'gh@mk', name: 'gh', marketplace: 'mk', manifest: { version: '0.2.0', providers: ['claude'], components: { skills: [], commands: [], agents: [], mcpServers: ['github'] } } },
            ],
            enablement: { global: { 'gh@mk': false }, projects: { 'group-a': { 'gh@mk': true } }, chats: { c1: { 'review@mk': false } } },
        };
        restServer = http.createServer((req, res) => {
            let body = '';
            req.on('data', c => { body += c; });
            req.on('end', () => {
                const parsed = body ? JSON.parse(body) : undefined;
                requests.push({ method: req.method ?? '', url: req.url ?? '', body: parsed });
                res.setHeader('content-type', 'application/json');
                if (req.method === 'GET' && req.url === '/api/plugins') { res.end(JSON.stringify(state)); return; }
                const m = /^\/api\/plugins\/([^/]+)\/enabled$/.exec(req.url ?? '');
                if (req.method === 'PUT' && m) {
                    const id = decodeURIComponent(m[1]);
                    if (!state.plugins.some(p => (p as { id: string }).id === id)) { res.writeHead(404); res.end(JSON.stringify({ error: 'Plugin not found' })); return; }
                    const map = parsed.scope === 'global' ? state.enablement.global
                        : ((parsed.scope === 'project' ? state.enablement.projects : state.enablement.chats)[parsed.key] ??= {});
                    if (parsed.enabled === null) { delete map[id]; } else { map[id] = parsed.enabled; }
                    res.end('{"ok":true}');
                    return;
                }
                res.writeHead(404);
                res.end('{"error":"Not found"}');
            });
        });
        await new Promise<void>(resolve => restServer.listen(0, '127.0.0.1', resolve));
        const restUrl = `http://127.0.0.1:${(restServer.address() as AddressInfo).port}`;
        const handleRpc = createRpcHandler(router => registerPluginService(router, { getLocalBaseUrl: () => restUrl }));
        rpcServer = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => rpcServer.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(rpcServer.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        for (const server of [rpcServer, restServer]) {
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });

    const client = () => createCocClient(PluginService, createCocTransport({ baseUrl }));

    it('lists plugins with chat > project > global enablement', async () => {
        const global = await client().listPlugins({});
        expect(global.plugins.map(p => [p.id, p.version, p.enabled, p.globalSetting])).toEqual([
            ['review@mk', '1.0.0', true, PluginSetting.UNSPECIFIED], ['gh@mk', '0.2.0', false, PluginSetting.OFF],
        ]);
        expect(global.plugins[0]).toMatchObject({ description: 'Reviews diffs', providers: ['claude', 'copilot'], skills: ['review'], commands: ['r'] });
        const scoped = await client().listPlugins({ projectId: 'group-a', chatId: 'c1' });
        expect(scoped.plugins.map(p => [p.id, p.enabled, p.projectSetting, p.chatSetting])).toEqual([
            ['review@mk', false, PluginSetting.UNSPECIFIED, PluginSetting.OFF], ['gh@mk', true, PluginSetting.ON, PluginSetting.UNSPECIFIED],
        ]);
    });

    it('sets and clears a setting through the REST route', async () => {
        const on = await client().setPluginEnabled({ pluginId: 'review@mk', scope: PluginScope.CHAT, scopeId: 'c1', setting: PluginSetting.ON, projectId: 'group-a' });
        expect(requests.find(r => r.method === 'PUT')).toMatchObject({ url: '/api/plugins/review%40mk/enabled', body: { scope: 'chat', key: 'c1', enabled: true } });
        expect([on.plugin?.enabled, on.plugin?.chatSetting]).toEqual([true, PluginSetting.ON]);
        const cleared = await client().setPluginEnabled({ pluginId: 'gh@mk', scope: PluginScope.GLOBAL });
        expect(requests.filter(r => r.method === 'PUT').at(-1)?.body).toEqual({ scope: 'global', enabled: null });
        expect([cleared.plugin?.enabled, cleared.plugin?.globalSetting]).toEqual([true, PluginSetting.UNSPECIFIED]);
        await expect(client().setPluginEnabled({ pluginId: 'gh@mk', scope: PluginScope.PROJECT, setting: PluginSetting.ON })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().setPluginEnabled({ pluginId: 'nope@mk', scope: PluginScope.GLOBAL, setting: PluginSetting.ON })).rejects.toMatchObject({ code: Code.NotFound });
    });
});

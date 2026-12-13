import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { AdminService, LogLevel, SettingRuntime, SettingSource, SettingType, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { fromJson, toJson } from '@bufbuild/protobuf';
import { ValueSchema } from '@bufbuild/protobuf/wkt';
import { ADMIN_SETTING_DEFINITIONS } from '@plusplusoneplusplus/coc-client';
import { registerAdminService } from '../../src/server/rpc/admin-service';

/** Canned REST answers keyed by `METHOD path?query`; anything else is a 404. */
type Routes = Record<string, { status?: number; json: unknown }>;

describe('Connect RPC: AdminService', () => {
    let routes: Routes;
    let requests: { method: string; url: string; body: unknown }[];
    let restServer: http.Server;
    let rpcServer: http.Server;
    let baseUrl: string;

    beforeEach(async () => {
        routes = {};
        requests = [];
        restServer = http.createServer((req, res) => {
            let body = '';
            req.on('data', c => { body += c; });
            req.on('end', () => {
                requests.push({ method: req.method ?? '', url: req.url ?? '', body: body ? JSON.parse(body) : undefined });
                const hit = routes[`${req.method} ${req.url}`];
                const text = typeof hit?.json === 'string';
                res.writeHead(hit?.status ?? (hit ? 200 : 404), { 'content-type': text ? 'text/plain' : 'application/json' });
                res.end(text ? hit!.json as string : JSON.stringify(hit ? hit.json : { error: 'Workspace not found' }));
            });
        });
        await new Promise<void>(resolve => restServer.listen(0, '127.0.0.1', resolve));
        const restUrl = `http://127.0.0.1:${(restServer.address() as AddressInfo).port}`;
        const handleRpc = createRpcHandler(router => registerAdminService(router, { getLocalBaseUrl: () => restUrl }));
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

    const client = () => createCocClient(AdminService, createCocTransport({ baseUrl }));
    const enumDef = ADMIN_SETTING_DEFINITIONS.find(d => d.value.kind === 'enum' && d.ui)!;
    const boolDef = ADMIN_SETTING_DEFINITIONS.find(d => d.value.kind === 'boolean' && d.runtime === 'restartRequired')
        ?? ADMIN_SETTING_DEFINITIONS.find(d => d.value.kind === 'boolean')!;
    const at = (key: string, value: unknown) => {
        const out: Record<string, unknown> = {};
        let cur = out;
        const parts = key.split('.');
        parts.slice(0, -1).forEach(p => { cur[p] = {}; cur = cur[p] as Record<string, unknown>; });
        cur[parts.at(-1)!] = value;
        return out;
    };
    const enumValues = (enumDef.value as { values: readonly string[] }).values;

    it('lists every admin setting with value, default, source and display', async () => {
        routes['GET /api/admin/config'] = { json: {
            resolved: at(enumDef.key, enumValues[1] ?? enumValues[0]), sources: { [enumDef.key]: 'file' },
            defaults: at(enumDef.key, enumValues[0]), revision: 7,
        } };
        const res = await client().listSettings({});
        expect(res.revision).toBe(7n);
        expect(res.settings).toHaveLength(ADMIN_SETTING_DEFINITIONS.length);
        const s = res.settings.find(x => x.key === enumDef.key)!;
        expect(s).toMatchObject({ type: SettingType.ENUM, source: SettingSource.FILE, enumValues: [...enumValues], label: enumDef.ui!.label, tab: enumDef.ui!.tab ?? 'features' });
        expect(toJson(ValueSchema, s.value!)).toBe(enumValues[1] ?? enumValues[0]);
        expect(toJson(ValueSchema, s.defaultValue!)).toBe(enumValues[0]);
        const absent = res.settings.find(x => x.key === boolDef.key)!;
        expect(toJson(ValueSchema, absent.value!)).toBeNull();
        expect(absent.source).toBe(SettingSource.DEFAULT);

        const tab = enumDef.ui!.tab ?? 'features';
        const filtered = await client().listSettings({ tab });
        expect(filtered.settings.every(x => x.tab === tab)).toBe(true);
    });

    it('writes settings through PUT and reports restart', async () => {
        routes['PUT /api/admin/config'] = { json: {
            resolved: at(boolDef.key, true), sources: { [boolDef.key]: 'file' }, revision: 8,
            effects: [{ field: boolDef.key, runtime: boolDef.runtime, requiresRestart: true }],
        } };
        const res = await client().updateSettings({ values: { [boolDef.key]: fromJson(ValueSchema, true) } });
        expect(requests.at(-1)).toMatchObject({ method: 'PUT', url: '/api/admin/config', body: { [boolDef.key]: true } });
        expect(res).toMatchObject({ revision: 8n, restartRequired: true });
        expect(res.settings.map(s => [s.key, toJson(ValueSchema, s.value!), s.runtime !== SettingRuntime.UNSPECIFIED])).toEqual([[boolDef.key, true, true]]);
        await expect(client().updateSettings({ values: { 'no.such.key': fromJson(ValueSchema, 1) } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().updateSettings({ values: {} })).rejects.toMatchObject({ code: Code.InvalidArgument });
        routes['PUT /api/admin/config'] = { status: 400, json: { error: 'bad value' } };
        await expect(client().updateSettings({ values: { [boolDef.key]: fromJson(ValueSchema, 'x') } })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('reads logs with filters and restarts', async () => {
        routes['GET /api/logs/history?level=warn&component=queue&search=boom&before=2026-12-13T06%3A00%3A00.000Z&limit=50'] = { json: { entries: [
            { ts: '2026-12-13T05:59:00.000Z', level: 'error', component: 'queue', sessionId: 's1', msg: 'boom', taskId: 't1' },
            { ts: '2026-12-13T05:58:00.000Z', level: 40, component: 'queue', msg: 'boom soon' },
        ], total: 2 } };
        const { entries } = await client().listLogs({
            minLevel: LogLevel.WARN, component: 'queue', query: 'boom', limit: 50,
            before: { seconds: BigInt(Date.parse('2026-12-13T06:00:00.000Z') / 1000), nanos: 0 },
        });
        expect(entries.map(e => [e.level, e.component, e.sessionId, e.message])).toEqual([
            [LogLevel.ERROR, 'queue', 's1', 'boom'], [LogLevel.WARN, 'queue', '', 'boom soon'],
        ]);
        expect(entries[0].fields).toEqual({ taskId: 't1' });
        routes['POST /api/admin/restart'] = { json: { message: 'Server is restarting...' } };
        await client().restartServer({});
        expect(requests.at(-1)).toMatchObject({ method: 'POST', url: '/api/admin/restart' });
    });
});

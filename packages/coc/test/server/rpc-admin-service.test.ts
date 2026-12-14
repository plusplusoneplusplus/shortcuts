import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AdminService, LogLevel, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import type { AdminDataOps } from '../../src/server/admin/admin-data-ops';
import type { WipeResult } from '../../src/server/storage/data-wiper';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerAdminService } from '../../src/server/rpc/admin-service';

/** Canned REST answers keyed by `METHOD path?query`; anything else is a 404. */
type Routes = Record<string, { status?: number; json: unknown }>;

describe('Connect RPC: AdminService', () => {
    let routes: Routes;
    let requests: { method: string; url: string; body: unknown }[];
    let restServer: http.Server;
    let rpcServer: http.Server;
    let baseUrl: string;
    let restarts: number;
    let wiped: boolean;

    const WIPE: WipeResult = {
        deletedProcesses: 4, deletedWorkspaces: 2, deletedQueues: 1, deletedSchedules: 0, deletedGitOps: 3,
        deletedRepoPreferences: 1, deletedPreferences: true, preservedFiles: ['config.yaml'], errors: [],
    };
    const admin: Pick<AdminDataOps, 'stats' | 'wipe' | 'restart'> = {
        stats: async () => ({ wipe: WIPE, backend: 'sqlite', dbPath: '/data/processes.db' }),
        wipe: async () => { wiped = true; return WIPE; },
        restart: () => { restarts += 1; },
    };

    beforeEach(async () => {
        routes = {};
        requests = [];
        restarts = 0;
        wiped = false;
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
        const handleRpc = createRpcHandler(router => registerAdminService(router, { getLocalBaseUrl: () => restUrl, admin }));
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
        await client().restartServer({});
        expect(restarts).toBe(1);
    });

    it('sizes and wipes runtime data', async () => {
        const stats = await client().getDataStats({});
        expect(stats.backend).toBe('sqlite');
        expect(stats.dbPath).toBe('/data/processes.db');
        expect(stats.stats).toMatchObject({ processes: 4n, workspaces: 2n, queues: 1n, gitOps: 3n, preferences: true, preservedFiles: ['config.yaml'] });
        expect(wiped).toBe(false);
        const { deleted } = await client().wipeData({});
        expect(wiped).toBe(true);
        expect(deleted?.repoPreferences).toBe(1n);
    });
});

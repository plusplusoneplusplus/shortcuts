import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ServerService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import type { AdminDataOps } from '../../src/server/admin/admin-data-ops';
import type { WipeResult } from '../../src/server/storage/data-wiper';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { createAdminMethods } from '../../src/server/rpc/admin-service';
import { registerServerService } from '../../src/server/rpc/server-service';

describe('Connect RPC: ServerService log and data', () => {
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
        restarts = 0;
        wiped = false;
        const handleRpc = createRpcHandler(router => registerServerService(router,
            { getName: () => 'box', version: '1', identity: 'id', startedAt: new Date(), admin },
            createAdminMethods({ admin })));
        rpcServer = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => rpcServer.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(rpcServer.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        rpcServer.closeAllConnections();
        await new Promise<void>(resolve => rpcServer.close(() => resolve()));
    });

    const client = () => createCocClient(ServerService, createCocTransport({ baseUrl }));

    it('says that the live log needs coc-server, instead of an empty log', async () => {
        const stream = client().watchLogs({})[Symbol.asyncIterator]();
        await expect(stream.next()).rejects.toThrow('The live log needs CoC\'s Rust server');
    });

    it('restarts, sizes and wipes runtime data', async () => {
        await client().restartServer({});
        expect(restarts).toBe(1);
        const stats = (await client().getServer({ readMask: { paths: ['data_stats'] } })).server!.dataStats!;
        expect(stats.backend).toBe('sqlite');
        expect(stats.dbPath).toBe('/data/processes.db');
        expect(stats.stats).toMatchObject({ processes: 4n, workspaces: 2n, queues: 1n, gitOps: 3n, preferences: true, preservedFiles: ['config.yaml'] });
        expect(wiped).toBe(false);
        const { deleted } = await client().wipeData({});
        expect(wiped).toBe(true);
        expect(deleted?.repoPreferences).toBe(1n);
    });
});

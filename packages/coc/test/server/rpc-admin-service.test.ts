import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LogLevel, ServerService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import type { AdminDataOps } from '../../src/server/admin/admin-data-ops';
import type { WipeResult } from '../../src/server/storage/data-wiper';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { createAdminMethods } from '../../src/server/rpc/admin-service';
import { registerServerService } from '../../src/server/rpc/server-service';
import { captureEntry, clearLogBuffer, type LogEntry } from '../../src/server/logging/server-log-capture';

function entry(overrides: Partial<LogEntry> = {}): LogEntry {
    return { ts: new Date().toISOString(), level: 'info', msg: 'test message', component: 'http', ...overrides };
}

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
        clearLogBuffer();
        restarts = 0;
        wiped = false;
        const handleRpc = createRpcHandler(router => registerServerService(router,
            { getName: () => 'box', version: '1', identity: 'id', startedAt: new Date(), admin },
            createAdminMethods({ admin, logHeartbeatMs: 50 })));
        rpcServer = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => rpcServer.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(rpcServer.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        clearLogBuffer();
        rpcServer.closeAllConnections();
        await new Promise<void>(resolve => rpcServer.close(() => resolve()));
    });

    const client = () => createCocClient(ServerService, createCocTransport({ baseUrl }));

    it('watches the log: recent entries oldest first, then live entries, filtered, with heartbeats', async () => {
        captureEntry(entry({ msg: 'match-1', sessionId: 'sid' }));
        captureEntry(entry({ msg: 'other', sessionId: 'other' }));
        captureEntry(entry({ msg: 'match-2', sessionId: 'sid' }));
        const abort = new AbortController();
        const stream = client().watchLogs({ sessionId: 'sid', minLevel: LogLevel.INFO }, { signal: abort.signal });
        const iter = stream[Symbol.asyncIterator]();
        const first = await iter.next();
        expect(first.value?.entries.map(e => e.message)).toEqual(['match-1', 'match-2']);

        captureEntry(entry({ msg: 'live-hit', sessionId: 'sid' }));
        captureEntry(entry({ msg: 'live-other', sessionId: 'other' }));
        captureEntry(entry({ msg: 'live-debug', sessionId: 'sid', level: 'debug' }));
        const messages: string[] = [];
        let heartbeats = 0;
        while (heartbeats === 0 || messages.length === 0) {
            const next = await iter.next();
            if (next.value!.entries.length === 0) {heartbeats++;}
            messages.push(...next.value!.entries.map(e => e.message));
        }
        expect(messages).toEqual(['live-hit']);
        abort.abort();
        await iter.return?.();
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

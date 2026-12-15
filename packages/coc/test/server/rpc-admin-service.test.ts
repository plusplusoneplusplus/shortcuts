import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AdminService, LogLevel, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import type { AdminDataOps } from '../../src/server/admin/admin-data-ops';
import type { WipeResult } from '../../src/server/storage/data-wiper';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerAdminService } from '../../src/server/rpc/admin-service';
import { captureEntry, clearLogBuffer, type LogEntry } from '../../src/server/logging/server-log-capture';

function entry(overrides: Partial<LogEntry> = {}): LogEntry {
    return { ts: new Date().toISOString(), level: 'info', msg: 'test message', component: 'http', ...overrides };
}

describe('Connect RPC: AdminService', () => {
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
        const handleRpc = createRpcHandler(router => registerAdminService(router, { admin, logHeartbeatMs: 50 }));
        rpcServer = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => rpcServer.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(rpcServer.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        clearLogBuffer();
        rpcServer.closeAllConnections();
        await new Promise<void>(resolve => rpcServer.close(() => resolve()));
    });

    const client = () => createCocClient(AdminService, createCocTransport({ baseUrl }));

    it('reads logs newest first with level, component, query, before and limit filters', async () => {
        captureEntry(entry({ ts: '2026-12-13T05:58:00.000Z', level: 'warn', component: 'queue', msg: 'boom soon' }));
        captureEntry(entry({ ts: '2026-12-13T05:59:00.000Z', level: 'error', component: 'queue', sessionId: 's1', msg: 'boom', taskId: 't1' }));
        captureEntry(entry({ ts: '2026-12-13T05:59:30.000Z', level: 'debug', component: 'queue', msg: 'boom quiet' }));
        captureEntry(entry({ ts: '2026-12-13T05:59:40.000Z', level: 'error', component: 'http', msg: 'boom elsewhere' }));
        captureEntry(entry({ ts: '2026-12-13T06:01:00.000Z', level: 'error', component: 'queue', msg: 'boom later' }));
        const { entries } = await client().listLogs({
            minLevel: LogLevel.WARN, component: 'queue', query: 'BOOM', limit: 50,
            before: { seconds: BigInt(Date.parse('2026-12-13T06:00:00.000Z') / 1000), nanos: 0 },
        });
        expect(entries.map(e => [e.level, e.component, e.sessionId, e.message])).toEqual([
            [LogLevel.ERROR, 'queue', 's1', 'boom'], [LogLevel.WARN, 'queue', '', 'boom soon'],
        ]);
        expect(entries[0].fields).toEqual({ taskId: 't1' });
        expect((await client().listLogs({ limit: 2 })).entries.map(e => e.message)).toEqual(['boom later', 'boom elsewhere']);
        expect((await client().listLogs({ sessionId: 's1' })).entries.map(e => e.message)).toEqual(['boom']);
    });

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

import { describe, it, expect, vi } from 'vitest';
import type { SandboxManagerStatus } from '@plusplusoneplusplus/coc-shared/coc';
import { create, toJson } from '@bufbuild/protobuf';
import { GetSandboxCapacityResponseSchema } from '@plusplusoneplusplus/coc-api';
import { capacityJson } from '../../../src/server/sandboxes/sandbox-messages';
import { capacityMessage } from '../../helpers/sandbox-host-rpc';
import { createServerList, hostBusyReason, summarizeSandboxStatus } from '../../../src/server/servers/server-list';
import type { RemoteServerSource } from '../../../src/server/servers/workspace-directory';
import { serverPeers } from '../../helpers/fetch-peers';

const GB = 1024 ** 3;

function status(overrides: Partial<SandboxManagerStatus> = {}): SandboxManagerStatus {
    return {
        version: 1,
        state: 'ok',
        enabled: true,
        capacity: { max: 10, active: 2, preparing: 1, parked: 3 },
        perRepo: { default: 5, usage: [{ repo: 'github.com/acme/app', active: 2, limit: 5 }] },
        disk: { location: '/private/sandboxes', freeBytes: 50.04 * GB, minFreeBytes: 5 * GB, cacheBytes: 1.26 * GB },
        cachedRepos: [{ repo: 'github.com/acme/app', lastFetchAt: '2026-12-12T00:00:00.000Z' }],
        auth: [{ host: 'github.com', ok: true, how: 'gh' }],
        ...overrides,
    };
}

function remotes(list: unknown[]): RemoteServerSource {
    return { list: () => list as ReturnType<RemoteServerSource['list']> };
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' }, ...init });
}

describe('summarizeSandboxStatus', () => {
    it('drops the disk path and reports sizes in GB', () => {
        const summary = summarizeSandboxStatus(status());
        expect(summary.disk).toEqual({ freeGb: 50, minFreeGb: 5, cacheGb: 1.3 });
        expect(JSON.stringify(summary)).not.toContain('/private/sandboxes');
        expect(summary).toMatchObject({ state: 'ok', slots: { max: 10, active: 2, preparing: 1, parked: 3 }, signIns: [{ host: 'github.com', ok: true, how: 'gh' }] });
    });

    it('omits free space when the disk could not be measured', () => {
        expect(summarizeSandboxStatus(status({ disk: { location: '/x', minFreeBytes: 0, cacheBytes: 0 } })).disk).toEqual({ minFreeGb: 0, cacheGb: 0 });
    });
});

describe('machine load', () => {
    const load = { cpus: 2, loadAvg1m: 11.6, totalMemBytes: 7 * GB, availableMemBytes: 1.04 * GB, busySandboxes: 0, maxBusy: 1, minAvailableMemBytes: 2 * GB };

    it('is busy at the busy-sandbox limit, then below the memory floor, else has room', () => {
        expect(hostBusyReason({ ...load, busySandboxes: 1 })).toBe('1 sandbox is already working there (limit 1 on 2 CPUs)');
        expect(hostBusyReason({ ...load, busySandboxes: 3, maxBusy: 2 })).toBe('3 sandboxes are already working there (limit 2 on 2 CPUs)');
        expect(hostBusyReason(load)).toBe('only 1 GB of memory is available (keeps 2 GB free)');
        expect(hostBusyReason({ ...load, minAvailableMemBytes: 0 })).toBeUndefined();
        expect(hostBusyReason({ ...load, availableMemBytes: undefined })).toBeUndefined();
        expect(hostBusyReason({ ...load, availableMemBytes: 4 * GB })).toBeUndefined();
    });

    it('summarizes the machine for list_remote_servers, and leaves it out for older servers', () => {
        expect(summarizeSandboxStatus(status({ host: { ...load, busySandboxes: 1 } })).machine).toEqual({
            cpus: 2, loadAvg1m: 11.6, memGb: { total: 7, available: 1 }, busySandboxes: 1, maxBusy: 1,
            busy: '1 sandbox is already working there (limit 1 on 2 CPUs)',
        });
        expect(summarizeSandboxStatus(status({ host: { ...load, availableMemBytes: undefined, minAvailableMemBytes: 0 } })).machine)
            .toEqual({ cpus: 2, loadAvg1m: 11.6, memGb: { total: 7 }, busySandboxes: 0, maxBusy: 1 });
        expect(summarizeSandboxStatus(status())).not.toHaveProperty('machine');
    });

    it('survives the GetSandboxCapacity round trip, and an older server sends none', () => {
        const host = { ...load, totalMemBytes: 7 * GB, availableMemBytes: GB };
        expect(capacityJson(capacityMessage(status({ host }))).host).toEqual(host);
        const { availableMemBytes: _omit, ...noMem } = host;
        expect(capacityJson(capacityMessage(status({ host: noMem }))).host).toEqual(noMem);
        expect(capacityJson(capacityMessage(status()))).not.toHaveProperty('host');
    });
});

describe('createServerList', () => {
    it('lists this machine first, then each remote with its sandbox status', async () => {
        const fetchImpl = vi.fn(async (url: string | URL | Request) => {
            expect(String(url)).toBe('http://127.0.0.1:5001/rpc/coc.v1.SandboxService/GetSandboxCapacity');
            return jsonResponse(toJson(GetSandboxCapacityResponseSchema, create(GetSandboxCapacityResponseSchema, capacityMessage(status({ state: 'full' })))));
        });
        const source = remotes([{ id: 'gpu', label: 'GPU box', kind: 'devtunnel', status: 'online', serverIdentity: 'gpu-id', effectiveUrl: 'http://127.0.0.1:5001' }]);
        const list = createServerList({
            localStatus: async () => status(),
            localName: () => 'laptop',
            remoteServers: source,
            peers: serverPeers(source.list, fetchImpl as unknown as typeof fetch),
        });
        const rows = await list();
        expect(rows.map(row => [row.id, row.name, row.kind, row.connection])).toEqual([
            ['local', 'laptop', 'local', 'online'],
            ['gpu', 'GPU box', 'devtunnel', 'online'],
        ]);
        expect(rows[0].sandboxes?.state).toBe('ok');
        expect(rows[1].sandboxes?.state).toBe('full');
        expect(JSON.stringify(rows)).not.toContain('127.0.0.1');
    });

    it('never contacts a server that is not online', async () => {
        const request = vi.fn();
        const rows = await createServerList({
            remoteServers: remotes([
                { id: 'a', label: '', kind: 'devtunnel', status: 'idle' },
                { id: 'b', label: 'B', kind: 'url', status: 'connecting', effectiveUrl: 'http://127.0.0.1:1' },
                { id: 'c', label: 'C', kind: 'ssh', status: 'failed' },
            ]),
            peers: { request },
        })();
        expect(request).not.toHaveBeenCalled();
        expect(rows.slice(1).map(row => [row.id, row.name, row.connection, row.sandboxes])).toEqual([
            ['a', 'a', 'not-connected', undefined],
            ['b', 'B', 'connecting', undefined],
            ['c', 'C', 'offline', undefined],
        ]);
        expect(rows[0]).toMatchObject({ id: 'local', error: 'Sandboxes are unavailable on this server.' });
    });

    it('reports why a remote has no sandbox status', async () => {
        const answers = new Map<string, () => Promise<unknown>>([
            ['old', async () => undefined],
            ['newer', async () => { throw new Error('/coc.v1.SandboxService/GetSandboxCapacity cannot be called from another server'); }],
            ['broken', async () => ({ status: 500, header: {}, trailer: {}, body: '' })],
            ['down', async () => { throw new Error('connect ECONNREFUSED'); }],
        ]);
        const rows = await createServerList({
            localStatus: async () => { throw new Error('disk unreadable'); },
            remoteServers: remotes([
                ...[...answers.keys()].map(id => ({ id, label: id, kind: 'url', status: 'online', serverIdentity: id, effectiveUrl: `http://${id}` })),
                { id: 'fresh', label: 'fresh', kind: 'url', status: 'online', effectiveUrl: 'http://fresh' },
            ]),
            peers: { request: (async (peer: string) => answers.get(peer)!()) as any },
        })();
        expect(rows.map(row => row.error)).toEqual([
            'Sandbox status unavailable: disk unreadable',
            'Sandbox status unavailable: old runs an older CoC that cannot take calls from this server. Update CoC on old.',
            'Sandbox status unavailable: newer runs an older CoC that cannot take calls from this server. Update CoC on newer.',
            'Sandbox status unavailable: HTTP 500',
            'Sandbox status unavailable: connect ECONNREFUSED',
            'Sandbox status unavailable: Remote server "fresh" is offline (it has not identified itself to this server yet)',
        ]);
        expect(rows.every(row => row.sandboxes === undefined)).toBe(true);
    });
});

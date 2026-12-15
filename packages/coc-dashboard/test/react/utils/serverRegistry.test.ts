import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
vi.unmock('../../../src/react/api/rpc');
import {
    addRemoteServer,
    getServerEndpoint,
    listRemoteServers,
    removeRemoteServer,
    testRemoteServer,
    updateRemoteServer,
    type RemoteServer,
} from '../../../src/react/utils/serverRegistry';

const LEGACY_REGISTRY_KEY = 'coc-remote-servers';
const MIGRATION_DONE_KEY = 'coc-remote-servers-api-migrated';

const RPC = '/rpc/coc.v1.ServerService/';

/** A Connect unary JSON answer (or a Connect error when status is not 2xx). */
function connectResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const at = (ms: number) => new Date(ms).toISOString();
const PROTO_A = {
    id: 'a', label: 'A', kind: 'REMOTE_SERVER_KIND_URL', address: 'http://a.example.com',
    status: 'REMOTE_SERVER_STATUS_IDLE', addedAt: at(1), updatedAt: at(1),
};
const SERVER_A: RemoteServer = { id: 'a', kind: 'url', label: 'A', url: 'http://a.example.com', addedAt: 1, updatedAt: 1, status: 'idle' };

const bodyText = (body: unknown) => typeof body === 'string' ? body : body ? new TextDecoder().decode(body as Uint8Array) : '{}';

/** The RPC method and decoded request body of each fetch call. */
function rpcCalls(fetchMock: ReturnType<typeof vi.fn>): Array<[string, unknown]> {
    return fetchMock.mock.calls.map(([url, init]) => [String(url).replace(/^.*\/coc\.v1\.ServerService\//, ''), JSON.parse(bodyText(init?.body))]);
}

describe('serverRegistry API client', () => {
    let fetchMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        localStorage.clear();
        fetchMock = vi.fn().mockImplementation(() => Promise.resolve(connectResponse({})));
        vi.stubGlobal('fetch', fetchMock);
    });

    afterEach(() => {
        localStorage.clear();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('lists remote servers over RPC after migration is marked complete', async () => {
        localStorage.setItem(MIGRATION_DONE_KEY, 'true');
        fetchMock.mockResolvedValueOnce(connectResponse({ servers: [PROTO_A] }));

        await expect(listRemoteServers()).resolves.toEqual([SERVER_A]);
        expect(String(fetchMock.mock.calls[0][0])).toContain(`${RPC}ListRemoteServers`);
    });

    it('adds, updates, removes, and tests through the RPC service', async () => {
        localStorage.setItem(MIGRATION_DONE_KEY, 'true');
        fetchMock
            .mockResolvedValueOnce(connectResponse({ server: PROTO_A }))
            .mockResolvedValueOnce(connectResponse({ server: { ...PROTO_A, label: 'B' } }))
            .mockResolvedValueOnce(connectResponse({}))
            .mockResolvedValueOnce(connectResponse({
                health: { serverId: 'test', online: true, kind: 'REMOTE_SERVER_KIND_URL', checkedAt: at(1) },
            }));

        await expect(addRemoteServer({ kind: 'url', label: 'A', url: 'http://a.example.com' })).resolves.toEqual(SERVER_A);
        await expect(updateRemoteServer('a', { label: 'B' })).resolves.toMatchObject({ label: 'B' });
        await expect(removeRemoteServer('a')).resolves.toBeUndefined();
        await expect(testRemoteServer({ kind: 'url', label: 'A', url: 'http://a.example.com' })).resolves.toMatchObject({ status: 'online' });

        expect(rpcCalls(fetchMock)).toEqual([
            ['CreateRemoteServer', { kind: 'REMOTE_SERVER_KIND_URL', label: 'A', address: 'http://a.example.com' }],
            ['UpdateRemoteServer', { server: { id: 'a', label: 'B' }, updateMask: 'label' }],
            ['DeleteRemoteServer', { id: 'a' }],
            ['CreateRemoteServer', { kind: 'REMOTE_SERVER_KIND_URL', label: 'A', address: 'http://a.example.com', validateOnly: true }],
        ]);
    });

    it('migrates legacy localStorage URL entries once without deleting them', async () => {
        localStorage.setItem(LEGACY_REGISTRY_KEY, JSON.stringify([
            { id: 'old', label: 'Old Box', url: 'http://old.example.com/', addedAt: 1 },
        ]));
        const migrated = { ...PROTO_A, id: 'new', label: 'Old Box', address: 'http://old.example.com' };
        fetchMock
            .mockResolvedValueOnce(connectResponse({ servers: [] }))
            .mockResolvedValueOnce(connectResponse({ server: migrated }))
            .mockResolvedValueOnce(connectResponse({ servers: [migrated] }));

        const servers = await listRemoteServers();

        expect(servers).toHaveLength(1);
        expect(rpcCalls(fetchMock)[1]).toEqual([
            'CreateRemoteServer', { kind: 'REMOTE_SERVER_KIND_URL', label: 'Old Box', address: 'http://old.example.com' },
        ]);
        expect(localStorage.getItem(LEGACY_REGISTRY_KEY)).not.toBeNull();
        expect(localStorage.getItem(MIGRATION_DONE_KEY)).toBe('true');
    });

    it('does not mark migration complete when import fails', async () => {
        localStorage.setItem(LEGACY_REGISTRY_KEY, JSON.stringify([
            { label: 'Old Box', url: 'http://old.example.com' },
        ]));
        fetchMock
            .mockResolvedValueOnce(connectResponse({ servers: [] }))
            .mockResolvedValueOnce(connectResponse({ code: 'internal', message: 'nope' }, 500));

        await expect(listRemoteServers()).rejects.toThrow('nope');
        expect(localStorage.getItem(MIGRATION_DONE_KEY)).toBeNull();
    });

    it('resolves direct URL and DevTunnel endpoints', () => {
        expect(getServerEndpoint({ id: 'u', kind: 'url', label: 'U', url: 'http://u.example.com', addedAt: 1, updatedAt: 1 })).toBe('http://u.example.com');
        expect(getServerEndpoint({ id: 'd', kind: 'devtunnel', label: 'D', tunnelId: 'tid', effectiveUrl: 'http://127.0.0.1:4000', addedAt: 1, updatedAt: 1 })).toBe('http://127.0.0.1:4000');
        expect(getServerEndpoint({ id: 'd', kind: 'devtunnel', label: 'D', tunnelId: 'tid', addedAt: 1, updatedAt: 1 })).toBeUndefined();
    });
});

import { describe, it, expect, vi } from 'vitest';
vi.unmock('../../../src/react/api/rpc');
vi.unmock('../../../src/react/api/server');
import type { CocClient } from '../../../src/react/api/coc-client';
import { adminApi, getServerInfo } from '../../../src/react/api/server';

function connectResponse(body: unknown): Response {
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

function clientAt(baseUrl: string, fetchMock: ReturnType<typeof vi.fn>): CocClient {
    return { options: { baseUrl, apiBasePath: '/api', fetch: fetchMock } } as unknown as CocClient;
}

describe('getServerInfo over ServerService', () => {
    it("reads identity, version, build and chat count from the client's own server", async () => {
        const startedAt = new Date(Date.now() - 60_000).toISOString();
        const fetchMock = vi.fn().mockImplementation(async () => connectResponse({ server: {
            name: 'box', version: '3.5.2', commit: 'abc123', identity: 'id-1', dashboardBuild: 'b1', chatCount: '7', startedAt,
        } }));
        const info = await getServerInfo(clientAt('https://remote.test', fetchMock));

        expect(String(fetchMock.mock.calls[0][0])).toBe('https://remote.test/rpc/coc.v1.ServerService/GetServer');
        expect(info).toMatchObject({ name: 'box', version: '3.5.2', commit: 'abc123', serverIdentity: 'id-1', dashboardBuild: 'b1', processCount: 7 });
        expect(info.uptime).toBeGreaterThanOrEqual(59);
    });

    it('leaves blank fields undefined (older servers)', async () => {
        const fetchMock = vi.fn().mockImplementation(async () => connectResponse({ server: { name: 'old' } }));
        const info = await getServerInfo(clientAt('', fetchMock));
        expect(info).toEqual({ name: 'old', version: undefined, commit: undefined, serverIdentity: undefined, dashboardBuild: undefined, processCount: 0, uptime: undefined });
    });
});

describe('adminApi over ServerService', () => {
    it('answers data stats as plain numbers', async () => {
        const fetchMock = vi.fn().mockImplementation(async () => connectResponse({ server: { dataStats: {
            stats: { processes: '12', workspaces: '3', preferences: true, preservedFiles: ['config.yaml'] }, backend: 'sqlite', dbPath: '/d/processes.db',
        } } }));
        const stats = await adminApi(clientAt('', fetchMock)).getDataStats();
        expect(String(fetchMock.mock.calls[0][0])).toBe('/rpc/coc.v1.ServerService/GetServer');
        expect(JSON.parse(new TextDecoder().decode(fetchMock.mock.calls[0][1].body as Uint8Array))).toEqual({ readMask: 'dataStats' });
        expect(stats).toEqual({
            processes: 12, workspaces: 3, queues: 0, schedules: 0, gitOps: 0, repoPreferences: 0, preferences: true,
            preservedFiles: ['config.yaml'], errors: [], backend: 'sqlite', dbPath: '/d/processes.db',
        });
    });

    it('wipes and restarts', async () => {
        const fetchMock = vi.fn().mockImplementation(async (url: string) =>
            connectResponse(String(url).endsWith('/WipeData') ? { deleted: { processes: '2' } } : {}));
        const api = adminApi(clientAt('', fetchMock));
        expect((await api.wipeData()).processes).toBe(2);
        await api.restart();
        expect(fetchMock.mock.calls.map(c => String(c[0]))).toEqual([
            '/rpc/coc.v1.ServerService/WipeData', '/rpc/coc.v1.ServerService/RestartServer',
        ]);
    });
});

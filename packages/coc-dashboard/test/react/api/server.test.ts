import { describe, it, expect, vi } from 'vitest';
vi.unmock('../../../src/react/api/rpc');
vi.unmock('../../../src/react/api/server');
import type { CocClient } from '../../../src/react/api/coc-client';
import { adminApi } from '../../../src/react/api/server';

function connectResponse(body: unknown): Response {
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

function clientAt(baseUrl: string, fetchMock: ReturnType<typeof vi.fn>): CocClient {
    return { options: { baseUrl, apiBasePath: '/api', fetch: fetchMock } } as unknown as CocClient;
}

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

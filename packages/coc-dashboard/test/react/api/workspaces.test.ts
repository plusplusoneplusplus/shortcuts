import { describe, it, expect, vi } from 'vitest';
vi.unmock('../../../src/react/api/rpc');
vi.unmock('../../../src/react/api/workspaces');
import type { CocClient } from '../../../src/react/api/coc-client';
import { workspacesApi } from '../../../src/react/api/workspaces';

function connectResponse(body: unknown): Response {
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

const bodyOf = (fetchMock: ReturnType<typeof vi.fn>, call = 0) => {
    const body = fetchMock.mock.calls[call][1]?.body;
    return JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body as Uint8Array));
};

function clientAt(baseUrl: string, fetchMock: ReturnType<typeof vi.fn>): CocClient {
    return { options: { baseUrl, apiBasePath: '/api', fetch: fetchMock } } as unknown as CocClient;
}

describe('workspacesApi over ProjectService', () => {
    it("lists full repo rows in the REST shape on the client's own server", async () => {
        const fetchMock = vi.fn().mockImplementation(async () => connectResponse({
            repos: [{ id: 'ws-1', name: 'One', rootPath: '/one', isGitRepo: true, copyPath: '/one' }, { id: 'ws-2', name: 'Two', rootPath: '/two' }],
        }));
        const { workspaces } = await workspacesApi(clientAt('https://remote.test', fetchMock)).list();

        expect(String(fetchMock.mock.calls[0][0])).toBe('https://remote.test/rpc/coc.v1.ProjectService/ListRepos');
        expect(bodyOf(fetchMock)).toEqual({ all: true });
        expect(workspaces).toEqual([
            { id: 'ws-1', name: 'One', rootPath: '/one', isGitRepo: true, copyPath: '/one' },
            { id: 'ws-2', name: 'Two', rootPath: '/two', isGitRepo: false, copyPath: '/two' },
        ]);
    });

    it('updates only the given fields with a field mask', async () => {
        const fetchMock = vi.fn().mockImplementation(async () => connectResponse({ repo: { id: 'ws-1', name: 'New', rootPath: '/one', remoteUrl: 'https://x/y.git' } }));
        const { workspace } = await workspacesApi(clientAt('', fetchMock)).update('ws-1', { name: 'New', remoteUrl: 'https://x/y.git' });

        expect(String(fetchMock.mock.calls[0][0])).toBe('/rpc/coc.v1.ProjectService/UpdateRepo');
        expect(bodyOf(fetchMock)).toEqual({ repo: { id: 'ws-1', name: 'New', remoteUrl: 'https://x/y.git' }, updateMask: 'name,remoteUrl' });
        expect(workspace).toMatchObject({ id: 'ws-1', name: 'New', remoteUrl: 'https://x/y.git' });
    });

    it('reports the active workspace and clears it with null', async () => {
        const fetchMock = vi.fn().mockImplementation(async () => connectResponse({ activeRepoIds: ['ws-1'] }));
        const api = workspacesApi(clientAt('', fetchMock));
        expect(await api.reportActiveWorkspace({ clientId: 'tab', workspaceId: 'ws-1' })).toEqual({ activeWorkspaceIds: ['ws-1'] });
        await api.reportActiveWorkspace({ clientId: 'tab', workspaceId: null });

        expect(String(fetchMock.mock.calls[0][0])).toBe('/rpc/coc.v1.ProjectService/ReportActiveRepo');
        expect(bodyOf(fetchMock, 0)).toEqual({ clientId: 'tab', repoId: 'ws-1' });
        expect(bodyOf(fetchMock, 1)).toEqual({ clientId: 'tab' });
    });

    it('registers with an explicit id and deletes by id', async () => {
        const fetchMock = vi.fn()
            .mockImplementationOnce(async () => connectResponse({ repo: { id: 'fixed', name: 'F', rootPath: '/f' } }))
            .mockImplementationOnce(async () => connectResponse({}));
        const api = workspacesApi(clientAt('', fetchMock));
        expect(await api.register({ id: 'fixed', name: 'F', rootPath: '/f' })).toMatchObject({ id: 'fixed', copyPath: '/f' });
        await api.delete('fixed');

        expect(bodyOf(fetchMock, 0)).toEqual({ rootPath: '/f', name: 'F', id: 'fixed' });
        expect(String(fetchMock.mock.calls[1][0])).toBe('/rpc/coc.v1.ProjectService/DeleteRepo');
        expect(bodyOf(fetchMock, 1)).toEqual({ id: 'fixed' });
    });
});

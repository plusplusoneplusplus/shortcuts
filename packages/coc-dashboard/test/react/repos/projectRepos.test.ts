import { describe, it, expect, vi } from 'vitest';
vi.unmock('../../../src/react/api/rpc');
vi.unmock('../../../src/react/repos/projectRepos');
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { RepoSchema, RepoWslSchema } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '../../../src/react/api/coc-client';
import { listWorkspaceRows, repoClient, workspaceInfoFromRepo } from '../../../src/react/repos/projectRepos';
import { updateWorkspace } from '../../../src/react/repos/repositoryService';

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

describe('workspaceInfoFromRepo', () => {
    it('leaves out empty fields and falls back to rootPath for copyPath', () => {
        expect(workspaceInfoFromRepo(create(RepoSchema, { id: 'a', name: 'A', rootPath: '/a' }))).toEqual({
            id: 'a', name: 'A', rootPath: '/a', isGitRepo: false, copyPath: '/a',
        });
    });

    it('maps every full-row field', () => {
        const at = new Date('2026-12-01T00:00:00.000Z');
        expect(workspaceInfoFromRepo(create(RepoSchema, {
            id: 'b', name: 'B', rootPath: '/b', color: '#fff', remoteUrl: 'https://x/y.git', description: 'about',
            isGitRepo: true, copyPath: '\\\\wsl$\\Ubuntu\\b', wsl: create(RepoWslSchema, { distro: '' }), virtual: true,
            projectIcon: 'rocket', projectColor: 'blue', archivedAt: timestampFromDate(at), projectPinned: false, projectSortOrder: 0,
        }))).toEqual({
            id: 'b', name: 'B', rootPath: '/b', color: '#fff', remoteUrl: 'https://x/y.git', description: 'about',
            isGitRepo: true, copyPath: '\\\\wsl$\\Ubuntu\\b', wsl: { distro: null }, virtual: true,
            projectIcon: 'rocket', projectColor: 'blue', archivedAt: at.toISOString(), projectPinned: false, projectSortOrder: 0,
        });
    });
});

describe('the repo registry over ProjectService', () => {
    it("lists full repo rows on the client's own server", async () => {
        const fetchMock = vi.fn().mockImplementation(async () => connectResponse({
            repos: [{ id: 'ws-1', name: 'One', rootPath: '/one', isGitRepo: true, copyPath: '/one' }, { id: 'ws-2', name: 'Two', rootPath: '/two' }],
        }));
        const workspaces = await listWorkspaceRows(clientAt('https://remote.test', fetchMock));

        expect(String(fetchMock.mock.calls[0][0])).toBe('https://remote.test/rpc/coc.v1.ProjectService/ListRepos');
        expect(bodyOf(fetchMock)).toEqual({ all: true });
        expect(workspaces).toEqual([
            { id: 'ws-1', name: 'One', rootPath: '/one', isGitRepo: true, copyPath: '/one' },
            { id: 'ws-2', name: 'Two', rootPath: '/two', isGitRepo: false, copyPath: '/two' },
        ]);
    });

    it('updates only the given fields with a field mask', async () => {
        const fetchMock = vi.fn().mockImplementation(async () => connectResponse({ repo: { id: 'ws-1', name: 'New', rootPath: '/one', remoteUrl: 'https://x/y.git' } }));
        const workspace = await updateWorkspace('ws-1', { name: 'New', remoteUrl: 'https://x/y.git' }, clientAt('', fetchMock));

        expect(String(fetchMock.mock.calls[0][0])).toBe('/rpc/coc.v1.ProjectService/UpdateRepo');
        expect(bodyOf(fetchMock)).toEqual({ repo: { id: 'ws-1', name: 'New', remoteUrl: 'https://x/y.git' }, updateMask: 'name,remoteUrl' });
        expect(workspace).toMatchObject({ id: 'ws-1', name: 'New', remoteUrl: 'https://x/y.git' });
    });

    it('reports the active repo and clears it with an empty id', async () => {
        const fetchMock = vi.fn().mockImplementation(async () => connectResponse({ activeRepoIds: ['ws-1'] }));
        const rpc = repoClient(clientAt('', fetchMock));
        expect((await rpc.reportActiveRepo({ clientId: 'tab', repoId: 'ws-1' })).activeRepoIds).toEqual(['ws-1']);
        await rpc.reportActiveRepo({ clientId: 'tab', repoId: '' });

        expect(String(fetchMock.mock.calls[0][0])).toBe('/rpc/coc.v1.ProjectService/ReportActiveRepo');
        expect(bodyOf(fetchMock, 0)).toEqual({ clientId: 'tab', repoId: 'ws-1' });
        expect(bodyOf(fetchMock, 1)).toEqual({ clientId: 'tab' });
    });
});

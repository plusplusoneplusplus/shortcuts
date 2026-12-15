/**
 * repoGroupService — per-server routing for the ProjectService calls
 * (remote-server repo groups AC-01/AC-04).
 *
 * Covers: every call routes through the client for the given base URL (and the
 * default origin client when none is given), and the Server dropdown's option
 * list is Local + ONLINE remotes only, degrading to Local-only when the server
 * registry is unreachable.
 *
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockRequest = vi.fn();
const mockServersList = vi.fn();
const mockGroupSearch = vi.fn();
const clientForCalls: (string | undefined)[] = [];

// The registry is read over RPC now; answer it from the same fake list.
vi.mock('../../../src/react/utils/serverRegistry', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../src/react/utils/serverRegistry')>()),
    fetchRemoteServers: () => mockServersList(),
}));
const projectRpc = vi.hoisted(() => ({ readProjectChatFeed: vi.fn(), searchProjectFiles: vi.fn(), searchProjectContent: vi.fn() }));
vi.mock('../../../src/react/repos/projectRpc', () => projectRpc);
vi.mock('../../../src/react/api/rpc', async (importOriginal) =>
    (await import('../../helpers/project-rpc')).withProjectRpc(await importOriginal()));
vi.mock('../../../src/react/api/cocClient', () => ({
    getCocClientFor: (baseUrl?: string) => {
        clientForCalls.push(baseUrl);
        return { request: mockRequest, explorer: { searchRepoGroupFiles: mockGroupSearch } };
    },
    getSpaCocClient: () => ({ request: mockRequest, servers: { list: mockServersList } }),
}));

import {
    createRepoGroup,
    deleteRepoGroup,
    getRepoGroup,
    getRepoGroupChats,
    listRepoGroupServerOptions,
    memberRepos,
    updateProject,
    searchRepoGroupFiles,
} from '../../../src/react/repos/repoGroupService';
import { getRepoGroupAccess, getRepoGroupWriterConflicts } from '../../../src/react/repos/repoGroupAccess';
import { projectRpcFake, resetProjectRpc, writerConflictError } from '../../helpers/project-rpc';

const REMOTE = 'http://127.0.0.1:4000';

beforeEach(() => {
    clientForCalls.length = 0;
    resetProjectRpc();
    mockRequest.mockReset().mockResolvedValue({});
    mockServersList.mockReset();
    mockGroupSearch.mockReset().mockResolvedValue({});
    Object.values(projectRpc).forEach(fn => fn.mockReset().mockResolvedValue({}));
});

describe('repo-group requests route to the owning server', () => {
    it('reads diagnostics and owner capability from the selected server using a raw group id', async () => {
        await getRepoGroupAccess('group-remote', REMOTE);
        await getRepoGroupAccess();
        expect(projectRpcFake.listRepos.mock.calls).toEqual([
            [{ access: true, accessProjectId: 'group-remote' }, REMOTE],
            [{ access: true, accessProjectId: '' }, undefined],
        ]);
    });

    it('preserves every structured authoritative conflict and ignores unrelated errors', () => {
        const conflicts = ['first', 'second'].map(id => ({
            workspaceId: 'repo', writerGroupId: `group-${id}`, writerGroupName: id,
        }));
        const found = getRepoGroupWriterConflicts(writerConflictError('Another writer', conflicts));
        expect(found.map(repo => [repo.repoId, repo.writers.map(w => w.projectId)])).toEqual([['repo', ['group-first', 'group-second']]]);
        expect(getRepoGroupWriterConflicts(new Error('Network'))).toEqual([]);
        expect(getRepoGroupWriterConflicts({ details: { conflicts } })).toEqual([]);
    });

    it('creates on the remote server when a base URL is given', async () => {
        await createRepoGroup({ name: 'Platform', repoIds: ['a'] }, REMOTE);

        expect(projectRpcFake.createProject).toHaveBeenCalledWith({ name: 'Platform', repoIds: ['a'] }, REMOTE);
    });

    it('reads, updates and deletes against the same base URL', async () => {
        await getRepoGroup('group-platform', REMOTE);
        await updateProject('group-platform', { name: 'P2' }, ['name'], REMOTE);
        await deleteRepoGroup('group-platform', REMOTE);

        expect(projectRpcFake.getProject).toHaveBeenCalledWith({ id: 'group-platform' }, REMOTE);
        expect(projectRpcFake.updateProject).toHaveBeenCalledWith({ project: { id: 'group-platform', name: 'P2' }, updateMask: { paths: ['name'] } }, REMOTE);
        expect(projectRpcFake.deleteProject).toHaveBeenCalledWith({ id: 'group-platform' }, REMOTE);
    });

    it('falls back to the default origin client with no base URL', async () => {
        await createRepoGroup({ name: 'Local', repoIds: [] });
        await deleteRepoGroup('group-local');

        expect(projectRpcFake.createProject.mock.lastCall?.[1]).toBeUndefined();
        expect(projectRpcFake.deleteProject.mock.lastCall?.[1]).toBeUndefined();
    });

    it('patches one member note while sending the whole membership', () => {
        expect(memberRepos(['a', 'b'], { descriptions: { b: 'docs' }, readOnly: { a: true } }))
            .toEqual([{ id: 'a', readOnly: true }, { id: 'b', description: 'docs' }]);
    });

    it('searches through the group owner and forwards cancellation', async () => {
        const controller = new AbortController();
        await searchRepoGroupFiles(
            'group-platform',
            'prompt',
            { limit: 25, showIgnored: true, signal: controller.signal },
            REMOTE,
        );

        expect(projectRpc.searchProjectFiles).toHaveBeenCalledWith(
            'group-platform',
            'prompt',
            { limit: 25, showIgnored: true, signal: controller.signal },
            REMOTE,
        );
    });
});

describe('getRepoGroupChats', () => {
    it('reads the aggregated chat feed from the owning server with comma-joined filters', async () => {
        const controller = new AbortController();
        await getRepoGroupChats('group a', {
            limit: 25, cursor: 'c1', owners: ['ws-a', 'ws-b'], statuses: ['running', 'failed'], archived: 'include', type: 'chat',
        }, REMOTE, controller.signal);
        expect(projectRpc.readProjectChatFeed).toHaveBeenCalledWith('group a', {
            limit: 25, cursor: 'c1', owners: ['ws-a', 'ws-b'], statuses: ['running', 'failed'], archived: 'include', type: 'chat',
        }, REMOTE, controller.signal);
    });

    it('uses the local server for a local group', async () => {
        await getRepoGroupChats('grp', { owners: [], statuses: [] });
        expect(projectRpc.readProjectChatFeed).toHaveBeenCalledWith('grp', { owners: [], statuses: [] }, undefined, undefined);
    });
});

describe('listRepoGroupServerOptions', () => {
    it('offers Local plus online remotes, skipping offline and url-less servers', async () => {
        mockServersList.mockResolvedValue([
            { id: 'srv-1', label: 'devbox', status: 'online', effectiveUrl: REMOTE },
            { id: 'srv-2', label: 'laptop', status: 'offline', effectiveUrl: 'http://127.0.0.1:4001' },
            { id: 'srv-3', label: 'starting', status: 'connecting' },
            { id: 'srv-4', label: 'no-url', status: 'online', effectiveUrl: '' },
        ]);

        expect(await listRepoGroupServerOptions()).toEqual([
            { id: 'local', label: 'Local' },
            { id: 'srv-1', label: 'devbox', baseUrl: REMOTE },
        ]);
    });

    it('labels an unlabelled server by its id', async () => {
        mockServersList.mockResolvedValue([{ id: 'srv-1', label: '', status: 'online', effectiveUrl: REMOTE }]);

        expect((await listRepoGroupServerOptions())[1]).toEqual({ id: 'srv-1', label: 'srv-1', baseUrl: REMOTE });
    });

    it('degrades to Local-only when the server registry is unreachable', async () => {
        mockServersList.mockRejectedValue(new Error('offline'));

        expect(await listRepoGroupServerOptions()).toEqual([{ id: 'local', label: 'Local' }]);
    });
});

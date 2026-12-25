import * as os from 'os';
import { Code, createClient, createRouterTransport, type Client } from '@connectrpc/connect';
import { ProjectService } from '@plusplusoneplusplus/coc-api';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invalidateGitStatus } from '../../src/server/git/repo-git-status';
import { registerProjectService } from '../../src/server/rpc/project-service';
import { createMockProcessStore } from './helpers/mock-process-store';

const native = vi.hoisted(() => ({ owner: 'server', call: vi.fn() }));
vi.mock('@plusplusoneplusplus/coc-native', async original => ({
    ...await original<object>(),
    storeOwner: () => native.owner,
    internalChannel: () => ({ call: native.call }),
}));

describe('the git status of repo lists', () => {
    let client: Client<typeof ProjectService>;

    beforeEach(() => {
        native.owner = 'server';
        native.call.mockReset().mockResolvedValue(null);
        const store = createMockProcessStore({ initialWorkspaces: ['a', 'b'].map(id => ({ id, name: id, rootPath: `/${id}` })) });
        client = createClient(ProjectService, createRouterTransport(router => { registerProjectService(router, { dataDir: os.tmpdir(), store }); }));
    });

    it('is coc-server\'s, read only for a list that asks for it', async () => {
        native.call.mockResolvedValue({ a: { isGitRepo: true, branch: 'main', ahead: 2 }, b: { error: true } });
        expect((await client.listRepos({})).repos.every(repo => repo.git === undefined)).toBe(true);
        expect(native.call).not.toHaveBeenCalled();
        const { repos } = await client.listRepos({ ids: ['b', 'nope', 'a'], git: true, refresh: true });
        expect(native.call).toHaveBeenCalledExactlyOnceWith('git_status', 'read', { ids: ['b', 'a'], refresh: true });
        expect(repos.map(repo => [repo.id, repo.git])).toMatchObject([['b', { error: true }], ['a', { isGitRepo: true, branch: 'main', ahead: 2, dirty: false }]]);
        invalidateGitStatus('a');
        expect(native.call).toHaveBeenLastCalledWith('git_status', 'invalidate', { repoId: 'a' });
    });

    it('is an error when coc-server fails', async () => {
        native.call.mockRejectedValue(new Error('no answer'));
        await expect(client.listRepos({ git: true })).rejects.toMatchObject({ code: Code.Internal });
        invalidateGitStatus('a');
        await Promise.resolve();
    });

    it('comes with the repos the pages show, of which the known ones are handed on', async () => {
        native.call.mockResolvedValue(['a', 'b']);
        expect((await client.reportActiveRepo({ clientId: ' tab ', repoId: ' a ' })).activeRepoIds).toEqual(['a', 'b']);
        expect(native.call).toHaveBeenCalledExactlyOnceWith('git_status', 'open', { clientId: 'tab', repoId: 'a' });
        await expect(client.reportActiveRepo({ clientId: 'tab', repoId: 'nope' })).rejects.toMatchObject({ code: Code.NotFound });
        await expect(client.reportActiveRepo({ clientId: ' ', repoId: 'a' })).rejects.toMatchObject({ code: Code.InvalidArgument });
        expect(native.call).toHaveBeenCalledOnce();
    });

    it('is refused by a server without coc-server', async () => {
        native.owner = 'node';
        for (const refused of [client.listRepos({ git: true }), client.reportActiveRepo({ clientId: 'tab', repoId: 'a' })]) {
            await expect(refused).rejects.toMatchObject({ code: Code.FailedPrecondition, message: expect.stringContaining('CoC\'s Rust server') });
        }
        invalidateGitStatus('a');
        expect(native.call).not.toHaveBeenCalled();
    });
});

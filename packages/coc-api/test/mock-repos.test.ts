import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { ChangeStage, GitService, ProjectService, createCocClient, createCocTransport, startMockCocServer, type MockCocServer } from '../src';
import { mockRepoPath } from '../src/mock';

describe('mockRepoPath', () => {
    it('keeps repo-relative paths and drops . segments', () => {
        expect(mockRepoPath('/r', 'a/./b.txt')).toBe('a/b.txt');
        expect(mockRepoPath('/r', 'a/../b.txt')).toBe('b.txt');
        expect(mockRepoPath('/r', 'a\\b.txt')).toBe('a/b.txt');
    });
    it('takes absolute paths under the root only', () => {
        expect(mockRepoPath('/r', '/r/a.txt')).toBe('a.txt');
        expect(mockRepoPath('/r', '/rx/a.txt')).toBeUndefined();
        expect(mockRepoPath(undefined, '/r/a.txt')).toBeUndefined();
    });
    it('refuses paths that leave the repo', () => {
        expect(mockRepoPath('/r', '../x')).toBeUndefined();
        expect(mockRepoPath('/r', 'a/../../x')).toBeUndefined();
        expect(mockRepoPath('/r', '.')).toBeUndefined();
    });
});

describe('mock repos (started from the package index)', () => {
    let server: MockCocServer;
    const client = <S extends typeof GitService | typeof ProjectService>(s: S) => createCocClient(s, createCocTransport({ baseUrl: server.url }));

    beforeAll(async () => { server = await startMockCocServer({ port: 0, replyDelayMs: 0 }); });
    afterAll(async () => { await server.close(); });

    it('serves git for every repo ListRepos lists', async () => {
        const { repos } = await client(ProjectService).listRepos({});
        expect(repos.length).toBeGreaterThan(1);
        for (const r of repos) {
            const status = await client(GitService).getStatus({ repoId: r.id });
            expect(status.branch).not.toBe('');
        }
    });

    it('creates and deletes a repo that GitService then serves', async () => {
        const { repo } = await client(ProjectService).createRepo({ rootPath: '/tmp/mock-made/' });
        expect(repo).toMatchObject({ name: 'mock-made', rootPath: '/tmp/mock-made' });
        expect((await client(ProjectService).createRepo({ rootPath: '/tmp/mock-made' })).repo?.id).toBe(repo!.id);
        expect((await client(GitService).listCommits({ repoId: repo!.id })).commits).toHaveLength(1);
        await client(ProjectService).deleteRepo({ id: repo!.id });
        await expect(client(GitService).getStatus({ repoId: repo!.id })).rejects.toMatchObject({ code: Code.NotFound });
        await expect(client(ProjectService).createRepo({ rootPath: 'rel' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('reads a diff by an absolute path inside the repo', async () => {
        const { diff } = await client(GitService).diff({
            repoId: 'repo-shortcuts', path: '/Users/mock/src/shortcuts/README.md', source: { case: 'stage', value: ChangeStage.STAGED },
        });
        expect(diff).toContain('README.md');
    });
});

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GitRunError, GitService, createCocClient, createCocTransport, createGitFacade, joinRoot } from '../src';
import { startMockCocServer, type MockCocServer } from '../src/mock';

describe('git facade over GitService', () => {
    let server: MockCocServer;
    const git = () => createGitFacade(createCocClient(GitService, createCocTransport({ baseUrl: server.url })));

    beforeAll(async () => { server = await startMockCocServer({ port: 0, replyDelayMs: 0 }); });
    afterAll(async () => { await server.close(); });

    it('answers working-tree changes with absolute paths, one-letter statuses and the repo state', async () => {
        const res = await git().getWorkingTreeChanges('repo-shortcuts');
        expect(res.repoState).toEqual({ operation: 'none', conflictFiles: [] });
        expect(res.changes).toContainEqual(expect.objectContaining({
            filePath: '/mock/repo-shortcuts/README.md', status: 'M', stage: 'staged',
            repositoryRoot: '/mock/repo-shortcuts', repositoryName: 'repo-shortcuts', additions: 1,
        }));
        expect(res.changes.find(c => c.stage === 'untracked')?.status).toBe('?');
    });

    it('answers commits with hashes and ISO dates, and commit files', async () => {
        const list = await git().listCommits('repo-shortcuts', { limit: 1 });
        expect(list.unpushedCount).toBe(1);
        expect(list.commits[0]).toMatchObject({ subject: 'coc-api: RepoService', shortHash: expect.any(String), author: 'Mock Author' });
        expect(Number.isFinite(Date.parse(list.commits[0].date))).toBe(true);
        const files = await git().listCommitFiles('repo-shortcuts', list.commits[0].hash);
        expect(files.files).toEqual([{ status: 'M', path: 'packages/coc-api/src/index.ts', additions: 1, deletions: 1 }]);
        expect((await git().getCommit('repo-shortcuts', list.commits[0].hash)).parentHashes).toHaveLength(1);
    });

    it('answers the branch range, branches by type, and op jobs', async () => {
        const range = await git().getBranchRange('repo-shortcuts');
        expect(range).toMatchObject({ commitCount: 1, baseMode: 'default-branch', files: [expect.objectContaining({ status: 'M' })] });
        const branches = await git().listBranches('repo-shortcuts', { type: 'local' });
        expect(branches.remote).toBeUndefined();
        expect(branches.local?.branches.some(b => b.isCurrent)).toBe(true);
        expect(await git().getLatestOperation('repo-shortcuts')).toBeNull();
        expect(await git().getOperation('repo-shortcuts', 'job-1')).toMatchObject({ id: 'job-1', workspaceId: 'repo-shortcuts', op: 'pull' });
    });

    it('binds, moves and clears a commit chat', async () => {
        const [head, older] = (await git().listCommits('repo-shortcuts', { limit: 2 })).commits;
        await expect(git().getCommitChatBinding('repo-shortcuts', head.hash)).rejects.toMatchObject({ status: 404 });
        await git().createCommitChatBinding('repo-shortcuts', head.hash, 'task-1');
        expect(await git().getCommitChatBinding('repo-shortcuts', head.hash)).toEqual({ commitHash: head.hash, taskId: 'task-1' });
        expect(await git().rebindCommitChatBinding('repo-shortcuts', head.hash, older.hash)).toEqual({ oldHash: head.hash, newHash: older.hash, taskId: 'task-1' });
        expect(await git().startFreshCommitChat('repo-shortcuts', older.hash)).toEqual({ commitHash: older.hash, archivedTaskId: 'task-1' });
        await expect(git().getCommitChatBinding('repo-shortcuts', older.hash)).rejects.toBeInstanceOf(GitRunError);
    });

    it('exports patches with their source and applies them, and writes commit messages', async () => {
        const [head] = (await git().listCommits('repo-shortcuts', { limit: 1 })).commits;
        const exported = await git().exportCommitPatches('repo-shortcuts', [head.hash]);
        expect(exported).toMatchObject({ sourceWorkspace: { id: 'repo-shortcuts' }, sourceCommit: { hash: head.hash }, patch: { format: 'format-patch' } });
        // The mock tree has changes, so applying without stash is refused as dirty.
        const refused = await git().applyCommitPatch('repo-shortcuts', { ...exported }).catch(e => e);
        expect(refused).toBeInstanceOf(GitRunError);
        expect(refused).toMatchObject({ status: 409, body: { dirty: true } });
        const applied = await git().applyCommitPatch('repo-shortcuts', { ...exported, stashAndContinue: true });
        expect(applied).toMatchObject({ success: true, stashed: true, appliedCount: 1 });
        const msg = await git().generateCommitMessage('repo-shortcuts');
        expect(msg.message).toContain('README.md');
        expect(await git().rebaseReorder('repo-shortcuts', [head.hash])).toMatchObject({ jobId: expect.any(String), taskId: expect.any(String) });
        expect(await git().listWorktrees('repo-shortcuts')).toEqual({ worktrees: [] });
    });

    it('joins paths with the root\'s own separator', () => {
        expect(joinRoot('/r/repo/', 'a/b.ts')).toBe('/r/repo/a/b.ts');
        expect(joinRoot('C:\\r\\repo', 'a/b.ts')).toBe('C:\\r\\repo\\a\\b.ts');
    });
});

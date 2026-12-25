/**
 * What GitService asks the native git reads for, and how it answers their
 * results and failures. The reads themselves are covered in coc-native.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChangeStage, CompareBase, FileStatus } from '@plusplusoneplusplus/coc-api';
import { NativeAddonLoadError, RuleError } from '@plusplusoneplusplus/coc-native';

const readGit = vi.fn();
vi.mock('@plusplusoneplusplus/coc-native', async (importOriginal) => ({
    ...await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>(),
    readGit: (...args: unknown[]) => readGit(...args),
}));

import { gitRpcContext } from './helpers/git-rest-routes';
import { createMockProcessStore } from './helpers/mock-process-store';

const ws = { id: '/abs/ws', name: 'Repo', rootPath: '/repo' };
const { rpc } = gitRpcContext({ store: createMockProcessStore({ initialWorkspaces: [ws] }) });
const repoId = ws.id;

/** Answers each read from `answers` by name. */
function answer(answers: Record<string, unknown>): void {
    readGit.mockImplementation(async (_repo: unknown, op: string) => {
        if (!(op in answers)) {throw new Error(`unexpected read ${op}`);}
        if (answers[op] instanceof Error) {throw answers[op];}
        return answers[op];
    });
}

const asked = () => readGit.mock.calls.map(([repo, op, input]) => {
    expect(repo).toMatchObject({ id: ws.id, rootPath: ws.rootPath });
    return [op, JSON.parse(JSON.stringify(input))];
});

beforeEach(() => { readGit.mockReset(); });

describe('GitService reads', () => {
    const commit = { hash: 'a'.repeat(40), shortHash: 'aaaaaaa', subject: 'Fix', author: 'Ann', authorEmail: 'a@example.com', date: '2026-01-02T03:04:05Z', parentHashes: ['b'], body: '' };

    it('pages commits with one extra row and passes a refresh on', async () => {
        answer({ listCommits: { commits: [commit, commit, commit], unpushedCount: 2, upstream: 'origin/main' } });
        const page = await rpc.listCommits({ repoId, pageSize: 2, query: 'fix', refresh: true });
        expect(asked()).toEqual([['listCommits', { limit: 3, skip: 0, refresh: true, search: 'fix' }]]);
        expect(page.commits).toHaveLength(2);
        expect(page).toMatchObject({ unpushedCount: 2, upstream: 'origin/main' });
        expect(page.nextPageToken).not.toBe('');

        readGit.mockClear();
        await rpc.listCommits({ repoId, pageSize: 5000, pageToken: page.nextPageToken });
        expect(asked()).toEqual([['listCommits', { limit: 201, skip: 2, refresh: false }]]);
    });

    it('lists one side of the branches, capped at 500', async () => {
        const remote = { branches: [{ name: 'origin/x', isCurrent: false, isRemote: true, remoteName: 'origin' }], totalCount: 9, hasMore: true };
        answer({ branches: { remote } });
        const page = await rpc.listBranches({ repoId, remote: true, pageSize: 9999, query: 'x' });
        expect(asked()).toEqual([['branches', { type: 'remote', limit: 500, offset: 0, search: 'x' }]]);
        expect(page).toMatchObject({ totalCount: 9, branches: [{ name: 'origin/x', remote: true, remoteName: 'origin' }] });
    });

    it('reports branch, changes and the stopped operation', async () => {
        answer({
            branchStatus: { name: '', isDetached: true, detachedHash: 'abc', ahead: 0, behind: 0, hasUncommittedChanges: true },
            changes: {
                changes: [{ filePath: '/repo/src/new.ts', originalPath: '/repo/old.ts', oldPath: '/repo/old.ts', status: 'R', stage: 'staged', repositoryRoot: '/repo', repositoryName: 'repo' }],
                repoState: { operation: 'rebase', conflictFiles: ['x'] }, untrackedTotal: 900, untrackedTruncated: true,
            },
        });
        const status = await rpc.getStatus({ repoId, refresh: true });
        expect(asked()).toEqual([['branchStatus', {}], ['changes', { refresh: true }]]);
        expect(status).toMatchObject({
            detachedSha: 'abc', branch: '', dirty: true, operation: 'rebase', conflictPaths: ['x'], untrackedTotal: 900, untrackedTruncated: true,
            changes: [{ path: 'src/new.ts', oldPath: 'old.ts', status: FileStatus.RENAMED, stage: ChangeStage.STAGED }],
        });

        readGit.mockClear();
        answer({ repoState: { operation: 'none', conflictFiles: [] } });
        expect(await rpc.getStatus({ repoId, skipBranch: true, skipChanges: true })).toMatchObject({ operation: '', changes: [] });
        expect(asked()).toEqual([['repoState', {}]]);
    });

    it('asks for the diff each source means', async () => {
        const diff = { diff: 'patch', truncated: true, totalLines: 7 };
        answer({ commitDiff: diff, commitFileDiff: diff, branchRangeDiff: diff, branchRangeFileDiff: diff, workingTreeFileDiff: diff });
        const commitSha = { case: 'commitSha' as const, value: 'abcd' };
        const upstream = { case: 'compare' as const, value: CompareBase.UPSTREAM };
        const byDefault = { case: 'compare' as const, value: CompareBase.UNSPECIFIED };
        expect(await rpc.diff({ repoId, source: commitSha })).toMatchObject({ diff: 'patch', truncated: true, totalLines: 7 });
        await rpc.diff({ repoId, source: commitSha, path: 'a/b.ts', oldPath: 'c.ts', full: true });
        await rpc.diff({ repoId, source: byDefault });
        await rpc.diff({ repoId, source: upstream, path: 'a.ts' });
        await rpc.diff({ repoId, source: { case: 'stage', value: ChangeStage.STAGED }, path: 'a.ts' });
        expect(asked()).toEqual([
            ['commitDiff', { hash: 'abcd' }],
            ['commitFileDiff', { hash: 'abcd', path: 'a/b.ts', full: true, oldPath: 'c.ts' }],
            ['branchRangeDiff', { baseMode: 'default-branch' }],
            ['branchRangeFileDiff', { path: 'a.ts', full: false, baseMode: 'upstream' }],
            ['workingTreeFileDiff', { path: 'a.ts', stage: 'staged', full: false }],
        ]);
    });

    it('answers a range, or the base it stands on', async () => {
        answer({ branchRange: {
            baseRef: 'origin/main', headRef: 'HEAD', commitCount: 1, additions: 3, deletions: 1, mergeBase: 'mb', branchName: 'topic', baseMode: 'upstream',
            files: [{ path: 'a.ts', status: 'M', additions: 3, deletions: 1 }], commits: [commit], baseSha: 'bs', headSha: 'hs',
        } });
        expect(await rpc.compare({ repoId, base: CompareBase.UPSTREAM, refresh: true })).toMatchObject({
            branch: 'topic', baseSha: 'bs', headSha: 'hs', fileCount: 1, base: CompareBase.UPSTREAM, commits: [{ sha: commit.hash }],
        });
        expect(asked()).toEqual([['branchRange', { refresh: true, baseMode: 'upstream' }]]);

        answer({ branchRange: { onDefaultBranch: true, branchName: 'main', baseMode: 'default-branch', baseRef: 'origin/main', baseModeFallback: true } });
        expect(await rpc.compare({ repoId, base: CompareBase.UPSTREAM })).toMatchObject({
            onBase: true, branch: 'main', baseRef: 'origin/main', base: CompareBase.DEFAULT_BRANCH, baseFallback: true,
        });
    });

    it.each([ChangeStage.STAGED, ChangeStage.UNSTAGED])('passes both rename paths for stage %s', async stage => {
        answer({ workingTreeFileDiff: { diff: 'rename from old.txt\nrename to new name.txt' } });
        const result = await rpc.diff({ repoId, path: 'new name.txt', oldPath: 'old.txt', full: true, source: { case: 'stage', value: stage } });
        expect(result.diff).toContain('rename from old.txt');
        expect(asked()).toEqual([['workingTreeFileDiff', {
            path: 'new name.txt', oldPath: 'old.txt', full: true, stage: stage === ChangeStage.STAGED ? 'staged' : 'unstaged',
        }]]);
    });

    it('answers a refused read with its status and a missing addon with how to rebuild it', async () => {
        answer({ getCommit: new RuleError(404, 'Commit not found', 'NOT_FOUND'), commitFiles: new RuleError(400, 'Failed to get commit files: x', 'BAD_REQUEST') });
        await expect(rpc.getCommit({ repoId, sha: 'abcd' })).rejects.toThrow('[not_found] Commit not found');
        answer({ commitDiff: new NativeAddonLoadError('Rebuild it with npm') });
        await expect(rpc.diff({ repoId, source: { case: 'commitSha', value: 'abcd' } })).rejects.toThrow('[internal] Rebuild it with npm');
        await expect(rpc.listCommits({ repoId: 'nope' })).rejects.toThrow('[not_found]');
    });
});

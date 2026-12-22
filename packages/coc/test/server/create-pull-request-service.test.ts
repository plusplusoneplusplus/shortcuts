import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
    CreatePullRequestError,
    branchBaseName,
    createPullRequest,
    defaultPullRequestsApi,
    detectPullRequestProvider,
    isAuthRefusal,
} from '../../src/server/git/create-pull-request-service';

import { type PullRequestGit } from '@plusplusoneplusplus/coc-native';
import { AutoMergeRefusedError, type AutoMergeRefusalReason, type IPullRequestsService, type ProviderPullRequest } from '@plusplusoneplusplus/coc-native';

type FakeApi = {
    listPullRequests: ReturnType<typeof vi.fn>;
    createPullRequest: ReturnType<typeof vi.fn>;
    setAutoMerge?: ReturnType<typeof vi.fn>;
    getPullRequest: ReturnType<typeof vi.fn>;
};

function fakePr(number: number, url = `https://github.com/example/repo/pull/${number}`): ProviderPullRequest {
    return { id: number, number, url } as ProviderPullRequest;
}

function fakeApi(created = fakePr(42)): FakeApi {
    return {
        listPullRequests: vi.fn().mockResolvedValue([]),
        createPullRequest: vi.fn().mockResolvedValue(created),
        setAutoMerge: vi.fn().mockResolvedValue(undefined),
        getPullRequest: vi.fn().mockResolvedValue({ ...created, autoMerge: { enabled: true, state: 'armed' } }),
    };
}

const refused = (message: string, reason: string, transient: boolean) =>
    new AutoMergeRefusedError(message, reason as AutoMergeRefusalReason, transient);

const GH_URL = 'https://github.com/example/repo.git';
const ADO_URL = 'https://dev.azure.com/org/proj/_git/repo';

describe('detectPullRequestProvider', () => {
    it('maps GitHub remotes (https and ssh) to github', () => {
        expect(detectPullRequestProvider('https://github.com/o/r.git')).toBe('github');
        expect(detectPullRequestProvider('git@github.com:o/r.git')).toBe('github');
        expect(detectPullRequestProvider('https://ghe.example.com/o/r')).toBe('github');
    });

    it('maps dev.azure.com remotes to ado', () => {
        expect(detectPullRequestProvider('https://dev.azure.com/org/proj/_git/repo')).toBe('ado');
        expect(detectPullRequestProvider('https://org@dev.azure.com/org/proj/_git/repo')).toBe('ado');
        expect(detectPullRequestProvider('git@ssh.dev.azure.com:v3/org/proj/repo')).toBe('ado');
    });

    it('maps visualstudio.com remotes to ado', () => {
        expect(detectPullRequestProvider('https://org.visualstudio.com/proj/_git/repo')).toBe('ado');
        expect(detectPullRequestProvider('org@vs-ssh.visualstudio.com:v3/org/proj/repo')).toBe('ado');
    });

    it('rejects unrecognized remotes with a clear error', () => {
        for (const url of ['', '/srv/git/repo.git', 'C:\\repos\\thing', 'not a url']) {
            expect(() => detectPullRequestProvider(url)).toThrow(CreatePullRequestError);
            try {
                detectPullRequestProvider(url);
            } catch (err) {
                expect((err as CreatePullRequestError).code).toBe('unknown-remote');
            }
        }
    });
});

describe('isAuthRefusal', () => {
    it.each([
        'remote: Permission to o/r.git denied to me.',
        'The requested URL returned error: 403',
        'fatal: Authentication failed for https://dev.azure.com/o/p/_git/r',
        'fatal: could not read Username for https://github.com: terminal prompts disabled',
        'Bad credentials',
        'HTTP 401 Unauthorized',
        'TF401027: You need the Git GenericContribute permission',
    ])('treats %j as a credential refusal', text => {
        expect(isAuthRefusal(new Error(text))).toBe(true);
    });
    it('reads the status of provider API errors', () => {
        expect(isAuthRefusal(Object.assign(new Error('x'), { status: 401 }))).toBe(true);
        expect(isAuthRefusal(Object.assign(new Error('x'), { status: 422 }))).toBe(false);
    });
    it('leaves rate limits out, so they stay ordinary failures', () => {
        expect(isAuthRefusal(Object.assign(new Error('API rate limit exceeded for user'), { status: 403 }))).toBe(false);
        expect(isAuthRefusal(Object.assign(new Error('You have exceeded a secondary rate limit'), { status: 403 }))).toBe(false);
        expect(isAuthRefusal(Object.assign(new Error('Forbidden'), { status: 403, errorKind: 'rate-limited' }))).toBe(false);
        expect(isAuthRefusal(Object.assign(new Error('Forbidden'), { status: 403, kind: 'rate-limited' }))).toBe(false);
        expect(isAuthRefusal(Object.assign(new Error('Forbidden'), { status: 403, response: { headers: { 'x-ratelimit-remaining': '0' } } }))).toBe(false);
        expect(isAuthRefusal(Object.assign(new Error('Forbidden'), { status: 403, headers: { 'retry-after': '30' } }))).toBe(false);
        expect(isAuthRefusal(Object.assign(new Error('Forbidden'), { status: 403, errorKind: 'forbidden' }))).toBe(true);
    });
    it.each([
        'git push -u origin pr/403-fix failed: denied',
        '422 Validation Failed',
        '! [rejected] feature/x -> feature/x (non-fast-forward)',
    ])('does not treat %j as a credential refusal', text => {
        expect(isAuthRefusal(new Error(text))).toBe(false);
    });
});

describe('branchBaseName', () => {
    it('derives pr/<short-sha>-<slug> branch names', () => {
        expect(branchBaseName('abc1234', 'Fix: the Thing!')).toBe('pr/abc1234-fix-the-thing');
        expect(branchBaseName('abc1234', '!!!')).toBe('pr/abc1234');
    });
});

describe('createPullRequest (typed git operations)', () => {
    let tempDir: string;
    let git: { [K in keyof PullRequestGit]: ReturnType<typeof vi.fn<PullRequestGit[K]>> };
    let api: FakeApi;
    let apiFor: ReturnType<typeof vi.fn>;
    let sleeps: number[];
    const submit = (input: Partial<Parameters<typeof createPullRequest>[0]> = {}) =>
        createPullRequest({ repoRoot: '/repo', title: 'T', ...input }, {
            git, pullRequestsApi: apiFor, tempDir, sleep: async ms => { sleeps.push(ms); },
        });

    beforeEach(async () => {
        tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'coc-pr-test-'));
        sleeps = [];
        git = {
            remoteUrl: vi.fn().mockResolvedValue(GH_URL), defaultBranch: vi.fn().mockResolvedValue('main'),
            commitsInRange: vi.fn().mockResolvedValue(['abcdef0']), resolveCommit: vi.fn().mockResolvedValue('abcdef0'),
            orderCommits: vi.fn().mockResolvedValue(['abcdef0']), refExists: vi.fn().mockResolvedValue(false),
            fetchBranch: vi.fn().mockResolvedValue(''), shortSha: vi.fn().mockResolvedValue('abcdef0'),
            commitSubject: vi.fn().mockResolvedValue('Add thing'), addWorktree: vi.fn().mockImplementation(async (_repo, _branch, filePath) => filePath),
            removeWorktree: vi.fn().mockResolvedValue(''), deleteBranch: vi.fn().mockResolvedValue(''),
            cherryPick: vi.fn().mockResolvedValue(''), skipCherryPick: vi.fn().mockResolvedValue(''),
            abortCherryPick: vi.fn().mockResolvedValue(''), status: vi.fn().mockResolvedValue(''),
            rebase: vi.fn().mockResolvedValue(''), abortRebase: vi.fn().mockResolvedValue(''),
            pushBranch: vi.fn().mockResolvedValue(''), currentBranch: vi.fn().mockResolvedValue('feature/x'),
            headSha: vi.fn().mockResolvedValue('aaa111'), remoteBranchSha: vi.fn().mockResolvedValue(''),
            pickCommitsInMemory: vi.fn().mockResolvedValue({ kind: 'unsupported' }), createBranch: vi.fn().mockResolvedValue(''),
        };
        api = fakeApi();
        apiFor = vi.fn(async () => api as unknown as IPullRequestsService);
    });
    afterEach(async () => { await fsp.rm(tempDir, { recursive: true, force: true }); });

    it('pushes and creates through separate git and provider seams', async () => {
        expect(await submit({ title: 'My PR', body: 'Body' })).toEqual({
            url: 'https://github.com/example/repo/pull/42', id: 42, provider: 'github', branch: 'feature/x',
            base: 'main', existing: false, autoMerge: { requested: false, enabled: false },
        });
        expect(git.pushBranch).toHaveBeenCalledWith('/repo', 'feature/x');
        expect(apiFor).toHaveBeenCalledWith(GH_URL);
        expect(api.listPullRequests).toHaveBeenCalledWith('', expect.objectContaining({ status: 'open', sourceBranch: 'feature/x', targetBranch: 'main' }));
        expect(api.createPullRequest).toHaveBeenCalledWith('', {
            title: 'My PR', description: 'Body', sourceBranch: 'feature/x', targetBranch: 'main', isDraft: false,
        });
        expect(api.setAutoMerge).not.toHaveBeenCalled();
    });
    it('opens a commits-mode PR without a worktree when Git can pick in memory', async () => {
        git.pickCommitsInMemory.mockResolvedValue({ kind: 'picked', tip: 'feed123' });
        expect(await submit({ commits: 'abcdef0' })).toMatchObject({ branch: 'pr/abcdef0-add-thing', existing: false });
        expect(git.createBranch).toHaveBeenCalledWith('/repo', 'pr/abcdef0-add-thing', 'feed123');
        expect(git.pushBranch).toHaveBeenCalledWith('/repo', 'pr/abcdef0-add-thing');
        expect(git.addWorktree).not.toHaveBeenCalled();
        expect(git.deleteBranch).not.toHaveBeenCalled();
    });
    it('reports an in-memory pick conflict without creating a branch', async () => {
        git.pickCommitsInMemory.mockResolvedValue({ kind: 'conflict', sha: 'abcdef0' });
        await expect(submit({ commits: 'abcdef0' })).rejects.toMatchObject({ code: 'conflict', commit: 'abcdef0' });
        expect(git.createBranch).not.toHaveBeenCalled();
        expect(git.addWorktree).not.toHaveBeenCalled();
    });
    it('deletes the in-memory branch when the push fails', async () => {
        git.pickCommitsInMemory.mockResolvedValue({ kind: 'picked', tip: 'feed123' });
        git.pushBranch.mockRejectedValue(new Error('network down'));
        await expect(submit({ commits: 'abcdef0' })).rejects.toMatchObject({ code: 'command-failed' });
        expect(git.deleteBranch).toHaveBeenCalledWith('/repo', 'pr/abcdef0-add-thing');
    });
    it('opens a draft when asked', async () => {
        await submit({ draft: true });
        expect(api.createPullRequest).toHaveBeenCalledWith('', expect.objectContaining({ isDraft: true }));
    });
    it('skips push when the remote SHA matches', async () => {
        git.remoteBranchSha.mockResolvedValue('aaa111');
        await submit();
        expect(git.pushBranch).not.toHaveBeenCalled();
    });
    it('returns an existing PR without creating another', async () => {
        api.listPullRequests.mockResolvedValue([fakePr(9)]);
        expect(await submit()).toMatchObject({ id: 9, url: 'https://github.com/example/repo/pull/9', existing: true });
        expect(api.createPullRequest).not.toHaveBeenCalled();
    });
    it.each([['main', 'on-base-branch'], ['HEAD', 'detached-head'], ['', 'detached-head']])('rejects branch %s with %s', async (branch, code) => {
        git.currentBranch.mockResolvedValue(branch);
        await expect(submit()).rejects.toMatchObject({ code });
        expect(git.pushBranch).not.toHaveBeenCalled();
    });
    it('honors an explicit base without querying defaults', async () => {
        expect(await submit({ base: 'release' })).toMatchObject({ base: 'release' });
        expect(git.defaultBranch).not.toHaveBeenCalled();
    });
    it('creates an ADO PR and enables auto-complete with the merge method', async () => {
        git.remoteUrl.mockResolvedValue(ADO_URL);
        api.createPullRequest.mockResolvedValue(fakePr(7, `${ADO_URL}/pullrequest/7`));
        expect(await submit({ title: 'A & B "quoted"', autoMerge: true, mergeMethod: 'rebase' }))
            .toMatchObject({ provider: 'ado', id: 7, url: `${ADO_URL}/pullrequest/7`, autoMerge: { requested: true, enabled: true } });
        expect(apiFor).toHaveBeenCalledWith(ADO_URL);
        expect(api.createPullRequest).toHaveBeenCalledWith('', expect.objectContaining({ title: 'A & B "quoted"' }));
        expect(api.setAutoMerge).toHaveBeenCalledWith('', 7, true, { mergeMethod: 'rebase' });
    });
    it('keeps a created PR when auto-merge fails or is unsupported', async () => {
        api.setAutoMerge!.mockRejectedValue(new Error('auto-merge not allowed'));
        expect(await submit({ autoMerge: true })).toMatchObject({ id: 42, autoMerge: {
            requested: true, enabled: false, warning: expect.stringContaining('auto-merge not allowed'),
        } });
        delete api.setAutoMerge;
        expect(await submit({ autoMerge: true })).toMatchObject({ id: 42, autoMerge: {
            requested: true, enabled: false, warning: expect.stringContaining('does not support auto-merge'),
        } });
    });
    describe('auto-merge verification', () => {
        it('retries a transient refusal after creation, then reads the PR back', async () => {
            api.setAutoMerge!
                .mockRejectedValueOnce(refused('Pull request Pull request is in clean status', 'clean', true))
                .mockRejectedValueOnce(refused('Pull request is in unknown status', 'not-ready', true))
                .mockResolvedValueOnce(undefined);
            api.getPullRequest.mockResolvedValue({ ...fakePr(42), autoMerge: { enabled: true, state: 'armed', mergeMethod: 'squash' } });
            expect(await submit({ autoMerge: true, mergeMethod: 'squash' })).toMatchObject({
                autoMerge: { requested: true, enabled: true, mergeMethod: 'squash' },
            });
            expect(api.setAutoMerge).toHaveBeenCalledTimes(3);
            expect(api.setAutoMerge).toHaveBeenLastCalledWith('', 42, true, { mergeMethod: 'squash' });
            expect(sleeps).toEqual([2000, 4000]);
            expect(api.getPullRequest).toHaveBeenCalledWith('', 42);
        });

        it('explains a persistent already-clean refusal after bounded retries', async () => {
            api.setAutoMerge!.mockRejectedValue(refused('Pull request Pull request is in clean status', 'clean', true));
            const { autoMerge } = await submit({ autoMerge: true, mergeMethod: 'squash' });
            expect(autoMerge).toMatchObject({ requested: true, enabled: false, reason: 'clean' });
            expect(autoMerge.warning).toContain('already clean');
            expect(autoMerge.warning).toContain('Pull request Pull request is in clean status (4 attempts)');
            expect(api.setAutoMerge).toHaveBeenCalledTimes(4);
            expect(sleeps).toEqual([2000, 4000, 6000]);
            expect(api.getPullRequest).not.toHaveBeenCalled();
        });

        it('does not retry a lasting refusal and passes GitHub\'s reason on', async () => {
            api.setAutoMerge!.mockRejectedValue(refused('Pull request Auto merge is not allowed for this repository', 'not-allowed', false));
            expect((await submit({ autoMerge: true })).autoMerge).toEqual({
                requested: true, enabled: false, reason: 'not-allowed',
                warning: 'Pull request created, but auto-merge could not be enabled: Pull request Auto merge is not allowed for this repository',
            });
            expect(api.setAutoMerge).toHaveBeenCalledTimes(1);
            expect(sleeps).toEqual([]);
        });

        it('retries provider 5xx failures but not other HTTP errors', async () => {
            api.setAutoMerge!.mockRejectedValueOnce(Object.assign(new Error('Bad gateway'), { status: 502 })).mockResolvedValueOnce(undefined);
            expect((await submit({ autoMerge: true })).autoMerge).toMatchObject({ enabled: true });
            api.setAutoMerge!.mockReset().mockRejectedValue(Object.assign(new Error('Forbidden'), { status: 403 }));
            expect((await submit({ autoMerge: true })).autoMerge).toMatchObject({ enabled: false, reason: 'error' });
            expect(api.setAutoMerge).toHaveBeenCalledTimes(1);
        });

        it('reports enabled: false when the accepted request does not show on the PR', async () => {
            api.getPullRequest.mockResolvedValue({ ...fakePr(42), autoMerge: { enabled: false, state: 'not-enabled' } });
            expect((await submit({ autoMerge: true })).autoMerge).toMatchObject({
                requested: true, enabled: false, reason: 'not-enabled', warning: expect.stringContaining('still shows auto-merge off'),
            });
            expect(api.getPullRequest).toHaveBeenCalledTimes(2);
            expect(sleeps).toEqual([1500]);
        });

        it('accepts a read-back that catches up on the second read', async () => {
            api.getPullRequest
                .mockResolvedValueOnce({ ...fakePr(42), autoMerge: { enabled: false, state: 'not-enabled' } })
                .mockResolvedValueOnce({ ...fakePr(42), autoMerge: { enabled: true, state: 'armed', mergeMethod: 'merge' } });
            expect((await submit({ autoMerge: true })).autoMerge).toEqual({ requested: true, enabled: true, mergeMethod: 'merge' });
        });

        it('does not claim enabled when the read-back fails', async () => {
            api.getPullRequest.mockRejectedValue(new Error('rate limited'));
            expect((await submit({ autoMerge: true })).autoMerge).toMatchObject({
                enabled: false, reason: 'unconfirmed', warning: expect.stringContaining('rate limited'),
            });
        });

        it('warns when the provider uses a different merge method', async () => {
            api.getPullRequest.mockResolvedValue({ ...fakePr(42), autoMerge: { enabled: true, state: 'armed', mergeMethod: 'merge' } });
            expect((await submit({ autoMerge: true, mergeMethod: 'squash' })).autoMerge).toMatchObject({
                enabled: true, mergeMethod: 'merge', warning: expect.stringContaining('"merge" instead of "squash"'),
            });
        });

        it('verifies an existing PR the same way', async () => {
            api.listPullRequests.mockResolvedValue([fakePr(9)]);
            api.getPullRequest.mockResolvedValue({ ...fakePr(9), autoMerge: { enabled: false, state: 'not-enabled' } });
            expect(await submit({ autoMerge: true })).toMatchObject({ existing: true, autoMerge: { enabled: false } });
            expect(api.getPullRequest).toHaveBeenCalledWith('', 9);
        });
    });
    it('reports provider API failures as command-failed', async () => {
        api.createPullRequest.mockRejectedValue(new Error('422 Validation Failed'));
        await expect(submit()).rejects.toMatchObject({ code: 'command-failed', message: 'Could not create the pull request: 422 Validation Failed' });
    });
    it('propagates sign-in errors from the provider API before any push', async () => {
        apiFor.mockRejectedValue(new CreatePullRequestError('not-logged-in', 'No account is connected for this remote.'));
        await expect(submit()).rejects.toMatchObject({ code: 'not-logged-in' });
        expect(git.pushBranch).not.toHaveBeenCalled();
    });
    it('preserves missing-origin and invalid-remote errors before any provider call', async () => {
        git.remoteUrl.mockRejectedValueOnce(new Error('missing'));
        await expect(submit()).rejects.toMatchObject({ code: 'unknown-remote', message: 'The repository at /repo has no `origin` remote.' });
        git.remoteUrl.mockResolvedValue('/srv/git/repo.git');
        await expect(submit()).rejects.toMatchObject({ code: 'unknown-remote' });
        expect(apiFor).not.toHaveBeenCalled();
    });
    it('preserves Git command diagnostics on failure', async () => {
        git.pushBranch.mockRejectedValue(new Error('git push -u origin feature/x failed: denied'));
        await expect(submit()).rejects.toMatchObject({ code: 'command-failed', message: 'git push -u origin feature/x failed: denied' });
    });
    it('reports a refused push as not-authorized with the permissions to fix and authorized fallback guidance', async () => {
        const refused = "git push -u origin feature/x failed: remote: Permission to example/repo.git denied to me.\n"
            + "fatal: unable to access 'https://github.com/example/repo.git/': The requested URL returned error: 403";
        git.pushBranch.mockRejectedValue(new Error(refused));
        const err = await submit().catch(e => e) as CreatePullRequestError;
        expect(err.code).toBe('not-authorized');
        expect(err.message).toContain(refused);
        expect(err.message).toContain('Contents and Pull requests set to Read and write');
        expect(err.message).toContain('Do not hand the pull request to another chat to bypass access controls');
        expect(err.message).toContain('An authorized CLI or API method in the same repository is allowed');
        expect(err.message).toContain('do not silently switch accounts');
        expect(api.createPullRequest).not.toHaveBeenCalled();
    });
    it('reports a refused commits-mode push as not-authorized and cleans up the branch', async () => {
        git.pushBranch.mockRejectedValue(new Error('fatal: Authentication failed for https://github.com/example/repo.git/'));
        await expect(submit({ commits: 'abcdef0' })).rejects.toMatchObject({ code: 'not-authorized' });
        expect(git.deleteBranch).toHaveBeenCalledWith('/repo', 'pr/abcdef0-add-thing');
    });
    it('reports a provider 403 as not-authorized with ADO guidance for ADO remotes', async () => {
        git.remoteUrl.mockResolvedValue(ADO_URL);
        api.createPullRequest.mockRejectedValue(Object.assign(new Error('Forbidden'), { status: 403 }));
        const err = await submit().catch(e => e) as CreatePullRequestError;
        expect(err.code).toBe('not-authorized');
        expect(err.message).toContain('Could not create the pull request: Forbidden');
        expect(err.message).toContain('Code (Read & write)');
    });
    it('reports a GitHub token without PR permission as not-authorized', async () => {
        api.createPullRequest.mockRejectedValue(new Error('Resource not accessible by personal access token'));
        await expect(submit()).rejects.toMatchObject({ code: 'not-authorized' });
    });
    it('requires a title before any IO', async () => {
        await expect(submit({ title: ' ' })).rejects.toMatchObject({ code: 'invalid-input' });
        expect(git.remoteUrl).not.toHaveBeenCalled();
    });
    it('aborts a conflicting pick and cleans the linked worktree and branch', async () => {
        git.cherryPick.mockRejectedValue(new Error('conflict'));
        git.refExists.mockImplementation(async (_cwd, ref) => ref === 'CHERRY_PICK_HEAD');
        git.status.mockResolvedValue('UU file.txt');
        await expect(submit({ commits: 'abc' })).rejects.toMatchObject({ code: 'conflict', commit: 'abcdef0' });
        const worktree = git.addWorktree.mock.calls[0][2];
        expect(git.cherryPick).toHaveBeenCalledWith(worktree, 'abcdef0');
        expect(git.abortCherryPick).toHaveBeenCalledWith(worktree);
        expect(git.removeWorktree).toHaveBeenCalledWith('/repo', worktree);
        expect(git.deleteBranch).toHaveBeenCalledWith('/repo', 'pr/abcdef0-add-thing');
        expect(git.pushBranch).not.toHaveBeenCalled();
        expect(fs.readdirSync(tempDir)).toEqual([]);
    });
    it('skips an empty pick, fetches again, rebases and retains the pushed branch', async () => {
        git.cherryPick.mockRejectedValue(new Error('empty'));
        git.refExists.mockImplementation(async (_cwd, ref) => ref === 'CHERRY_PICK_HEAD');
        await submit({ commits: 'abc' });
        const worktree = git.addWorktree.mock.calls[0][2];
        expect(git.skipCherryPick).toHaveBeenCalledWith(worktree);
        expect(git.fetchBranch.mock.calls).toEqual([['/repo', 'main'], [worktree, 'main']]);
        expect(git.rebase).toHaveBeenCalledWith(worktree, 'main');
        expect(git.pushBranch).toHaveBeenCalledWith(worktree, 'pr/abcdef0-add-thing');
        expect(git.deleteBranch).not.toHaveBeenCalled();
    });
    it('aborts a rebase conflict and removes the branch', async () => {
        git.rebase.mockRejectedValue(new Error('conflict'));
        await expect(submit({ commits: 'abc' })).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('Rebasing onto origin/main conflicted') });
        expect(git.abortRebase).toHaveBeenCalled();
        expect(git.deleteBranch).toHaveBeenCalled();
    });
    it('suffixes generated branches on local collision', async () => {
        git.refExists.mockImplementation(async (_cwd, ref) => ref === 'refs/heads/pr/abcdef0-add-thing');
        expect(await submit({ commits: ['abc'] })).toMatchObject({ branch: 'pr/abcdef0-add-thing-2' });
    });
    it('suffixes explicit branches on remote collision without reading a label', async () => {
        git.refExists.mockImplementation(async (_cwd, ref) => ref === 'refs/remotes/origin/coc/work-items/x');
        expect(await submit({ commits: 'abc', branch: 'coc/work-items/x' })).toMatchObject({ branch: 'coc/work-items/x-2' });
        expect(git.shortSha).not.toHaveBeenCalled();
        expect(git.commitSubject).not.toHaveBeenCalled();
    });
    it('resolves lists and delegates topological ordering', async () => {
        git.resolveCommit.mockImplementation(async (_cwd, ref) => ref + '-sha');
        git.orderCommits.mockResolvedValue(['a-sha', 'b-sha']);
        await submit({ commits: ['b', 'a'] });
        expect(git.orderCommits).toHaveBeenCalledWith('/repo', ['b-sha', 'a-sha']);
        expect(git.cherryPick.mock.calls.map(call => call[1])).toEqual(['a-sha', 'b-sha']);
    });
    it('reports empty ranges without mutation', async () => {
        git.commitsInRange.mockResolvedValue([]);
        await expect(submit({ commits: 'a..b' })).rejects.toMatchObject({ code: 'no-commits' });
        expect(git.fetchBranch).not.toHaveBeenCalled();
    });
    it('uses the returned WSL worktree alias for picks, fetch, rebase and push', async () => {
        const alias = String.raw`\\wsl.localhost\Ubuntu\mnt\c\Temp\worktree`;
        git.addWorktree.mockResolvedValue(alias);
        await submit({ commits: 'abc' });
        expect(git.cherryPick).toHaveBeenCalledWith(alias, 'abcdef0');
        expect(git.fetchBranch).toHaveBeenLastCalledWith(alias, 'main');
        expect(git.rebase).toHaveBeenCalledWith(alias, 'main');
        expect(git.pushBranch).toHaveBeenCalledWith(alias, 'pr/abcdef0-add-thing');
        expect(git.removeWorktree).toHaveBeenCalledWith('/repo', alias);
    });
    it('passes the selected repository on every run', async () => {
        await submit({ repoRoot: '/other/repo' });
        for (const op of ['remoteUrl', 'defaultBranch', 'currentBranch', 'headSha', 'remoteBranchSha', 'pushBranch'] as const) {
            expect(git[op].mock.calls[0][0]).toBe('/other/repo');
        }
    });
});

describe('createPullRequest commits mode (real git)', () => {
    let root: string;
    let remote: string;
    let repo: string;

    const git = (cwd: string, ...args: string[]) =>
        execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

    beforeEach(async () => {
        root = await fsp.mkdtemp(path.join(os.tmpdir(), 'coc-pr-git-'));
        remote = path.join(root, 'remote.git');
        repo = path.join(root, 'repo');
        git(root, 'init', '--bare', '-b', 'main', remote);
        git(root, 'init', '-b', 'main', repo);
        for (const [k, v] of [['user.email', 't@example.com'], ['user.name', 'T'], ['commit.gpgsign', 'false']]) {
            git(repo, 'config', k, v);
        }
        // `remote.origin.url` looks like GitHub; git rewrites it to the local bare repo.
        git(repo, 'remote', 'add', 'origin', GH_URL);
        git(repo, 'config', `url.${remote}.insteadOf`, GH_URL);
        fs.writeFileSync(path.join(repo, 'file.txt'), 'base\n');
        git(repo, 'add', '.');
        git(repo, 'commit', '-m', 'base');
        git(repo, 'push', '-u', 'origin', 'main');
    });

    afterEach(async () => {
        await fsp.rm(root, { recursive: true, force: true });
    });

    /** Forge/Rust git; fake provider API. */
    const pullRequestsApi = async () => fakeApi(fakePr(1)) as unknown as IPullRequestsService;

    it('aborts on a conflict and leaves the caller repo, branch and HEAD unchanged', async () => {
        // Base moves on the remote; the local commit edits the same line.
        fs.writeFileSync(path.join(repo, 'file.txt'), 'local change\n');
        git(repo, 'commit', '-am', 'local edit');
        const localSha = git(repo, 'rev-parse', 'HEAD');
        git(repo, 'switch', '-c', 'upstream-work', 'origin/main');
        fs.writeFileSync(path.join(repo, 'file.txt'), 'upstream change\n');
        git(repo, 'commit', '-am', 'upstream edit');
        git(repo, 'push', 'origin', 'upstream-work:main');
        git(repo, 'switch', 'main');
        // Leave the caller's worktree dirty.
        fs.writeFileSync(path.join(repo, 'dirty.txt'), 'dirty\n');
        const headBefore = git(repo, 'rev-parse', 'HEAD');
        const tempDir = path.join(root, 'tmp');
        fs.mkdirSync(tempDir);

        const err = await createPullRequest({ repoRoot: repo, title: 'T', commits: localSha }, { pullRequestsApi, tempDir })
            .catch(e => e);

        expect(err).toMatchObject({ code: 'conflict', commit: localSha });
        expect(git(repo, 'rev-parse', 'HEAD')).toBe(headBefore);
        expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
        expect(git(repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
        expect(git(repo, 'branch', '--list', 'pr/*')).toBe('');
        expect(fs.readdirSync(tempDir)).toEqual([]);
        expect(fs.existsSync(path.join(repo, 'dirty.txt'))).toBe(true);
    });

    it('replays onto moved base in memory, skipping commits already on base', async () => {
        fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
        git(repo, 'add', 'a.txt');
        git(repo, 'commit', '-m', 'Add a', '-m', 'Second paragraph.');
        const first = git(repo, 'rev-parse', 'HEAD');
        fs.writeFileSync(path.join(repo, 'b.txt'), 'b\n');
        git(repo, 'add', 'b.txt');
        git(repo, 'commit', '-m', 'Add b');
        const second = git(repo, 'rev-parse', 'HEAD');
        // Base moves on the remote and already contains b.txt.
        git(repo, 'switch', '-c', 'upstream-work', 'origin/main');
        fs.writeFileSync(path.join(repo, 'b.txt'), 'b\n');
        fs.writeFileSync(path.join(repo, 'c.txt'), 'c\n');
        git(repo, 'add', '.');
        git(repo, 'commit', '-m', 'upstream');
        git(repo, 'push', 'origin', 'upstream-work:main');
        git(repo, 'switch', 'main');
        const tempDir = path.join(root, 'tmp');
        fs.mkdirSync(tempDir);

        const result = await createPullRequest({ repoRoot: repo, title: 'T', commits: [first, second] }, { pullRequestsApi, tempDir });

        const branch = `refs/heads/${result.branch}`;
        expect(git(remote, 'ls-tree', '--name-only', branch).split('\n').sort()).toEqual(['a.txt', 'b.txt', 'c.txt', 'file.txt']);
        expect(git(remote, 'rev-list', '--count', `main..${branch}`)).toBe('1');
        expect(git(remote, 'log', '-1', '--format=%B', branch)).toBe('Add a\n\nSecond paragraph.');
        expect(git(repo, 'rev-parse', 'HEAD')).toBe(second);
        expect(fs.readdirSync(tempDir)).toEqual([]);
    });

    it('cherry-picks onto a fresh branch, pushes it, and cleans up the worktree', async () => {
        fs.writeFileSync(path.join(repo, 'new.txt'), 'new\n');
        git(repo, 'add', 'new.txt');
        git(repo, 'commit', '-m', 'Add new file');
        const sha = git(repo, 'rev-parse', 'HEAD');
        fs.writeFileSync(path.join(repo, 'dirty.txt'), 'dirty\n');
        const tempDir = path.join(root, 'tmp');
        fs.mkdirSync(tempDir);

        const result = await createPullRequest({ repoRoot: repo, title: 'T', commits: `${sha}~1..${sha}` }, { pullRequestsApi, tempDir });

        expect(result).toMatchObject({ provider: 'github', id: 1, base: 'main', existing: false });
        expect(result.branch).toMatch(/^pr\/[0-9a-f]+-add-new-file$/);
        expect(git(remote, 'rev-parse', `refs/heads/${result.branch}^{tree}`)).toBe(git(repo, 'rev-parse', `${sha}^{tree}`));
        expect(git(remote, 'log', '-1', '--format=%an <%ae>|%s', `refs/heads/${result.branch}`)).toBe(git(repo, 'log', '-1', '--format=%an <%ae>|%s', sha));
        expect(git(repo, 'rev-parse', 'HEAD')).toBe(sha);
        expect(git(repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
        expect(fs.readdirSync(tempDir)).toEqual([]);
    });
});

describe('defaultPullRequestsApi', () => {
    let dataDir: string;
    beforeEach(async () => { dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'coc-pr-api-')); });
    afterEach(async () => {
        const { resetAccountsServicesForTests } = await import('../../src/server/accounts/accounts-service');
        resetAccountsServicesForTests();
        await fsp.rm(dataDir, { recursive: true, force: true });
    });

    it('reports not-logged-in when no GitHub account or token exists', async () => {
        await expect(defaultPullRequestsApi(GH_URL, dataDir)).rejects.toMatchObject({
            code: 'not-logged-in', message: expect.stringContaining('Settings > Accounts'),
        });
    });

    it('falls back to the providers.json GitHub token', async () => {
        await fsp.writeFile(path.join(dataDir, 'providers.json'), JSON.stringify({ providers: { github: { token: 'ghp_test' } } }));
        const api = await defaultPullRequestsApi(GH_URL, dataDir);
        expect(typeof api.createPullRequest).toBe('function');
    });

    it('maps a bound account that needs sign-in to not-logged-in', async () => {
        const { getAccountsService } = await import('../../src/server/accounts/accounts-service');
        const accounts = getAccountsService(dataDir);
        await accounts.setRules([{ pattern: 'github.com', login: 'octocat' }]);
        await expect(defaultPullRequestsApi(GH_URL, dataDir)).rejects.toMatchObject({ code: 'not-logged-in' });
    });
});

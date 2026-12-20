import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadNativeGit } from '@plusplusoneplusplus/coc-native';
import { createPullRequestGit, isPushUpToDate, pullRequestGit, pushFailureDetail } from '../../src/git/pull-request-git';
import { setGitNetworkEnvProvider } from '../../src/git/network-env';
import { ensureGitSafeDirectoryAsync } from '../../src/git/safe-directory';
import { execFileAsync } from '@plusplusoneplusplus/coc-core/platform';
import { resolveWorkspaceExecutionContext, translatePathForHostFilesystem } from '@plusplusoneplusplus/coc-native';

vi.mock('@plusplusoneplusplus/coc-native', async (importOriginal) => ({
    ...(await (async (original) => ({
        ...await original<typeof import('@plusplusoneplusplus/coc-native')>(),
        loadNativeGit: vi.fn(() => ({ execGit: vi.fn() })),
    }))(importOriginal)),
    ...(await (async (importOriginal) => {
        const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>();
        return {
            resolveWorkspaceExecutionContext: vi.fn(),
            translatePathForHostFilesystem: vi.fn((filePath: string) => filePath),
            getWslExecutablePath: vi.fn(() => 'wsl.exe')
        };
    })(importOriginal))
}));
vi.mock('../../src/git/safe-directory', () => ({ ensureGitSafeDirectoryAsync: vi.fn() }));
vi.mock('@plusplusoneplusplus/coc-core/platform', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-core/platform')>();
    return {
        ...actual,
        execFileAsync: vi.fn()
    };
});

const native = vi.fn();
const repo = '/repo';
const wsl = { kind: 'wsl' as const, distro: 'Ubuntu', linuxWorkingDirectory: repo, originalWorkingDirectory: repo };
beforeEach(() => {
    vi.clearAllMocks();
    native.mockReset().mockResolvedValue('');
    vi.mocked(loadNativeGit).mockReturnValue({ execGit: native } as unknown as ReturnType<typeof loadNativeGit>);
    vi.mocked(resolveWorkspaceExecutionContext).mockReturnValue({ kind: 'windows', workingDirectory: repo });
    vi.mocked(ensureGitSafeDirectoryAsync).mockResolvedValue(undefined);
    vi.mocked(execFileAsync).mockReset().mockResolvedValue({ stdout: '', stderr: '' });
});

const cases: Array<[string, () => Promise<unknown>, string[], number, boolean]> = [
    ['remote URL', () => pullRequestGit.remoteUrl(repo), ['config', '--get', 'remote.origin.url'], 30_000, false],
    ['range', () => pullRequestGit.commitsInRange(repo, 'a..b'), ['rev-list', '--reverse', 'a..b'], 30_000, false],
    ['commit', () => pullRequestGit.resolveCommit(repo, 'a'), ['rev-parse', '--verify', 'a^{commit}'], 30_000, false],
    ['order', () => pullRequestGit.orderCommits(repo, ['b', 'a']), ['rev-list', '--reverse', '--topo-order', 'b', 'a'], 30_000, false],
    ['ref', () => pullRequestGit.refExists(repo, 'refs/heads/x'), ['rev-parse', '--verify', '--quiet', 'refs/heads/x'], 30_000, false],
    ['fetch', () => pullRequestGit.fetchBranch(repo, 'main'), ['fetch', 'origin', 'main'], 600_000, true],
    ['short SHA', () => pullRequestGit.shortSha(repo, 'a'), ['rev-parse', '--short', 'a'], 30_000, false],
    ['subject', () => pullRequestGit.commitSubject(repo, 'a'), ['log', '-1', '--pretty=%s', 'a'], 30_000, false],
    ['add worktree', () => pullRequestGit.addWorktree(repo, 'topic', '/temp/worktree', 'main'), ['worktree', 'add', '-b', 'topic', '/temp/worktree', 'origin/main'], 600_000, false],
    ['remove worktree', () => pullRequestGit.removeWorktree(repo, '/temp/worktree'), ['worktree', 'remove', '--force', '/temp/worktree'], 600_000, false],
    ['delete branch', () => pullRequestGit.deleteBranch(repo, 'topic'), ['branch', '-D', 'topic'], 30_000, false],
    ['pick', () => pullRequestGit.cherryPick(repo, 'a'), ['cherry-pick', 'a'], 600_000, false],
    ['skip', () => pullRequestGit.skipCherryPick(repo), ['cherry-pick', '--skip'], 600_000, false],
    ['abort pick', () => pullRequestGit.abortCherryPick(repo), ['cherry-pick', '--abort'], 30_000, false],
    ['status', () => pullRequestGit.status(repo), ['status', '--porcelain'], 30_000, false],
    ['rebase', () => pullRequestGit.rebase(repo, 'main'), ['rebase', 'origin/main'], 600_000, false],
    ['abort rebase', () => pullRequestGit.abortRebase(repo), ['rebase', '--abort'], 30_000, false],
    ['push', () => pullRequestGit.pushBranch(repo, 'topic'), ['push', '-u', 'origin', 'topic'], 600_000, true],
    ['current branch', () => pullRequestGit.currentBranch(repo), ['rev-parse', '--abbrev-ref', 'HEAD'], 30_000, false],
    ['HEAD', () => pullRequestGit.headSha(repo), ['rev-parse', 'HEAD'], 30_000, false],
    ['remote SHA', () => pullRequestGit.remoteBranchSha(repo, 'topic'), ['ls-remote', '--heads', 'origin', 'refs/heads/topic'], 15_000, true],
];

for (const transport of ['host', 'wsl']) {
    describe(`PR git ${transport} routing`, () => {
        beforeEach(() => {
            if (transport === 'wsl') vi.mocked(resolveWorkspaceExecutionContext).mockReturnValue(wsl);
        });
        it.each(cases)('%s ensures safe.directory and dispatches with its deadline', async (_label, call, args, timeout, noPrompt) => {
            await call();
            expect(ensureGitSafeDirectoryAsync).toHaveBeenCalledWith(repo);
            if (transport === 'host') {
                expect(native).toHaveBeenCalledWith(args, repo, expect.objectContaining({ timeout,
                    env: noPrompt ? { GIT_TERMINAL_PROMPT: '0' } : undefined }));
                expect(execFileAsync).not.toHaveBeenCalled();
            } else {
                expect(execFileAsync).toHaveBeenCalledWith('wsl.exe', [
                    '-d', 'Ubuntu', '--cd', repo, '--',
                    ...(noPrompt ? ['env', 'GIT_TERMINAL_PROMPT=0'] : []),
                    'git', '-C', repo, ...args,
                ], expect.objectContaining({ timeout }));
                expect(native).not.toHaveBeenCalled();
            }
        });
        it('prefers symbolic origin HEAD without probing main or master', async () => {
            native.mockResolvedValue('origin/release\n');
            vi.mocked(execFileAsync).mockResolvedValue({ stdout: 'origin/release\n', stderr: '' });
            expect(await pullRequestGit.defaultBranch(repo)).toBe('release');
            expect(transport === 'host' ? native : execFileAsync).toHaveBeenCalledTimes(1);
        });
        it('propagates worktree creation failures without running follow-up commands', async () => {
            native.mockRejectedValue(new Error('worktree failed'));
            vi.mocked(execFileAsync).mockRejectedValue({ stderr: 'worktree failed' });
            await expect(pullRequestGit.addWorktree(repo, 'topic', '/temp/worktree', 'main'))
                .rejects.toThrow('worktree failed');
            expect(transport === 'host' ? native : execFileAsync).toHaveBeenCalledTimes(1);
        });
        it('probes remote HEAD with no prompt and a 15s deadline', async () => {
            native.mockRejectedValueOnce(new Error('no ref')).mockResolvedValueOnce('ref: refs/heads/trunk\tHEAD\nsha\tHEAD');
            vi.mocked(execFileAsync).mockRejectedValueOnce(new Error('no ref')).mockResolvedValueOnce({ stdout: 'ref: refs/heads/trunk\tHEAD\nsha\tHEAD', stderr: '' });
            expect(await pullRequestGit.defaultBranch(repo)).toBe('trunk');
            if (transport === 'host') expect(native).toHaveBeenLastCalledWith(['ls-remote', '--symref', 'origin', 'HEAD'], repo,
                expect.objectContaining({ timeout: 15_000, env: { GIT_TERMINAL_PROMPT: '0' } }));
            else expect(execFileAsync).toHaveBeenLastCalledWith('wsl.exe', expect.arrayContaining(['env', 'GIT_TERMINAL_PROMPT=0', 'git', '-C', repo, 'ls-remote', '--symref', 'origin', 'HEAD']), expect.objectContaining({ timeout: 15_000 }));
        });
        it('falls back to main when both probes fail or return malformed output', async () => {
            native.mockRejectedValue(new Error('offline'));
            vi.mocked(execFileAsync).mockRejectedValue(new Error('offline'));
            expect(await pullRequestGit.defaultBranch(repo)).toBe('main');
            native.mockResolvedValue('unexpected');
            vi.mocked(execFileAsync).mockResolvedValue({ stdout: 'unexpected', stderr: '' });
            expect(await pullRequestGit.defaultBranch(repo)).toBe('main');
        });
    });
}

it('parses ranges, filters topological output and extracts the remote SHA', async () => {
    native.mockResolvedValueOnce('a\nb\n').mockResolvedValueOnce('ancestor\na\nb\n').mockResolvedValueOnce('b\trefs/heads/topic\n');
    expect(await pullRequestGit.commitsInRange(repo, 'a..b')).toEqual(['a', 'b']);
    expect(await pullRequestGit.orderCommits(repo, ['b', 'a'])).toEqual(['a', 'b']);
    expect(await pullRequestGit.remoteBranchSha(repo, 'topic')).toBe('b');
});
it('returns false for missing refs and propagates ordinary operation errors', async () => {
    native.mockRejectedValue(new Error('git failed: missing'));
    expect(await pullRequestGit.refExists(repo, 'absent')).toBe(false);
    await expect(pullRequestGit.resolveCommit(repo, 'absent')).rejects.toThrow('missing');
});
it('translates Windows worktree paths and returns the distro alias for later operations', async () => {
    vi.mocked(resolveWorkspaceExecutionContext).mockReturnValue(wsl);
    const filePath = String.raw`C:\Temp\work tree`;
    const alias = String.raw`\\wsl.localhost\Ubuntu\mnt\c\Temp\work tree`;
    vi.mocked(translatePathForHostFilesystem).mockReturnValueOnce(alias);
    expect(await pullRequestGit.addWorktree(repo, 'topic', filePath, 'main')).toBe(alias);
    expect(execFileAsync).toHaveBeenLastCalledWith('wsl.exe', expect.arrayContaining(['-b', 'topic', '/mnt/c/Temp/work tree', 'origin/main']), expect.anything());
    await pullRequestGit.removeWorktree(repo, alias);
    expect(execFileAsync).toHaveBeenLastCalledWith('wsl.exe', expect.arrayContaining(['worktree', 'remove', '--force', '/mnt/c/Temp/work tree']), expect.anything());
});
it('never shares the repository root between operations', async () => {
    await pullRequestGit.headSha('/first');
    await pullRequestGit.headSha('/second');
    expect(native.mock.calls.map(call => call[1])).toEqual(['/first', '/second']);
});

it('rejects a worktree from another distro before creating a branch', async () => {
    vi.mocked(resolveWorkspaceExecutionContext).mockReturnValue(wsl);
    await expect(pullRequestGit.addWorktree(repo, 'topic', String.raw`\\wsl$\Debian\tmp\worktree`, 'main'))
        .rejects.toThrow('expected "Ubuntu"');
    expect(execFileAsync).not.toHaveBeenCalled();
});

it('keeps the exact commands and deadlines when a caller injects its own runner', async () => {
    const run = vi.fn().mockResolvedValueOnce('origin/release').mockResolvedValueOnce('');
    const git = createPullRequestGit(run);
    expect(await git.defaultBranch(repo)).toBe('release');
    await git.pushBranch(repo, 'topic');
    expect(await git.addWorktree(repo, 'topic', '/temp/worktree', 'release')).toBe('/temp/worktree');
    expect(run.mock.calls).toEqual([
        [repo, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']],
        [repo, ['push', '-u', 'origin', 'topic'], { timeout: 600_000, env: { GIT_TERMINAL_PROMPT: '0' } }],
        [repo, ['worktree', 'add', '-b', 'topic', '/temp/worktree', 'origin/release'], { timeout: 600_000 }],
    ]);
    expect(native).not.toHaveBeenCalled();
    expect(execFileAsync).not.toHaveBeenCalled();
});

it('adds the registered network credentials to fetch, push and ls-remote only', async () => {
    const run = vi.fn().mockResolvedValue('');
    const git = createPullRequestGit(run);
    setGitNetworkEnvProvider(async root => (root === repo ? { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'k', GIT_CONFIG_VALUE_0: 'v' } : undefined));
    try {
        await git.fetchBranch(repo, 'main');
        await git.pushBranch(repo, 'topic');
        await git.remoteBranchSha(repo, 'topic');
        await git.status(repo);
    } finally {
        setGitNetworkEnvProvider(undefined);
    }
    const creds = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'k', GIT_CONFIG_VALUE_0: 'v', GIT_TERMINAL_PROMPT: '0' };
    expect(run.mock.calls.map(call => call[2]?.env)).toEqual([creds, creds, creds, undefined]);
});

it('fails a push when the credential provider fails, instead of using other credentials', async () => {
    const run = vi.fn().mockResolvedValue('');
    setGitNetworkEnvProvider(async () => { throw new Error('account "work" is not signed in'); });
    try {
        await expect(createPullRequestGit(run).pushBranch(repo, 'topic')).rejects.toThrow('not signed in');
    } finally {
        setGitNetworkEnvProvider(undefined);
    }
    expect(run).not.toHaveBeenCalled();
});

describe('pushBranch result', () => {
    const push = ['push', '-u', 'origin', 'topic'];
    const githubHint = [
        'remote: ',
        "remote: Create a pull request for 'topic' on GitHub by visiting:",
        'remote:      https://github.com/example/repo/pull/new/topic',
        'remote: ',
        'To https://github.com/example/repo.git',
        ' * [new branch]      topic -> topic',
        "branch 'topic' set up to track 'origin/topic'.",
    ].join('\n');
    const rejected = [
        'To https://github.com/example/repo.git',
        ' ! [rejected]        topic -> topic (non-fast-forward)',
        "error: failed to push some refs to 'https://github.com/example/repo.git'",
        'hint: Updates were rejected because the tip of your current branch is behind',
    ].join('\n');
    const failed = (stderr: string) => new Error(`git push -u origin topic failed: ${stderr}`);

    it('drops progress and host hint lines, keeping real errors', () => {
        expect(pushFailureDetail(githubHint)).toBe('');
        expect(pushFailureDetail(rejected)).toBe([
            '! [rejected]        topic -> topic (non-fast-forward)',
            "error: failed to push some refs to 'https://github.com/example/repo.git'",
            'hint: Updates were rejected because the tip of your current branch is behind',
        ].join('\n'));
        expect(pushFailureDetail('remote: Permission to example/repo.git denied to someone.\nfatal: unable to access'))
            .toBe('remote: Permission to example/repo.git denied to someone.\nfatal: unable to access');
        expect(isPushUpToDate('Everything up-to-date')).toBe(true);
        expect(isPushUpToDate(rejected)).toBe(false);
    });

    it('succeeds when git exits 0 with the GitHub new-branch hint on stderr', async () => {
        const run = vi.fn().mockResolvedValue('');
        await expect(createPullRequestGit(run).pushBranch(repo, 'topic')).resolves.toBe('');
        expect(run).toHaveBeenCalledTimes(1);
    });

    it('succeeds when the branch is already up to date', async () => {
        const run = vi.fn().mockRejectedValueOnce(failed('Everything up-to-date'));
        await expect(createPullRequestGit(run).pushBranch(repo, 'topic')).resolves.toBe('');
        expect(run).toHaveBeenCalledTimes(1);
    });

    it('succeeds when git fails after the remote branch already matches the local tip', async () => {
        const run = vi.fn(async (_root: string, args: string[]) => {
            if (args[0] === 'push') throw failed(githubHint);
            if (args[0] === 'rev-parse') return 'abc123';
            return 'abc123\trefs/heads/topic';
        });
        await expect(createPullRequestGit(run).pushBranch(repo, 'topic')).resolves.toBe('');
        expect(run.mock.calls.map(call => call[1])).toEqual([
            push,
            ['rev-parse', '--verify', 'refs/heads/topic^{commit}'],
            ['ls-remote', '--heads', 'origin', 'refs/heads/topic'],
        ]);
    });

    it('never reports the hint as the error when the push did not land', async () => {
        const run = vi.fn(async (_root: string, args: string[]) => {
            if (args[0] === 'push') throw failed(githubHint);
            if (args[0] === 'rev-parse') return 'abc123';
            return '';
        });
        const err = await createPullRequestGit(run).pushBranch(repo, 'topic').catch(e => e as Error);
        expect(err).toBeInstanceOf(Error);
        expect(err.message).toMatch(/^git push -u origin topic failed: git exited non-zero or timed out/);
        expect(err.message).not.toContain('Create a pull request');
    });

    it('still fails a non-fast-forward rejection, with the rejection as the error', async () => {
        const run = vi.fn(async (_root: string, args: string[]) => {
            if (args[0] === 'push') throw failed(rejected);
            if (args[0] === 'rev-parse') return 'abc123';
            return 'def456\trefs/heads/topic';
        });
        const err = await createPullRequestGit(run).pushBranch(repo, 'topic').catch(e => e as Error);
        expect(err.message).toContain('! [rejected]        topic -> topic (non-fast-forward)');
        expect(err.message).toContain('error: failed to push some refs');
        expect(err.message).not.toContain('To https://');
    });

    it('fails when the remote check itself fails', async () => {
        const run = vi.fn(async (_root: string, args: string[]) => {
            if (args[0] === 'push') throw failed('fatal: unable to access: Could not resolve host');
            throw new Error('offline');
        });
        await expect(createPullRequestGit(run).pushBranch(repo, 'topic')).rejects.toThrow('Could not resolve host');
    });
});

describe('pickCommitsInMemory', () => {
    it.each(['git version 2.39.5 (Apple Git-154)', 'git version 1.9.0', 'unreadable'])('falls back to a worktree on %s', async version => {
        const run = vi.fn().mockResolvedValue(version);
        expect(await createPullRequestGit(run).pickCommitsInMemory(repo, 'main', ['a'])).toEqual({ kind: 'unsupported' });
        expect(run).toHaveBeenCalledTimes(1);
    });

    it('falls back to a worktree for a merge commit', async () => {
        const run = vi.fn(async (_root: string, args: string[]) => {
            if (args[0] === 'version') return 'git version 2.43.0';
            if (args[0] === 'rev-parse') return 'tip';
            return 'm p1 p2';
        });
        expect(await createPullRequestGit(run).pickCommitsInMemory(repo, 'main', ['m'])).toEqual({ kind: 'unsupported' });
    });

    it('reports a conflict when merge-tree fails with nothing on stderr, and rethrows real errors', async () => {
        const runWith = (error: Error) => vi.fn(async (_root: string, args: string[]) => {
            if (args[0] === 'version') return 'git version 2.45.1';
            if (args[0] === 'rev-parse') return 'tip';
            if (args[0] === 'rev-list') return 'a parent';
            throw error;
        });
        expect(await createPullRequestGit(runWith(new Error('git merge-tree failed: '))).pickCommitsInMemory(repo, 'main', ['a']))
            .toEqual({ kind: 'conflict', sha: 'a' });
        await expect(createPullRequestGit(runWith(new Error('git merge-tree failed: fatal: bad object'))).pickCommitsInMemory(repo, 'main', ['a']))
            .rejects.toThrow('bad object');
    });
});

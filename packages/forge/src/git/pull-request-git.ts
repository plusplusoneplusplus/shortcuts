import { execGitAsync, type ExecGitOptions } from './exec';
import { gitNetworkEnv } from './network-env';
import { addWorktree, removeWorktree, worktreeExecutionPath } from './worktrees';
import { resolveWorkspaceExecutionContext, translatePathForHostFilesystem } from '@plusplusoneplusplus/coc-core/platform';

const LOCAL_TIMEOUT = 30_000;
const LONG_RUNNING_TIMEOUT = 600_000;
const PROBE_TIMEOUT = 15_000;
const NO_PROMPT = { GIT_TERMINAL_PROMPT: '0' };

/** Result of {@link createPullRequestGit}'s `pickCommitsInMemory`. */
export type InMemoryPickResult =
    | { kind: 'picked'; tip: string }
    | { kind: 'conflict'; sha: string }
    /** Git is older than 2.40 (no `merge-tree --merge-base`) or a commit is a merge: use a worktree. */
    | { kind: 'unsupported' };

/** `git version` output to [major, minor], or undefined when unreadable. */
function parseGitVersion(text: string): [number, number] | undefined {
    const match = text.match(/(\d+)\.(\d+)/);
    return match ? [Number(match[1]), Number(match[2])] : undefined;
}

/** A failed `merge-tree --write-tree` with nothing on stderr is a conflict (exit 1); anything else is an error. */
function isMergeTreeConflict(err: unknown): boolean {
    return err instanceof Error && /failed:\s*$/.test(err.message);
}

/**
 * Lines `git push` writes to stderr on success: progress, the `To <url>` /
 * `* [new branch]` report, the upstream note, and host hints such as GitHub's
 * "Create a pull request for '<branch>' on GitHub by visiting: <url>".
 * Real failure lines (`! [rejected]`, `error:`, `fatal:`, `hint:`, and
 * `remote:` lines like "Permission to … denied") are never matched.
 */
const PUSH_NOISE: readonly RegExp[] = [
    /^remote:\s*$/,
    /^remote:\s*Create a pull request for .* by visiting:?\s*$/i,
    /^remote:\s*To create a merge request for /i,
    /^remote:\s*https?:\/\/\S+\s*$/,
    /^remote:\s*(Resolving deltas|Analyzing objects|Storing packfile|Storing index|Counting objects|Compressing objects|Total \d+|Powered by)\b/i,
    /^(Enumerating objects|Counting objects|Delta compression|Compressing objects|Writing objects|Total \d+)\b/,
    /^To \S+\s*$/,
    /^\*\s+\[new (branch|tag)\]/,
    /^[0-9a-f]{7,}\.\.[0-9a-f]{7,}\s+\S+\s+->\s+\S+$/,
    /^branch '.*' set up to track /,
];

/**
 * The failure text of a `git push` with its success noise removed, so a hint
 * such as GitHub's "Create a pull request … by visiting" is never presented
 * as the error. Empty when nothing but noise remains.
 */
export function pushFailureDetail(text: string): string {
    return text
        .split(/\r?\n/)
        .filter(line => !PUSH_NOISE.some(noise => noise.test(line.trim())))
        .join('\n')
        .trim();
}

/** True when `git push` reported nothing to push. */
export function isPushUpToDate(text: string): boolean {
    return /^Everything up-to-date\s*$/m.test(text);
}

/** Runs `git <args>` for `repoRoot` and resolves with trimmed stdout. */
export type PullRequestGitRunner = (repoRoot: string, args: string[], options?: ExecGitOptions) => Promise<string>;

/** All operations retain an explicit repository root, including linked worktrees. */
async function runNative(repoRoot: string, args: string[], options?: ExecGitOptions): Promise<string> {
    return (await execGitAsync(args, repoRoot, {
        maxBuffer: 10 * 1024 * 1024,
        timeout: LOCAL_TIMEOUT,
        ...options,
    })).trim();
}

/**
 * Typed Git operations for PR submission. Host execution uses Rust's execGit;
 * WSL routing and path translation stay in Forge. CLI authentication stays with
 * the caller. Range-service default-branch heuristics deliberately differ.
 * Callers that inject their own git runner keep these exact commands.
 */
export function createPullRequestGit(run: PullRequestGitRunner = runNative) {
    /** True when `origin/<branch>` already points at the local branch tip. */
    async function branchLanded(repoRoot: string, branch: string, env: Record<string, string>): Promise<boolean> {
        try {
            const local = await run(repoRoot, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`]);
            const line = await run(repoRoot, ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], { timeout: PROBE_TIMEOUT, env });
            return !!local && line.split(/\s+/)[0] === local;
        } catch { return false; }
    }
    const worktreeRunner = (args: string[], repoRoot: string, options?: ExecGitOptions) => run(repoRoot, args, options);
    return {
        remoteUrl: (repoRoot: string): Promise<string> => run(repoRoot, ['config', '--get', 'remote.origin.url']),
        async defaultBranch(repoRoot: string): Promise<string> {
            try {
                const head = await run(repoRoot, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
                if (head.startsWith('origin/')) return head.slice('origin/'.length);
            } catch { /* Ask the remote when the local symbolic ref is absent. */ }
            try {
                const output = await run(repoRoot, ['ls-remote', '--symref', 'origin', 'HEAD'], {
                    timeout: PROBE_TIMEOUT, env: NO_PROMPT,
                });
                const match = output.match(/^ref:\s+refs\/heads\/(\S+)\s+HEAD/m);
                if (match) return match[1];
            } catch { /* An offline or inaccessible remote uses the common default. */ }
            return 'main';
        },
        async commitsInRange(repoRoot: string, range: string): Promise<string[]> {
            return (await run(repoRoot, ['rev-list', '--reverse', range])).split(/\s+/).filter(Boolean);
        },
        resolveCommit: (repoRoot: string, ref: string): Promise<string> => run(repoRoot, ['rev-parse', '--verify', `${ref}^{commit}`]),
        async orderCommits(repoRoot: string, shas: string[]): Promise<string[]> {
            const wanted = new Set(shas);
            return (await run(repoRoot, ['rev-list', '--reverse', '--topo-order', ...shas]))
                .split(/\s+/).filter(sha => wanted.has(sha));
        },
        async refExists(repoRoot: string, ref: string): Promise<boolean> {
            try {
                await run(repoRoot, ['rev-parse', '--verify', '--quiet', ref]);
                return true;
            } catch { return false; }
        },
        fetchBranch: async (repoRoot: string, base: string): Promise<string> => run(repoRoot, ['fetch', 'origin', base], {
            timeout: LONG_RUNNING_TIMEOUT, env: { ...(await gitNetworkEnv(repoRoot)), ...NO_PROMPT },
        }),
        shortSha: (repoRoot: string, sha: string): Promise<string> => run(repoRoot, ['rev-parse', '--short', sha]),
        commitSubject: (repoRoot: string, sha: string): Promise<string> => run(repoRoot, ['log', '-1', '--pretty=%s', sha]),
        async addWorktree(repoRoot: string, branch: string, filePath: string, base: string): Promise<string> {
            const hostPath = translatePathForHostFilesystem(worktreeExecutionPath(repoRoot, filePath), resolveWorkspaceExecutionContext(repoRoot));
            await addWorktree(repoRoot, { path: filePath, branch, base: `origin/${base}` }, worktreeRunner);
            // A Windows temp directory still belongs to this distro's Git worktree.
            // Its UNC alias keeps all subsequent operations on the WSL path.
            return hostPath;
        },
        removeWorktree: (repoRoot: string, filePath: string): Promise<void> =>
            removeWorktree(repoRoot, filePath, { force: true }, worktreeRunner),
        deleteBranch: (repoRoot: string, branch: string): Promise<string> => run(repoRoot, ['branch', '-D', branch]),
        /**
         * Replays `commits` onto `origin/<base>` without a checkout: each pick is a
         * `merge-tree --write-tree` three-way merge plus `commit-tree`, keeping the
         * original author and message. Picks already on base are skipped. Nothing
         * is written outside the object database, so a conflict leaves no state.
         */
        async pickCommitsInMemory(repoRoot: string, base: string, commits: string[]): Promise<InMemoryPickResult> {
            const version = parseGitVersion(await run(repoRoot, ['version']));
            if (!version || version[0] < 2 || (version[0] === 2 && version[1] < 40)) return { kind: 'unsupported' };
            let tip = await run(repoRoot, ['rev-parse', '--verify', `origin/${base}^{commit}`]);
            for (const sha of commits) {
                const parents = (await run(repoRoot, ['rev-list', '--parents', '-n', '1', sha])).split(/\s+/).slice(1);
                if (parents.length !== 1) return { kind: 'unsupported' };
                let tree: string;
                try {
                    tree = (await run(repoRoot, ['merge-tree', '--write-tree', `--merge-base=${parents[0]}`, tip, sha], {
                        timeout: LONG_RUNNING_TIMEOUT,
                    })).split(/\s+/)[0];
                } catch (err) {
                    if (isMergeTreeConflict(err)) return { kind: 'conflict', sha };
                    throw err;
                }
                if (tree === await run(repoRoot, ['rev-parse', `${tip}^{tree}`])) continue;
                const [name, email, date] = (await run(repoRoot, ['log', '-1', '--format=%an%x00%ae%x00%aI', sha])).split('\0');
                const message = await run(repoRoot, ['log', '-1', '--format=%B', sha]);
                tip = await run(repoRoot, ['commit-tree', tree, '-p', tip, '-m', message], {
                    env: { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: date },
                });
            }
            return { kind: 'picked', tip };
        },
        createBranch: (repoRoot: string, branch: string, sha: string): Promise<string> => run(repoRoot, ['branch', branch, sha]),
        cherryPick: (repoRoot: string, sha: string): Promise<string> => run(repoRoot, ['cherry-pick', sha], { timeout: LONG_RUNNING_TIMEOUT }),
        skipCherryPick: (repoRoot: string): Promise<string> => run(repoRoot, ['cherry-pick', '--skip'], { timeout: LONG_RUNNING_TIMEOUT }),
        abortCherryPick: (repoRoot: string): Promise<string> => run(repoRoot, ['cherry-pick', '--abort']),
        status: (repoRoot: string): Promise<string> => run(repoRoot, ['status', '--porcelain']),
        rebase: (repoRoot: string, base: string): Promise<string> => run(repoRoot, ['rebase', `origin/${base}`], { timeout: LONG_RUNNING_TIMEOUT }),
        abortRebase: (repoRoot: string): Promise<string> => run(repoRoot, ['rebase', '--abort']),
        /**
         * `git push -u origin <branch>`. A push counts as done when git exits 0,
         * when it says "Everything up-to-date", or when the remote branch
         * already points at the local branch tip (git can exit non-zero or
         * time out after the ref landed). Otherwise it rejects with
         * `git push -u origin <branch> failed: <detail>`, where the detail keeps
         * the real error lines and drops progress and host hints.
         */
        async pushBranch(repoRoot: string, branch: string): Promise<string> {
            const args = ['push', '-u', 'origin', branch];
            const env = { ...(await gitNetworkEnv(repoRoot)), ...NO_PROMPT };
            try {
                return await run(repoRoot, args, { timeout: LONG_RUNNING_TIMEOUT, env });
            } catch (err) {
                const stderr = (err as { stderr?: unknown })?.stderr;
                const text = typeof stderr === 'string' && stderr.trim()
                    ? stderr
                    : (err instanceof Error ? err.message : String(err));
                const prefix = `git ${args.join(' ')} failed:`;
                const raw = (text.startsWith(prefix) ? text.slice(prefix.length) : text).trim();
                if (isPushUpToDate(raw)) return '';
                if (await branchLanded(repoRoot, branch, env)) return '';
                const detail = pushFailureDetail(raw)
                    || 'git exited non-zero or timed out with no error output, and the remote branch does not match the local branch';
                const error = new Error(`git ${args.join(' ')} failed: ${detail}`);
                if (typeof stderr === 'string') Object.assign(error, { stderr: detail });
                throw error;
            }
        },
        currentBranch: (repoRoot: string): Promise<string> => run(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']),
        headSha: (repoRoot: string): Promise<string> => run(repoRoot, ['rev-parse', 'HEAD']),
        async remoteBranchSha(repoRoot: string, branch: string): Promise<string> {
            const line = await run(repoRoot, ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], {
                timeout: PROBE_TIMEOUT, env: { ...(await gitNetworkEnv(repoRoot)), ...NO_PROMPT },
            });
            return line.split(/\s+/)[0] ?? '';
        },
    };
}

export const pullRequestGit = createPullRequestGit();

export type PullRequestGit = typeof pullRequestGit;

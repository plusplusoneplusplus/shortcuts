/**
 * The one server-side path that opens a pull request, for GitHub and Azure
 * DevOps. The LLM tool, the Work Item PR submission and the other PR flows all
 * call {@link createPullRequest}.
 *
 * - The provider comes only from the `origin` remote URL.
 * - PRs are created through the provider REST APIs (no `gh` / `az` CLI), with
 *   the connected account the accounts resolver picks for the remote.
 * - **commits mode** cherry-picks the given commits onto a fresh branch, in
 *   memory with `git merge-tree` on Git 2.40+, else in a temporary linked
 *   worktree, so the caller's worktree may be dirty and its
 *   branch/HEAD never changes. Any cherry-pick or rebase conflict aborts the
 *   whole run: the worktree is removed, the branch deleted, and the error names
 *   the conflicting commit.
 * - **current-branch mode** pushes the current branch when needed and opens a
 *   PR from it.
 *
 * If the branch already has an open PR, that PR is returned instead.
 *
 * Git uses typed Forge operations; the provider API comes from
 * {@link defaultPullRequestsApi}. Tests can replace either dependency.
 */

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { pullRequestGit, type PullRequestGit } from '@plusplusoneplusplus/coc-native';
import { GitHubRateLimitError, ProviderFactory, type AutoMergeRefusalReason, type IPullRequestsService } from '@plusplusoneplusplus/coc-native';
import {
    createPullRequestErrorInfo,
    detectPullRequestProviderResult,
    pullRequestBranchBaseName,
    pullRequestNotAuthorizedMessage,
} from '@plusplusoneplusplus/coc-native';
import { readProvidersConfig } from '../providers/providers-config';
import { AccountNotSignedInError, pullRequestsServiceOptions } from '../accounts/accounts-service';

const REMOTE = 'origin';

export type PullRequestProvider = 'github' | 'ado';
export type PullRequestMergeMethod = 'merge' | 'squash' | 'rebase';

export interface CreatePullRequestInput {
    /** The caller's checkout (the chat's workspace/working directory). */
    repoRoot: string;
    title: string;
    body?: string;
    /** Target branch. Defaults to the repo's default branch. */
    base?: string;
    draft?: boolean;
    /** Default false. */
    autoMerge?: boolean;
    /** Default `merge`. */
    mergeMethod?: PullRequestMergeMethod;
    /** A SHA, a list of SHAs, a comma-separated list, or an `A..B` range. Omit for current-branch mode. */
    commits?: string | string[];
    /**
     * commits mode only: the branch to create instead of `pr/<short-sha>-<slug>`.
     * A numeric suffix is still added when it already exists.
     */
    branch?: string;
}

export interface CreatePullRequestResult {
    url: string;
    id: number;
    provider: PullRequestProvider;
    branch: string;
    base: string;
    /** True when the branch already had an open PR and no new one was created. */
    existing: boolean;
    autoMerge: CreatePullRequestAutoMerge;
}

/**
 * What auto-merge ended up as. `enabled` is true only when the provider shows
 * it on when the PR is read back; otherwise `warning` says why and `reason`
 * names it (`clean`: GitHub refused because the PR can merge right now).
 */
export interface CreatePullRequestAutoMerge {
    requested: boolean;
    enabled: boolean;
    warning?: string;
    reason?: AutoMergeRefusalReason | 'unsupported' | 'unconfirmed' | 'error';
    /** The merge method the provider reports, when it differs from or confirms the request. */
    mergeMethod?: string;
}

/** Waits between auto-merge attempts after a transient refusal (about 12 s in all). */
export const AUTO_MERGE_RETRY_DELAYS_MS: readonly number[] = [2000, 4000, 6000];
/** Wait before reading the PR back once more when the first read shows auto-merge off. */
export const AUTO_MERGE_READBACK_DELAY_MS = 1500;

export type CreatePullRequestErrorCode =
    | 'invalid-input'
    | 'unknown-remote'
    | 'not-logged-in'
    | 'not-authorized'
    | 'detached-head'
    | 'on-base-branch'
    | 'no-commits'
    | 'conflict'
    | 'command-failed'
    | 'resource_exhausted';

export class CreatePullRequestError extends Error {
    constructor(
        readonly code: CreatePullRequestErrorCode,
        message: string,
        /** The commit whose cherry-pick conflicted (commits mode). */
        readonly commit?: string,
        /** For `not-authorized`: the provider and the step the host refused. */
        readonly refusal?: { provider: PullRequestProvider; step: 'push' | 'pull-request' },
    ) {
        super(message);
        this.name = 'CreatePullRequestError';
    }
}

export interface CreatePullRequestDeps {
    git?: PullRequestGit;
    /** The provider API for a remote URL. Defaults to {@link defaultPullRequestsApi}. */
    pullRequestsApi?: (remoteUrl: string) => Promise<IPullRequestsService>;
    /** Server data directory (accounts, providers.json). Defaults to `~/.coc`. */
    dataDir?: string;
    /** Parent directory for temporary worktrees. Defaults to `os.tmpdir()`. */
    tempDir?: string;
    /** Waits between auto-merge attempts. Defaults to {@link AUTO_MERGE_RETRY_DELAYS_MS}. */
    autoMergeRetryDelaysMs?: readonly number[];
    /** Wait before the second read-back. Defaults to {@link AUTO_MERGE_READBACK_DELAY_MS}. */
    autoMergeReadBackDelayMs?: number;
    /** Test hook for the waits above. */
    sleep?: (ms: number) => Promise<void>;
}

interface PullRequestTarget {
    api: IPullRequestsService;
    provider: PullRequestProvider;
    base: string;
    title: string;
    mergeMethod: PullRequestMergeMethod;
}

function defaultDataDir(): string {
    return path.join(os.homedir(), '.coc');
}

// ---------------------------------------------------------------------------
// Provider selection (the rules, like the failure classification below, are
// coc-native's)
// ---------------------------------------------------------------------------

/**
 * Pick the provider from a remote URL: Azure DevOps hosts map to `ado`, any
 * other network remote to `github`. Local paths and unparseable values throw.
 */
export function detectPullRequestProvider(remoteUrl: string): PullRequestProvider {
    const result = detectPullRequestProviderResult(remoteUrl);
    if (result.error) throw new CreatePullRequestError('unknown-remote', result.error.message);
    return result.value;
}

// ---------------------------------------------------------------------------
// Default provider API
// ---------------------------------------------------------------------------

/**
 * The provider REST client for `remoteUrl`, authenticated with the connected
 * account the accounts resolver picks for it (or the legacy providers.json
 * token / active `az` account when none is connected).
 */
export async function defaultPullRequestsApi(remoteUrl: string, dataDir: string): Promise<IPullRequestsService> {
    let options;
    try {
        options = await pullRequestsServiceOptions(dataDir, { remoteUrl });
    } catch (err) {
        if (err instanceof AccountNotSignedInError) throw new CreatePullRequestError('not-logged-in', err.message);
        throw err;
    }
    let service: Awaited<ReturnType<typeof ProviderFactory.createPullRequestsService>>;
    try {
        service = await ProviderFactory.createPullRequestsService(remoteUrl, await readProvidersConfig(dataDir), options);
    } catch (err) {
        throw new CreatePullRequestError('not-logged-in', `Could not sign in to the pull request provider: ${errorText(err)}`);
    }
    if (!service || 'error' in service) {
        throw new CreatePullRequestError(
            'not-logged-in',
            'No account is connected for this remote. Connect one in Settings > Accounts.',
        );
    }
    return service;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

function errorText(err: unknown): string {
    return createPullRequestErrorInfo(err).errorText;
}

class PullRequestRun {
    private readonly gitOps: PullRequestGit;

    constructor(private readonly input: CreatePullRequestInput, private readonly deps: CreatePullRequestDeps) {
        this.gitOps = deps.git ?? pullRequestGit;
    }

    private async git<T>(operation: () => Promise<T>): Promise<T> {
        try {
            return await operation();
        } catch (err) {
            throw new CreatePullRequestError('command-failed', errorText(err));
        }
    }

    private async gitOk(operation: () => Promise<unknown>): Promise<boolean> {
        try {
            await operation();
            return true;
        } catch { return false; }
    }

    private async resolveBase(repoRoot: string): Promise<string> {
        const explicit = this.input.base?.trim();
        if (explicit) return explicit;
        return this.gitOps.defaultBranch(repoRoot);
    }

    async execute(): Promise<CreatePullRequestResult> {
        const { repoRoot } = this.input;
        const title = this.input.title?.trim();
        if (!title) throw new CreatePullRequestError('invalid-input', 'A pull request title is required.');
        const mergeMethod = this.input.mergeMethod ?? 'merge';
        if (!['merge', 'squash', 'rebase'].includes(mergeMethod)) {
            throw new CreatePullRequestError('invalid-input', `Invalid mergeMethod ${JSON.stringify(mergeMethod)}; use merge, squash, or rebase.`);
        }

        let remoteUrl: string;
        try {
            remoteUrl = await this.gitOps.remoteUrl(repoRoot);
        } catch {
            throw new CreatePullRequestError('unknown-remote', `The repository at ${repoRoot} has no \`${REMOTE}\` remote.`);
        }
        const provider = detectPullRequestProvider(remoteUrl);
        const api = await (this.deps.pullRequestsApi ?? (url => defaultPullRequestsApi(url, this.deps.dataDir ?? defaultDataDir())))(remoteUrl);
        const base = await this.resolveBase(repoRoot);

        const target: PullRequestTarget = { api, provider, base, title, mergeMethod };
        if (!hasCommits(this.input.commits)) return this.currentBranchMode(target);
        const tempParent = await fs.mkdtemp(path.join(this.deps.tempDir ?? os.tmpdir(), 'coc-pr-'));
        try {
            return await this.commitsMode(target, tempParent);
        } finally {
            await fs.rm(tempParent, { recursive: true, force: true }).catch(() => {});
        }
    }

    private async resolveCommits(repoRoot: string): Promise<string[]> {
        const spec = this.input.commits!;
        const tokens = (Array.isArray(spec) ? spec : spec.split(','))
            .map(token => String(token).trim())
            .filter(Boolean);
        let commits: string[];
        if (tokens.length === 1 && tokens[0].includes('..')) {
            commits = await this.git(() => this.gitOps.commitsInRange(repoRoot, tokens[0]));
        } else {
            const shas: string[] = [];
            for (const token of tokens) {
                shas.push(await this.git(() => this.gitOps.resolveCommit(repoRoot, token)));
            }
            if (shas.length === 1) {
                commits = shas;
            } else {
                commits = await this.git(() => this.gitOps.orderCommits(repoRoot, shas));
            }
        }
        if (commits.length === 0) {
            throw new CreatePullRequestError('no-commits', `The commit selection ${JSON.stringify(spec)} resolved to no commits.`);
        }
        return commits;
    }

    private async branchExists(repoRoot: string, name: string): Promise<boolean> {
        return await this.gitOps.refExists(repoRoot, `refs/heads/${name}`)
            || await this.gitOps.refExists(repoRoot, `refs/remotes/${REMOTE}/${name}`);
    }

    private async commitsMode(target: PullRequestTarget, tempParent: string): Promise<CreatePullRequestResult> {
        const { repoRoot } = this.input;
        const { base } = target;
        const commits = await this.resolveCommits(repoRoot);
        await this.git(() => this.gitOps.fetchBranch(repoRoot, base));

        const baseName = this.input.branch?.trim() || pullRequestBranchBaseName(
            await this.git(() => this.gitOps.shortSha(repoRoot, commits[0])),
            await this.git(() => this.gitOps.commitSubject(repoRoot, commits[0])),
        );
        let branch = baseName;
        for (let i = 2; await this.branchExists(repoRoot, branch); i++) {
            branch = `${baseName}-${i}`;
        }

        // Git 2.40+ replays the commits in the object database: no checkout of the
        // whole repo (slow on large repos) and nothing to clean up on a conflict.
        const picked = await this.git(() => this.gitOps.pickCommitsInMemory(repoRoot, base, commits));
        if (picked.kind === 'conflict') {
            throw new CreatePullRequestError(
                'conflict',
                `Cherry-picking ${picked.sha} onto ${REMOTE}/${base} conflicted. The run was aborted and cleaned up; `
                + 'fix or rebase the source commits yourself, then try again.',
                picked.sha,
            );
        }
        if (picked.kind === 'picked') {
            await this.git(() => this.gitOps.createBranch(repoRoot, branch, picked.tip));
            let kept = false;
            try {
                await this.push(target, repoRoot, branch);
                kept = true;
                return await this.openPullRequest(target, branch);
            } finally {
                if (!kept) await this.gitOk(() => this.gitOps.deleteBranch(repoRoot, branch));
            }
        }

        const worktree = await this.git(() => this.gitOps.addWorktree(repoRoot, branch, path.join(tempParent, 'worktree'), base));
        let keepBranch = false;
        try {
            for (const sha of commits) {
                if (await this.gitOk(() => this.gitOps.cherryPick(worktree, sha))) continue;
                // An empty pick (change already on base) leaves CHERRY_PICK_HEAD and a clean tree.
                const pending = await this.gitOps.refExists(worktree, 'CHERRY_PICK_HEAD');
                const status = pending ? await this.git(() => this.gitOps.status(worktree)) : 'unknown';
                if (pending && !status) {
                    await this.git(() => this.gitOps.skipCherryPick(worktree));
                    continue;
                }
                await this.gitOk(() => this.gitOps.abortCherryPick(worktree));
                throw new CreatePullRequestError(
                    'conflict',
                    `Cherry-picking ${sha} onto ${REMOTE}/${base} conflicted. The run was aborted and cleaned up; `
                    + 'fix or rebase the source commits yourself, then try again.',
                    sha,
                );
            }

            await this.git(() => this.gitOps.fetchBranch(worktree, base));
            if (!await this.gitOk(() => this.gitOps.rebase(worktree, base))) {
                await this.gitOk(() => this.gitOps.abortRebase(worktree));
                throw new CreatePullRequestError(
                    'conflict',
                    `Rebasing onto ${REMOTE}/${base} conflicted. The run was aborted and cleaned up; `
                    + 'fix or rebase the source commits yourself, then try again.',
                );
            }

            await this.push(target, worktree, branch);
            keepBranch = true;
            return await this.openPullRequest(target, branch);
        } finally {
            await this.gitOk(() => this.gitOps.removeWorktree(repoRoot, worktree));
            if (!keepBranch) {
                await this.gitOk(() => this.gitOps.deleteBranch(repoRoot, branch));
            }
        }
    }

    private async currentBranchMode(target: PullRequestTarget): Promise<CreatePullRequestResult> {
        const { repoRoot } = this.input;
        const { base } = target;
        const branch = await this.git(() => this.gitOps.currentBranch(repoRoot));
        if (!branch || branch === 'HEAD') {
            throw new CreatePullRequestError('detached-head', 'HEAD is detached; check out a branch or pass `commits`.');
        }
        if (branch === base) {
            throw new CreatePullRequestError(
                'on-base-branch',
                `The current branch is the base branch ${JSON.stringify(base)}. Pass \`commits\` to open a PR from specific commits instead.`,
            );
        }

        const localSha = await this.git(() => this.gitOps.headSha(repoRoot));
        const remoteSha = await this.git(() => this.gitOps.remoteBranchSha(repoRoot, branch));
        if (remoteSha !== localSha) {
            await this.push(target, repoRoot, branch);
        }
        return this.openPullRequest(target, branch);
    }

    private async openPullRequest(target: PullRequestTarget, branch: string): Promise<CreatePullRequestResult> {
        const { api, provider, base, title } = target;
        const draft = this.input.draft === true;

        const open = await this.providerCall(target, 'find the open pull request', () => api.listPullRequests('', {
            status: 'open', scope: 'all', sourceBranch: branch, targetBranch: base, top: 1,
        }));
        let pr = open[0];
        const existing = !!pr;
        if (!pr) {
            pr = await this.providerCall(target, 'create the pull request', () => api.createPullRequest('', {
                title, description: this.input.body ?? '', sourceBranch: branch, targetBranch: base, isDraft: draft,
            }));
        }

        const id = Number(pr.number ?? pr.id);
        const autoMerge = await this.enableAutoMerge(target, id);
        return { url: pr.url, id, provider, branch, base, existing, autoMerge };
    }

    private async push(target: PullRequestTarget, root: string, branch: string): Promise<void> {
        try {
            await this.gitOps.pushBranch(root, branch);
        } catch (err) {
            if (target.provider === 'github' && /rate limit|too many requests|returned error:\s*429\b/i.test(errorText(err))) {
                throw new CreatePullRequestError('resource_exhausted', new GitHubRateLimitError().message);
            }
            const { errorText: text, isAuthRefusal: refused } = createPullRequestErrorInfo(err);
            if (refused) throw new CreatePullRequestError('not-authorized', pullRequestNotAuthorizedMessage(target.provider, text), undefined, { provider: target.provider, step: 'push' });
            throw new CreatePullRequestError('command-failed', text);
        }
    }

    private async providerCall<T>(target: PullRequestTarget, what: string, call: () => Promise<T>): Promise<T> {
        try {
            return await call();
        } catch (err) {
            if (err instanceof GitHubRateLimitError) {
                throw new CreatePullRequestError('resource_exhausted', err.message);
            }
            const info = createPullRequestErrorInfo(err);
            const text = `Could not ${what}: ${info.errorText}`;
            if (info.isAuthRefusal) throw new CreatePullRequestError('not-authorized', pullRequestNotAuthorizedMessage(target.provider, text), undefined, { provider: target.provider, step: 'pull-request' });
            throw new CreatePullRequestError('command-failed', text);
        }
    }

    private async enableAutoMerge(target: PullRequestTarget, id: number): Promise<CreatePullRequestAutoMerge> {
        if (this.input.autoMerge !== true) return { requested: false, enabled: false };
        const { api, mergeMethod } = target;
        if (!api.setAutoMerge) {
            return { requested: true, enabled: false, reason: 'unsupported', warning: 'This provider does not support auto-merge; it was not enabled.' };
        }
        // Right after a PR opens, GitHub may refuse while it has not yet seen
        // the PR's checks (it looks "clean") or not finished its merge state.
        const delays = this.deps.autoMergeRetryDelaysMs ?? AUTO_MERGE_RETRY_DELAYS_MS;
        for (let attempt = 0; ; attempt++) {
            try {
                await api.setAutoMerge('', id, true, { mergeMethod });
                break;
            } catch (err) {
                if (err instanceof GitHubRateLimitError) {
                    return { requested: true, enabled: false, reason: 'error', warning: err.message };
                }
                const info = createPullRequestErrorInfo(err, attempt + 1);
                if (!info.transientAutoMergeFailure || attempt >= delays.length) {
                    return { ...info.autoMergeFailure, reason: info.autoMergeFailure.reason as CreatePullRequestAutoMerge['reason'] };
                }
                await this.sleep(delays[attempt]);
            }
        }
        return this.readBackAutoMerge(target, id);
    }

    /** Report `enabled: true` only when the provider shows auto-merge on. */
    private async readBackAutoMerge(target: PullRequestTarget, id: number): Promise<CreatePullRequestAutoMerge> {
        let state: Awaited<ReturnType<IPullRequestsService['getPullRequest']>>['autoMerge'];
        for (let read = 0; read < 2; read++) {
            if (read > 0) await this.sleep(this.deps.autoMergeReadBackDelayMs ?? AUTO_MERGE_READBACK_DELAY_MS);
            try {
                state = (await target.api.getPullRequest('', id)).autoMerge;
            } catch (err) {
                return {
                    requested: true, enabled: false, reason: 'unconfirmed',
                    warning: `Auto-merge was requested and the provider accepted it, but reading the pull request back failed, so it is not confirmed on: ${errorText(err)}`,
                };
            }
            // Providers that do not report auto-merge state: trust the accepted call.
            if (!state || state.enabled) break;
        }
        if (state && !state.enabled) {
            return {
                requested: true, enabled: false, reason: 'not-enabled',
                warning: 'The provider accepted the auto-merge request, but the pull request still shows auto-merge off.',
            };
        }
        const reported = state?.mergeMethod;
        if (reported && reported !== target.mergeMethod) {
            return {
                requested: true, enabled: true, mergeMethod: reported,
                warning: `Auto-merge is on, but with merge method ${JSON.stringify(reported)} instead of ${JSON.stringify(target.mergeMethod)}.`,
            };
        }
        return { requested: true, enabled: true, ...(reported ? { mergeMethod: reported } : {}) };
    }

    private sleep(ms: number): Promise<void> {
        return this.deps.sleep ? this.deps.sleep(ms) : new Promise(resolve => setTimeout(resolve, ms));
    }
}

function hasCommits(commits: CreatePullRequestInput['commits']): boolean {
    if (Array.isArray(commits)) return commits.some(c => String(c).trim());
    return typeof commits === 'string' && commits.trim().length > 0;
}

/** Create (or find the existing) pull request. See the module comment. */
export function createPullRequest(input: CreatePullRequestInput, deps: CreatePullRequestDeps = {}): Promise<CreatePullRequestResult> {
    return new PullRequestRun(input, deps).execute();
}

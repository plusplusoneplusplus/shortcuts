/**
 * Reads a pull request's state by its provider-qualified identity using this
 * server's own GitHub/ADO credentials — the same credential sources the
 * existing PR services use — without needing a clone or a workspace.
 *
 * Unlike `ProviderFactory.createPullRequestsService`, the ADO organization
 * always comes from the PR URL (never the configured default org), so a PR
 * from any organization is read where it lives.
 *
 * Everything returned here (title, URL, merge commit) is untrusted provider
 * data: callers must treat it as display text, never as instructions.
 */

import type { IPullRequestsService, ProviderCheckStatus as CheckStatus } from '@plusplusoneplusplus/coc-git-providers';
import { createAdoPullRequestsAdapter, createGitHubPullRequestsAdapter, resolveAdoAccessTokenValue } from '@plusplusoneplusplus/coc-git-providers';
import { readProvidersConfig } from '../providers/providers-config';
import type { PrIdentity, WatchedPrStatus } from './trigger-types';
import { AccountNotSignedInError, getAccountsService, type AccountsService } from '../accounts/accounts-service';
import { parsePullRequestUrl } from '@plusplusoneplusplus/coc-shared/coc';
export { parsePullRequestUrl };

export interface PrStatusSnapshot {
    status: WatchedPrStatus;
    title: string;
    url: string;
    mergeCommit?: string;
    mergedAt?: string;
    /** Diff size, when the provider reports it (GitHub). */
    additions?: number;
    deletions?: number;
    changedFiles?: number;
}

/** Fetch the current state of a watched PR. Throws on read/login failures. */
export type PrStatusFetcher = (pr: PrIdentity) => Promise<PrStatusSnapshot>;

function enc(segment: string): string {
    return encodeURIComponent(segment);
}

/** Thrown when credentials for the PR's provider are not configured. */
export class PrCredentialsError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'PrCredentialsError';
    }
}

/** Build the production fetcher bound to the server's data directory. */
export function createPrStatusFetcher(options: { dataDir: string }): PrStatusFetcher {
    return async (pr) => {
        const service = await createService(options.dataDir, pr);
        const result = await service.getPullRequest(pr.repoPath, pr.number);
        return toSnapshot(pr, result);
    };
}

/** Whether a pull request from `branch` of the repo at `repoUrl` was merged. Throws on read/login failures. */
export type BranchMergedFetcher = (repoUrl: string, branch: string) => Promise<boolean>;

export function createBranchMergedFetcher(options: { dataDir: string }): BranchMergedFetcher {
    return async (repoUrl, branch) => {
        const base = repoUrl.replace(/\.git$/, '').replace(/\/+$/, '');
        // A made-up PR number gives the repo's identity; only the repo part is used.
        const pr = parsePullRequestUrl(base.includes('dev.azure.com') || base.includes('visualstudio.com') ? `${base}/pullrequest/1` : `${base}/pull/1`);
        if (!pr) {return false;}
        const service = await createService(options.dataDir, pr);
        const repo = pr.provider === 'github' ? pr.repoPath : pr.repoPath.split('/').pop() ?? pr.repoPath;
        const found = await service.listPullRequests(repo, { status: 'merged', sourceBranch: branch, top: 10 });
        return found.some(item => item.status === 'merged');
    };
}

async function createService(dataDir: string, pr: PrIdentity): Promise<IPullRequestsService> {
    const [org, project, repo] = pr.repoPath.split('/');
    const remoteUrl = pr.provider === 'github'
        ? `https://${pr.host}/${org}/${project}`
        : `https://dev.azure.com/${org}/${project}/_git/${repo}`;
    let credentials: Awaited<ReturnType<AccountsService['credentialsFor']>>;
    try {
        credentials = await getAccountsService(dataDir).credentialsFor({ remoteUrl });
    } catch (error) {
        if (error instanceof AccountNotSignedInError) throw new PrCredentialsError(error.message);
        throw error;
    }
    if (pr.provider === 'github') {
        const token = credentials.githubToken ?? (await readProvidersConfig(dataDir)).providers.github?.token;
        if (!token) throw new PrCredentialsError('GitHub is not signed in on this server');
        return createGitHubPullRequestsAdapter({ token, owner: org, repo: project });
    }
    const orgUrl = pr.host === 'dev.azure.com' ? `https://dev.azure.com/${enc(org)}` : `https://${pr.host}`;
    const token = await resolveAdoAccessTokenValue({ dataDir, account: credentials.adoAccount });
    return createAdoPullRequestsAdapter({ orgUrl, token, project, repo });
}

function toSnapshot(pr: PrIdentity, result: Awaited<ReturnType<IPullRequestsService['getPullRequest']>>): PrStatusSnapshot {
    const raw = (result.raw ?? {}) as {
        merge_commit_sha?: unknown; lastMergeCommit?: { commitId?: unknown };
        additions?: unknown; deletions?: unknown; changed_files?: unknown;
    };
    const mergeCommit = result.status === 'merged'
        ? stringOrUndefined(pr.provider === 'github' ? raw.merge_commit_sha : raw.lastMergeCommit?.commitId)
        : undefined;
    return {
        status: result.status,
        title: typeof result.title === 'string' ? result.title.slice(0, 300) : '',
        url: pr.url,
        ...(mergeCommit ? { mergeCommit } : {}),
        ...diffStatsOf(raw),
        ...(result.mergedAt instanceof Date && !Number.isNaN(result.mergedAt.getTime())
            ? { mergedAt: result.mergedAt.toISOString() } : {}),
    };
}

/** GitHub's additions/deletions/changed_files on a single-PR read. */
function diffStatsOf(raw: { additions?: unknown; deletions?: unknown; changed_files?: unknown }): Pick<PrStatusSnapshot, 'additions' | 'deletions' | 'changedFiles'> {
    const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined);
    const additions = count(raw.additions);
    const deletions = count(raw.deletions);
    if (additions === undefined || deletions === undefined) {return {};}
    const changedFiles = count(raw.changed_files);
    return { additions, deletions, ...(changedFiles !== undefined ? { changedFiles } : {}) };
}

function stringOrUndefined(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** Read the statuses of a PR's CI checks. Throws on read/login failures. */
export type PrChecksFetcher = (pr: PrIdentity) => Promise<CheckStatus[]>;

/** Build the production checks reader bound to the server's data directory. */
export function createPrChecksFetcher(options: { dataDir: string }): PrChecksFetcher {
    return async (pr) => {
        const service = await createService(options.dataDir, pr);
        const repo = pr.repoPath.split('/').pop() ?? pr.repoPath;
        return ((await service.getChecks?.(repo, pr.number)) ?? []).map(check => check.status);
    };
}

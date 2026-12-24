/**
 * Reads a pull request's state by its provider-qualified identity using this
 * server's own GitHub/ADO credentials — the same credential sources the
 * existing PR services use — without needing a clone or a workspace.
 *
 * Unlike `ProviderFactory.createPullRequestsService`, the ADO organization
 * always comes from the PR URL (never the configured default org), so a PR
 * from any organization is read where it lives.
 *
 * Which service reads the PR and the snapshot its read becomes are decided
 * by coc-native (`prServicePlan`, `prStatusSnapshot`); this file resolves
 * the credentials and makes the calls.
 *
 * Everything returned here (title, URL, merge commit) is untrusted provider
 * data: callers must treat it as display text, never as instructions.
 */

import type { IPullRequestsService, ProviderCheckStatus as CheckStatus } from '@plusplusoneplusplus/coc-native';
import {
    branchMergedTarget,
    createAdoPullRequestsAdapter,
    createGitHubPullRequestsAdapter,
    parsePullRequestUrl,
    prRepoName,
    prServicePlan,
    prStatusSnapshot,
    resolveAdoAccessTokenValue,
    type PrStatusSnapshot,
} from '@plusplusoneplusplus/coc-native';
import { testGitHubApi } from '../git/query-pull-requests-service';
import { readProvidersConfig } from '../providers/providers-config';
import type { PrIdentity } from './trigger-types';
import { AccountNotSignedInError, getAccountsService, type AccountsService } from '../accounts/accounts-service';
export { parsePullRequestUrl };
export type { PrStatusSnapshot };

/** Fetch the current state of a watched PR. Throws on read/login failures. */
export type PrStatusFetcher = (pr: PrIdentity) => Promise<PrStatusSnapshot>;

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
        return prStatusSnapshot(pr, result);
    };
}

/** Whether a pull request from `branch` of the repo at `repoUrl` was merged. Throws on read/login failures. */
export type BranchMergedFetcher = (repoUrl: string, branch: string) => Promise<boolean>;

export function createBranchMergedFetcher(options: { dataDir: string }): BranchMergedFetcher {
    return async (repoUrl, branch) => {
        const target = branchMergedTarget(repoUrl);
        if (!target) {return false;}
        const service = await createService(options.dataDir, target.pr as PrIdentity);
        const found = await service.listPullRequests(target.repo, { status: 'merged', sourceBranch: branch, top: 10 });
        return found.some(item => item.status === 'merged');
    };
}

async function createService(dataDir: string, pr: PrIdentity): Promise<IPullRequestsService> {
    const plan = prServicePlan(pr);
    let credentials: Awaited<ReturnType<AccountsService['credentialsFor']>>;
    try {
        credentials = await getAccountsService(dataDir).credentialsFor({ remoteUrl: plan.remoteUrl });
    } catch (error) {
        if (error instanceof AccountNotSignedInError) throw new PrCredentialsError(error.message);
        throw error;
    }
    if (plan.provider === 'github') {
        const token = credentials.githubToken ?? (await readProvidersConfig(dataDir)).providers.github?.token;
        if (!token) throw new PrCredentialsError('GitHub is not signed in on this server');
        return createGitHubPullRequestsAdapter({ token, owner: plan.owner!, repo: plan.repo!, baseUrl: testGitHubApi() });
    }
    const token = await resolveAdoAccessTokenValue({ dataDir, account: credentials.adoAccount });
    return createAdoPullRequestsAdapter({ orgUrl: plan.orgUrl, token, project: plan.project!, repo: plan.repo! });
}

/** Read the statuses of a PR's CI checks. Throws on read/login failures. */
export type PrChecksFetcher = (pr: PrIdentity) => Promise<CheckStatus[]>;

/** Build the production checks reader bound to the server's data directory. */
export function createPrChecksFetcher(options: { dataDir: string }): PrChecksFetcher {
    return async (pr) => {
        const service = await createService(options.dataDir, pr);
        return ((await service.getChecks?.(prRepoName(pr.repoPath), pr.number)) ?? []).map(check => check.status);
    };
}

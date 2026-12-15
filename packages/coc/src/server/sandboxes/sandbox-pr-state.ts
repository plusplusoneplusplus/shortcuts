/**
 * Reads a sandbox pull request's state by URL with this server's own GitHub /
 * Azure DevOps sign-ins, for `SandboxService.refreshPullRequestStates`.
 */

import type { SandboxPullRequestState } from '@plusplusoneplusplus/coc-shared/coc';
import { createBranchMergedFetcher, createPrStatusFetcher, parsePullRequestUrl, type BranchMergedFetcher, type PrStatusFetcher } from '../triggers/pr-status-fetcher';

/** How often open sandbox PRs are re-read. */
export const SANDBOX_PR_STATE_POLL_MS = 60_000;

export function createSandboxPullRequestStateReader(
    options: { dataDir: string; fetchStatus?: PrStatusFetcher },
): (url: string) => Promise<SandboxPullRequestState> {
    const fetchStatus = options.fetchStatus ?? createPrStatusFetcher({ dataDir: options.dataDir });
    return async url => {
        const identity = parsePullRequestUrl(url);
        if (!identity) {throw new Error(`Not a supported pull request URL: ${url}`);}
        return (await fetchStatus(identity)).status;
    };
}

/** Reads whether a branch's pull request was merged, for the sandbox auto-close check. */
export function createSandboxBranchMergedReader(options: { dataDir: string; fetchMerged?: BranchMergedFetcher }): BranchMergedFetcher {
    return options.fetchMerged ?? createBranchMergedFetcher({ dataDir: options.dataDir });
}

/**
 * Production CI-Checks Fetcher
 *
 * Reads a watched pull request and its checks, to see whether a waiting fix
 * request still applies. It is a thin adapter over the headless
 * server-side checks path (`fetchOriginPullRequestChecksHeadless` in
 * `repos/pr-routes.ts`), using the SPA's origin-scoped provider service rather
 * than cached UI check snapshots. Authoritative polling pins checks to the head
 * and reads the merge preview and fresh base alongside them, so polling
 * needs no HTTP request context and works for remote clones (origin/workspace
 * scope is resolved through the shared storage-origin path).
 *
 * The adapter maps the provider check shape (`ProviderPullRequestCheck`) onto
 * the minimal `CiCheckSnapshot`: field projection only.
 */

import type { ProviderCheckStatus } from '@plusplusoneplusplus/coc-native';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { fetchOriginPullRequestChecksHeadless, headlessPullRequestScope, type HeadlessPullRequestRepoOptions } from '../repos/pr-routes';
import { isSandboxWorkspaceId, readSandboxRecordByWorkspace } from '../sandboxes/sandbox-service';
import { sandboxRepoInfoForOrigin } from '../sandboxes/sandbox-pr-repo';

/** What is kept of one check. */
export interface CiCheckSnapshot {
    id: string;
    name: string;
    status: ProviderCheckStatus;
    detailsUrl?: string;
}

/** One read of a pull request and its checks. */
export interface CiPrChecksSnapshot {
    prStatus: 'open' | 'closed' | 'merged' | 'draft';
    prNumber: string | number;
    prUrl?: string;
    headRef?: string;
    headSha?: string;
    baseSha?: string;
    baseRef?: string;
    prKey?: string;
    checksHeadSha?: string;
    mergeability?: { state: 'mergeable' | 'conflicting' | 'unknown' | 'blocked'; blockedReason?: string };
    checks: CiCheckSnapshot[];
}

/** Reads the current snapshot of a pull request and its checks. */
export type CiChecksFetcher = (args: { workspaceId: string; originId: string; prId: string }) => Promise<CiPrChecksSnapshot>;

export interface CreateCiChecksFetcherOptions {
    /** Root data directory (e.g. `~/.coc/`). */
    dataDir: string;
    /** Process store, used for remote-clone-aware origin scope resolution. */
    store?: ProcessStore;
}

/** Where the pull requests of a watch's origin are read from. */
function repoOptions({ dataDir, store }: CreateCiChecksFetcherOptions, { workspaceId, originId }: { workspaceId: string; originId: string }): HeadlessPullRequestRepoOptions {
    // A sandbox workspace is the sandbox root, not a repo: read the PR
    // through the sandbox's own repo for this origin.
    if (!isSandboxWorkspaceId(workspaceId)) {return { dataDir, store, workspaceId, originId };}
    const repo = store ? sandboxRepoInfoForOrigin(readSandboxRecordByWorkspace(store, workspaceId), originId) : undefined;
    if (!repo) {throw new Error(`Sandbox workspace ${workspaceId} has no repo for origin ${originId}`);}
    return { dataDir, store, workspaceId, originId, repo };
}

/** The repo of a watch, for coc-server to read its pull request itself. */
export function createCiRepoScope(options: CreateCiChecksFetcherOptions) {
    return async (watch: { workspaceId: string; originId: string }) => headlessPullRequestScope(repoOptions(options, watch));
}

/**
 * Create a {@link CiChecksFetcher} bound to a data directory + process store.
 * The returned fetcher resolves the PR checks snapshot for a given
 * workspace/origin/PR by reusing the existing server-side checks path.
 */
export function createCiChecksFetcher(options: CreateCiChecksFetcherOptions): CiChecksFetcher {
    return async ({ workspaceId, originId, prId }): Promise<CiPrChecksSnapshot> => {
        const snapshot = await fetchOriginPullRequestChecksHeadless({ ...repoOptions(options, { workspaceId, originId }), prId });

        const checks: CiCheckSnapshot[] = snapshot.checks.map((check) => ({
            id: check.id,
            name: check.name,
            status: check.status,
            ...(check.detailsUrl ? { detailsUrl: check.detailsUrl } : {}),
        }));

        return {
            prStatus: snapshot.prStatus,
            prNumber: snapshot.prNumber,
            ...(snapshot.prUrl ? { prUrl: snapshot.prUrl } : {}),
            ...(snapshot.headRef !== undefined ? { headRef: snapshot.headRef } : {}),
            ...(snapshot.headSha !== undefined ? { headSha: snapshot.headSha } : {}),
            ...(snapshot.baseSha !== undefined ? { baseSha: snapshot.baseSha } : {}),
            ...(snapshot.baseRef !== undefined ? { baseRef: snapshot.baseRef } : {}),
            ...(snapshot.prKey !== undefined ? { prKey: snapshot.prKey } : {}),
            ...(snapshot.mergeability !== undefined ? { mergeability: snapshot.mergeability } : {}),
            ...(snapshot.checksHeadSha !== undefined ? { checksHeadSha: snapshot.checksHeadSha } : {}),
            checks,
        };
    };
}

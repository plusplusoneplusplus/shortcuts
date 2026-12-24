/**
 * Production CI-Checks Fetcher
 *
 * Builds the `CiChecksFetcher` injected into {@link CiFailureEvaluator} for the
 * ci-failure condition monitor. It is a thin adapter over the headless
 * server-side checks path (`fetchOriginPullRequestChecksHeadless` in
 * `repos/pr-routes.ts`), using the SPA's origin-scoped provider service rather
 * than cached UI check snapshots. Authoritative polling pins checks to the head
 * and reads the merge preview and fresh base alongside them, so polling
 * needs no HTTP request context and works for remote clones (origin/workspace
 * scope is resolved through the shared storage-origin path).
 *
 * The adapter maps the provider check shape (`ProviderPullRequestCheck`) onto
 * the evaluator's minimal `CiCheckSnapshot`. The status vocabularies are
 * identical (forge `CheckStatus` ⇔ `CiCheckStatus`), so no value remapping is
 * needed — only field projection.
 */

import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { fetchOriginPullRequestChecksHeadless, headlessPullRequestScope, type HeadlessPullRequestRepoOptions } from '../repos/pr-routes';
import type { CiCheckSnapshot, CiPrChecksSnapshot } from '@plusplusoneplusplus/coc-native';
import type { CiChecksFetcher } from './ci-failure-evaluator';
import { isSandboxWorkspaceId, readSandboxRecordByWorkspace } from '../sandboxes/sandbox-service';
import { sandboxRepoInfoForOrigin } from '../sandboxes/sandbox-pr-repo';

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

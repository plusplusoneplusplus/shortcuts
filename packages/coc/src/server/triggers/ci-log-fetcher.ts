/**
 * Production CI Failure-Log Fetcher
 *
 * Builds the optional {@link CiLogFetcher} injected into {@link CiFailureEvaluator}.
 * For each failing check's GitHub Actions run (from the check's `detailsUrl`)
 * it resolves the token of the account connected for the repository; listing
 * the run's failed jobs, downloading their logs (annotations when there is no
 * log), classifying them and cutting the shared-budget excerpt run natively
 * (coc-native's `fetchCiFailureLogs`, GitHub REST without the `gh` CLI).
 *
 * Fault tolerance is a contract, not an option: any failure (no token, no
 * resolvable run, HTTP error, timeout) resolves to `undefined` so the evaluator
 * falls back to an excerpt-less prompt and the fix still fires.
 */

import {
    collectFailingRuns,
    fetchCiFailureLogs,
    rerunCiFailedJobs,
    type AccountsFetch,
    type CiFailureLogs,
    type CiRunWithToken,
} from '@plusplusoneplusplus/coc-native';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import type { CiLogFetcher, CiInfraRerunner } from './ci-failure-evaluator';
import { githubTokenFor } from '../accounts/accounts-service';

export interface CreateCiLogFetcherOptions {
    /** Server data directory: picks the connected GitHub account. */
    dataDir: string;
    /** Max lines kept across all jobs. Defaults to coc-native's `DEFAULT_MAX_LOG_LINES`. */
    maxLines?: number;
    /** Max lines kept for one job. Defaults to coc-native's `DEFAULT_MAX_JOB_LOG_LINES`. */
    maxJobLines?: number;
    /** Answers the GitHub requests instead of the native transport (tests). */
    fetch?: AccountsFetch;
    /** Token resolver override. Defaults to {@link githubTokenFor}. */
    getToken?: (remoteUrl: string, workspaceId: string) => Promise<string | undefined>;
}

function tokenResolver(options: Pick<CreateCiLogFetcherOptions, 'dataDir' | 'getToken'>) {
    return options.getToken
        ?? ((remoteUrl: string, workspaceId: string) => githubTokenFor(options.dataDir, { remoteUrl, repoId: workspaceId }));
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Create a {@link CiInfraRerunner}: re-runs the failed jobs of a completed
 * GitHub Actions run (`POST .../actions/runs/<id>/rerun-failed-jobs`) with the
 * account connected for the repository. Resolves `false` on any failure.
 */
export function createCiInfraRerunner(options: Omit<CreateCiLogFetcherOptions, 'maxLines' | 'maxJobLines'>): CiInfraRerunner {
    const getToken = tokenResolver(options);
    return async ({ workspaceId, run }) => {
        try {
            const token = await getToken(`https://${run.host}/${run.owner}/${run.repo}`, workspaceId);
            if (!token) return false;
            const error = await rerunCiFailedJobs(run, token, { fetch: options.fetch });
            if (error !== undefined) throw new Error(error);
            getLogger().info(LogCategory.AI, `[CiInfraRerunner] re-ran failed jobs of run ${run.runId} (${run.owner}/${run.repo})`);
            return true;
        } catch (err) {
            getLogger().warn(LogCategory.AI, `[CiInfraRerunner] run ${run.runId} rerun failed: ${message(err)}`);
            return false;
        }
    };
}

/**
 * Create a {@link CiLogFetcher}. The returned fetcher downloads the failed-job
 * logs of each failing workflow run and returns the classified failed jobs plus
 * one bounded excerpt section per failed job (`excerpt` is absent when no log
 * could be read; the result is `undefined` when no failed job was found).
 */
export function createCiLogFetcher(options: CreateCiLogFetcherOptions): (...args: Parameters<CiLogFetcher>) => Promise<CiFailureLogs | undefined> {
    const getToken = tokenResolver(options);
    return async ({ workspaceId, failingChecks }) => {
        const runs: CiRunWithToken[] = [];
        for (const run of collectFailingRuns(failingChecks)) {
            try {
                const token = await getToken(`https://${run.host}/${run.owner}/${run.repo}`, workspaceId);
                if (token) runs.push({ run, token });
            } catch (err) {
                // Best-effort per run: one failing run must not drop the others or block the fix.
                getLogger().debug(LogCategory.AI, `[CiLogFetcher] run ${run.runId} logs failed: ${message(err)}`);
            }
        }
        if (runs.length === 0) return undefined;
        const { logs, debug } = await fetchCiFailureLogs(runs, {
            ...(options.maxLines !== undefined ? { maxLines: options.maxLines } : {}),
            ...(options.maxJobLines !== undefined ? { maxJobLines: options.maxJobLines } : {}),
            ...(options.fetch ? { fetch: options.fetch } : {}),
        });
        for (const line of debug) getLogger().debug(LogCategory.AI, line);
        return logs;
    };
}

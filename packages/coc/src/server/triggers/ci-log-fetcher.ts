/**
 * Production CI Failure-Log Fetcher
 *
 * Builds the optional {@link CiLogFetcher} injected into {@link CiFailureEvaluator}.
 * For each failing check it reads the GitHub Actions run from the check's
 * `detailsUrl`, lists that run's failed jobs and downloads their logs through
 * the GitHub REST API (with the account connected for the repository; no `gh`
 * CLI). Classifying the jobs and cutting every log to a bounded excerpt
 * within one shared line budget run natively (coc-native's
 * `classifyCiFailedJob` and `buildCiFailureExcerpt`); this file does the
 * provider calls.
 *
 * Everything impure is isolated behind two injectables: a token resolver
 * (defaults to the connected accounts) and `fetch`.
 *
 * Fault tolerance is a contract, not an option: any failure (no token, no
 * resolvable run, HTTP error, timeout) resolves to `undefined` so the evaluator
 * falls back to an excerpt-less prompt and the fix still fires.
 */

import {
    buildCiFailureExcerpt,
    classifyCiFailedJob,
    collectFailingRuns,
    DEFAULT_MAX_JOB_LOG_LINES,
    DEFAULT_MAX_LOG_LINES,
    githubApiBase,
    type AccountsFetch,
    type AccountsFetchResponse,
    type CiFailedJob,
    type CiFailureLogs,
    type CiJobStep,
    type CiRunRef,
    type GithubActionsRun,
} from '@plusplusoneplusplus/coc-native';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import type { CiLogFetcher, CiInfraRerunner } from './ci-failure-evaluator';
import { githubTokenFor } from '../accounts/accounts-service';

/** Per-request guard (a single job log can be large). */
const LOG_REQUEST_TIMEOUT_MS = 30_000;

/** Job conclusions whose logs explain a failure. */
const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure']);

export interface CreateCiLogFetcherOptions {
    /** Server data directory: picks the connected GitHub account. */
    dataDir: string;
    /** Max lines kept across all jobs. Defaults to coc-native's `DEFAULT_MAX_LOG_LINES`. */
    maxLines?: number;
    /** Max lines kept for one job. Defaults to coc-native's `DEFAULT_MAX_JOB_LOG_LINES`. */
    maxJobLines?: number;
    /** `fetch` override (tests). */
    fetch?: AccountsFetch;
    /** Token resolver override. Defaults to {@link githubTokenFor}. */
    getToken?: (remoteUrl: string, workspaceId: string) => Promise<string | undefined>;
}

async function githubRequest(fetchImpl: AccountsFetch, url: string, token: string, method: 'GET' | 'POST' = 'GET'): Promise<AccountsFetchResponse> {
    const response = await fetchImpl(url, {
        ...(method === 'POST' ? { method } : {}),
        headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28' },
        signal: AbortSignal.timeout(LOG_REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`${method} ${url} returned ${response.status}`);
    return response;
}

function repoApiBase(run: { host: string; owner: string; repo: string }): string {
    return `${githubApiBase(run.host)}/repos/${encodeURIComponent(run.owner)}/${encodeURIComponent(run.repo)}`;
}

/** A failed job of a run, its full log (empty when the log could not be read) and its classification. */
interface FailedJobLog { label: string; log: string; job: CiFailedJob }

interface GithubJob {
    id: number;
    name?: string;
    status?: string;
    conclusion?: string | null;
    run_attempt?: number;
    steps?: CiJobStep[];
}

/** Check-run annotation messages of a job (best-effort; the runner-lost reason is often only here). */
async function jobAnnotations(fetchImpl: AccountsFetch, repoApi: string, jobId: number, token: string): Promise<string[]> {
    try {
        const response = await githubRequest(fetchImpl, `${repoApi}/check-runs/${jobId}/annotations?per_page=50`, token);
        const body = await response.json() as Array<{ message?: string }>;
        return Array.isArray(body) ? body.map(a => a.message ?? '').filter(Boolean) : [];
    } catch {
        return [];
    }
}

/** Failed jobs of one run with their logs and infrastructure classification. */
async function failedJobLogs(fetchImpl: AccountsFetch, run: GithubActionsRun, token: string): Promise<FailedJobLog[]> {
    const repoApi = repoApiBase(run);
    const jobsResponse = await githubRequest(fetchImpl, `${repoApi}/actions/runs/${run.runId}/jobs?filter=latest&per_page=100`, token);
    const { jobs = [] } = await jobsResponse.json() as { jobs?: GithubJob[] };
    // `filter=latest` lists the newest attempt's jobs: the run can be re-run once all of them completed.
    const ref: CiRunRef = {
        ...run,
        ...(jobs[0]?.run_attempt !== undefined ? { attempt: jobs[0].run_attempt } : {}),
        completed: jobs.every(j => j.status === undefined || j.status === 'completed'),
    };
    const result: FailedJobLog[] = [];
    for (const job of jobs.filter(j => FAILED_CONCLUSIONS.has(j.conclusion ?? ''))) {
        const name = job.name ?? `job ${job.id}`;
        let log = '';
        try {
            log = (await (await githubRequest(fetchImpl, `${repoApi}/actions/jobs/${job.id}/logs`, token)).text()).trim();
        } catch (err) {
            getLogger().debug(LogCategory.AI, `[CiLogFetcher] job ${job.id} log failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        // A lost runner often leaves no log; its reason is in the check-run annotations.
        const annotations = log ? undefined : await jobAnnotations(fetchImpl, repoApi, job.id, token);
        const { label, infraReason } = classifyCiFailedJob({ name, runId: run.runId, steps: job.steps, log, annotations });
        result.push({ label, log, job: { name, jobId: String(job.id), run: ref, ...(infraReason ? { infraReason } : {}) } });
    }
    return result;
}

/**
 * Create a {@link CiInfraRerunner}: re-runs the failed jobs of a completed
 * GitHub Actions run (`POST .../actions/runs/<id>/rerun-failed-jobs`) with the
 * account connected for the repository. Resolves `false` on any failure.
 */
export function createCiInfraRerunner(options: Omit<CreateCiLogFetcherOptions, 'maxLines' | 'maxJobLines'>): CiInfraRerunner {
    const fetchImpl = options.fetch ?? (fetch as unknown as AccountsFetch);
    const getToken = options.getToken
        ?? ((remoteUrl: string, workspaceId: string) => githubTokenFor(options.dataDir, { remoteUrl, repoId: workspaceId }));
    return async ({ workspaceId, run }) => {
        try {
            const token = await getToken(`https://${run.host}/${run.owner}/${run.repo}`, workspaceId);
            if (!token) return false;
            await githubRequest(fetchImpl, `${repoApiBase(run)}/actions/runs/${run.runId}/rerun-failed-jobs`, token, 'POST');
            getLogger().info(LogCategory.AI, `[CiInfraRerunner] re-ran failed jobs of run ${run.runId} (${run.owner}/${run.repo})`);
            return true;
        } catch (err) {
            getLogger().warn(LogCategory.AI, `[CiInfraRerunner] run ${run.runId} rerun failed: ${err instanceof Error ? err.message : String(err)}`);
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
    const maxLines = options.maxLines ?? DEFAULT_MAX_LOG_LINES;
    const maxJobLines = options.maxJobLines ?? DEFAULT_MAX_JOB_LOG_LINES;
    const fetchImpl = options.fetch ?? (fetch as unknown as AccountsFetch);
    const getToken = options.getToken
        ?? ((remoteUrl: string, workspaceId: string) => githubTokenFor(options.dataDir, { remoteUrl, repoId: workspaceId }));

    return async ({ workspaceId, failingChecks }) => {
        const jobs: FailedJobLog[] = [];
        for (const run of collectFailingRuns(failingChecks)) {
            try {
                const token = await getToken(`https://${run.host}/${run.owner}/${run.repo}`, workspaceId);
                if (!token) continue;
                jobs.push(...await failedJobLogs(fetchImpl, run, token));
            } catch (err) {
                // Best-effort per run: one failing run must not drop the others or block the fix.
                getLogger().debug(
                    LogCategory.AI,
                    `[CiLogFetcher] run ${run.runId} logs failed: ${err instanceof Error ? err.message : String(err)}`,
                );
            }
        }

        if (jobs.length === 0) return undefined;
        const failedJobs = jobs.map(job => job.job);
        const excerpt = buildCiFailureExcerpt(jobs, maxLines, maxJobLines);
        return excerpt === undefined ? { jobs: failedJobs } : { excerpt, jobs: failedJobs };
    };
}

/**
 * Production CI Failure-Log Fetcher (AC-02)
 *
 * Builds the optional {@link CiLogFetcher} injected into {@link CiFailureEvaluator}.
 * For each failing check it reads the GitHub Actions run from the check's
 * `detailsUrl`, lists that run's failed jobs and downloads their logs through
 * the GitHub REST API (with the account connected for the repository; no `gh`
 * CLI). Every failed job gets its own bounded excerpt (the lines leading up to
 * the job's last `##[error]`), and the jobs share a total line budget, so one
 * long log can never push the other failures out of the fix prompt.
 *
 * Everything impure is isolated behind two injectables: a token resolver
 * (defaults to the connected accounts) and `fetch`. The URL parsing and
 * truncation are pure helpers, so the whole fetcher is unit-testable offline.
 *
 * Fault tolerance is a contract, not an option: any failure (no token, no
 * resolvable run, HTTP error, timeout) resolves to `undefined` so the evaluator
 * falls back to an excerpt-less prompt and the fix still fires.
 */

import { githubApiBase, type AccountsFetch, type AccountsFetchResponse } from '@plusplusoneplusplus/coc-native';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import type { CiLogFetcher, CiCheckSnapshot, CiFailedJob, CiFailureLogs, CiInfraRerunner, CiRunRef } from './ci-failure-evaluator';
import { githubTokenFor } from '../accounts/accounts-service';
import { classifyCiInfraFailure, type CiJobStep } from './ci-infra-classifier';

/** Total lines kept across all failed jobs, so the injected prompt stays small. */
export const DEFAULT_MAX_LOG_LINES = 300;

/** Most lines kept for one failed job. */
export const DEFAULT_MAX_JOB_LOG_LINES = 80;

/** Fewest lines a job gets when many jobs share the total budget. */
const MIN_JOB_LOG_LINES = 15;

/** Per-request guard (a single job log can be large). */
const LOG_REQUEST_TIMEOUT_MS = 30_000;

/** Job conclusions whose logs explain a failure. */
const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure']);

export interface CreateCiLogFetcherOptions {
    /** Server data directory: picks the connected GitHub account. */
    dataDir: string;
    /** Max lines kept across all jobs. Defaults to {@link DEFAULT_MAX_LOG_LINES}. */
    maxLines?: number;
    /** Max lines kept for one job. Defaults to {@link DEFAULT_MAX_JOB_LOG_LINES}. */
    maxJobLines?: number;
    /** `fetch` override (tests). */
    fetch?: AccountsFetch;
    /** Token resolver override. Defaults to {@link githubTokenFor}. */
    getToken?: (remoteUrl: string, workspaceId: string) => Promise<string | undefined>;
}

/** A GitHub Actions workflow run named by a check `detailsUrl`. */
export interface GithubActionsRun {
    host: string;
    owner: string;
    repo: string;
    runId: string;
}

/**
 * Parse `https://<host>/<owner>/<repo>/actions/runs/<run-id>[/job/<job-id>]`.
 * Returns `undefined` for the legacy `/runs/<check-run-id>` form and any other URL.
 */
export function parseGithubActionsRun(detailsUrl?: string): GithubActionsRun | undefined {
    if (!detailsUrl || typeof detailsUrl !== 'string') return undefined;
    const match = detailsUrl.match(/^https?:\/\/([^/\s]+)\/([^/\s]+)\/([^/\s]+)\/actions\/runs\/(\d+)/);
    return match ? { host: match[1].toLowerCase(), owner: match[2], repo: match[3], runId: match[4] } : undefined;
}

/**
 * Extract the GitHub Actions workflow run id from a check `detailsUrl`. Handles
 * the canonical job URL (`.../actions/runs/<run-id>/job/<job-id>`) and the
 * run-only URL (`.../actions/runs/<run-id>`). Returns `undefined` for the legacy
 * `/runs/<check-run-id>` form (a check run, not a workflow run) and
 * for any non-matching/blank URL.
 */
export function extractGithubRunId(detailsUrl?: string): string | undefined {
    if (!detailsUrl || typeof detailsUrl !== 'string') return undefined;
    const match = detailsUrl.match(/\/actions\/runs\/(\d+)/);
    return match ? match[1] : undefined;
}

/**
 * The de-duplicated, order-preserving workflow runs referenced by the failing
 * checks. Multiple failing jobs typically belong to one run, so each run's
 * failed jobs are listed once.
 */
export function collectFailingRuns(failingChecks: readonly CiCheckSnapshot[]): GithubActionsRun[] {
    const seen = new Set<string>();
    const runs: GithubActionsRun[] = [];
    for (const check of failingChecks) {
        const run = parseGithubActionsRun(check.detailsUrl);
        const key = run && `${run.host}/${run.owner}/${run.repo}/${run.runId}`.toLowerCase();
        if (run && key && !seen.has(key)) {
            seen.add(key);
            runs.push(run);
        }
    }
    return runs;
}

/**
 * Keep only the last `maxLines` lines of `text`. When truncated, prepend a
 * one-line marker noting how many lines were dropped. Trailing whitespace is
 * trimmed first so a final newline does not count as a blank tail line.
 */
export function truncateToLastLines(text: string, maxLines = DEFAULT_MAX_LOG_LINES): string {
    const trimmed = text.replace(/\s+$/, '');
    if (!trimmed) return '';
    const limit = Math.max(1, Math.floor(maxLines));
    const lines = trimmed.split('\n');
    if (lines.length <= limit) return trimmed;
    const kept = lines.slice(lines.length - limit);
    const omitted = lines.length - limit;
    return [`… [truncated: showing last ${limit} of ${lines.length} lines; ${omitted} omitted] …`, ...kept].join('\n');
}

/** GitHub Actions prefixes each log line with an ISO timestamp. */
const LOG_TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z /;

/**
 * The part of one job log that explains the failure: timestamps stripped, cut
 * after the last `##[error]` line (what follows is post-job cleanup), then the
 * last `maxLines` lines of that.
 */
export function jobFailureExcerpt(log: string, maxLines: number): string {
    const lines = log.replace(/\r\n/g, '\n').split('\n').map(line => line.replace(LOG_TIMESTAMP, ''));
    let end = lines.length;
    for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i].includes('##[error]')) { end = i + 1; break; }
    }
    return truncateToLastLines(lines.slice(0, end).join('\n'), maxLines);
}

/** Lines each of `jobCount` jobs may keep within the total budget. */
export function perJobLineBudget(jobCount: number, maxLines: number, maxJobLines: number): number {
    if (jobCount <= 0) return maxJobLines;
    return Math.max(MIN_JOB_LOG_LINES, Math.min(maxJobLines, Math.floor(maxLines / jobCount)));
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
        const failurePart = log ? jobFailureExcerpt(log, DEFAULT_MAX_JOB_LOG_LINES) : '';
        // A lost runner often leaves no log; its reason is in the check-run annotations.
        const annotations = log ? undefined : await jobAnnotations(fetchImpl, repoApi, job.id, token);
        const infraReason = classifyCiInfraFailure({ steps: job.steps, log: failurePart, annotations });
        const label = `${name} (run ${run.runId})${infraReason ? ` [CI infrastructure failure: ${infraReason}]` : ''}`;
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
        if (!jobs.some(job => job.log)) return { jobs: failedJobs };
        const budget = perJobLineBudget(jobs.length, maxLines, maxJobLines);
        let left = maxLines;
        const sections = jobs.map(({ label, log }) => {
            const excerpt = log && left > 0 ? jobFailureExcerpt(log, Math.min(budget, left)) : '';
            left -= excerpt ? excerpt.split('\n').length : 0;
            const body = excerpt || (log ? '(log omitted: excerpt budget used up; fetch it yourself)' : '(log unavailable; fetch it yourself)');
            return `===== ${label} =====\n${body}`;
        });
        return { excerpt: sections.join('\n\n'), jobs: failedJobs };
    };
}

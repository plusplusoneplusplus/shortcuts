/**
 * Production CI Failure-Log Fetcher (AC-02)
 *
 * Builds the optional {@link CiLogFetcher} injected into {@link CiFailureEvaluator}.
 * For each failing check it reads the GitHub Actions run from the check's
 * `detailsUrl`, lists that run's failed jobs and downloads their logs through
 * the GitHub REST API (with the account connected for the repository; no `gh`
 * CLI), concatenates them, and truncates the combined text to the last ~200
 * lines so the injected fix prompt stays small.
 *
 * Everything impure is isolated behind two injectables: a token resolver
 * (defaults to the connected accounts) and `fetch`. The URL parsing and
 * truncation are pure helpers, so the whole fetcher is unit-testable offline.
 *
 * Fault tolerance is a contract, not an option: any failure (no token, no
 * resolvable run, HTTP error, timeout) resolves to `undefined` so the evaluator
 * falls back to an excerpt-less prompt and the fix still fires.
 */

import { githubApiBase, type AccountsFetch, type AccountsFetchResponse } from '@plusplusoneplusplus/coc-git-providers';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import type { CiLogFetcher, CiCheckSnapshot } from './ci-failure-evaluator';
import { githubTokenFor } from '../accounts/accounts-service';

/** Keep the injected excerpt small — the tail of CI logs holds the failure. */
export const DEFAULT_MAX_LOG_LINES = 200;

/** Per-request guard (a single job log can be large). */
const LOG_REQUEST_TIMEOUT_MS = 30_000;

/** Job conclusions whose logs explain a failure. */
const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure']);

export interface CreateCiLogFetcherOptions {
    /** Server data directory: picks the connected GitHub account. */
    dataDir: string;
    /** Max lines kept in the combined excerpt. Defaults to {@link DEFAULT_MAX_LOG_LINES}. */
    maxLines?: number;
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

async function githubGet(fetchImpl: AccountsFetch, url: string, token: string): Promise<AccountsFetchResponse> {
    const response = await fetchImpl(url, {
        headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28' },
        signal: AbortSignal.timeout(LOG_REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`GET ${url} returned ${response.status}`);
    return response;
}

/** Failed-job logs of one run, each labeled with its job name. */
async function failedJobLogs(fetchImpl: AccountsFetch, run: GithubActionsRun, token: string, maxLines: number): Promise<string[]> {
    const repoApi = `${githubApiBase(run.host)}/repos/${encodeURIComponent(run.owner)}/${encodeURIComponent(run.repo)}`;
    const jobsResponse = await githubGet(fetchImpl, `${repoApi}/actions/runs/${run.runId}/jobs?filter=latest&per_page=100`, token);
    const { jobs = [] } = await jobsResponse.json() as { jobs?: Array<{ id: number; name?: string; conclusion?: string | null }> };
    const sections: string[] = [];
    for (const job of jobs.filter(j => FAILED_CONCLUSIONS.has(j.conclusion ?? ''))) {
        try {
            const log = (await (await githubGet(fetchImpl, `${repoApi}/actions/jobs/${job.id}/logs`, token)).text()).trim();
            if (log) sections.push(`===== ${job.name ?? `job ${job.id}`} (run ${run.runId}) =====\n${truncateToLastLines(log, maxLines)}`);
        } catch (err) {
            getLogger().debug(LogCategory.AI, `[CiLogFetcher] job ${job.id} log failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    return sections;
}

/**
 * Create a {@link CiLogFetcher}. The returned fetcher downloads the failed-job
 * logs of each failing workflow run and returns a truncated combined excerpt
 * (or `undefined` when no logs could be collected).
 */
export function createCiLogFetcher(options: CreateCiLogFetcherOptions): CiLogFetcher {
    const maxLines = options.maxLines ?? DEFAULT_MAX_LOG_LINES;
    const fetchImpl = options.fetch ?? (fetch as unknown as AccountsFetch);
    const getToken = options.getToken
        ?? ((remoteUrl: string, workspaceId: string) => githubTokenFor(options.dataDir, { remoteUrl, repoId: workspaceId }));

    return async ({ workspaceId, failingChecks }): Promise<string | undefined> => {
        const sections: string[] = [];
        for (const run of collectFailingRuns(failingChecks)) {
            try {
                const token = await getToken(`https://${run.host}/${run.owner}/${run.repo}`, workspaceId);
                if (!token) continue;
                sections.push(...await failedJobLogs(fetchImpl, run, token, maxLines));
            } catch (err) {
                // Best-effort per run: one failing run must not drop the others or block the fix.
                getLogger().debug(
                    LogCategory.AI,
                    `[CiLogFetcher] run ${run.runId} logs failed: ${err instanceof Error ? err.message : String(err)}`,
                );
            }
        }

        if (sections.length === 0) return undefined;
        return truncateToLastLines(sections.join('\n\n'), maxLines);
    };
}

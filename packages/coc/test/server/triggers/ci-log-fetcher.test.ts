/**
 * createCiLogFetcher / pure-helper Tests (AC-02)
 *
 * Covers the production failing-check log fetcher: run parsing from check
 * `detailsUrl`s, de-duplication across jobs of one run, last-N-lines truncation,
 * per-job excerpts under a shared line budget, and the fetcher's fault-tolerant contract (resolve `undefined` rather than
 * throw when there is no token, no resolvable run, or the GitHub API fails).
 * `fetch` and the token resolver are injected, so the test needs no network.
 */

import { describe, it, expect, vi } from 'vitest';
import {
    createCiLogFetcher,
    extractGithubRunId,
    collectFailingRuns,
    parseGithubActionsRun,
    truncateToLastLines,
    jobFailureExcerpt,
    perJobLineBudget,
    DEFAULT_MAX_LOG_LINES,
    DEFAULT_MAX_JOB_LOG_LINES,
} from '../../../src/server/triggers/ci-log-fetcher';
import type { CiCheckSnapshot } from '../../../src/server/triggers/ci-failure-evaluator';

const failing = (id: string, detailsUrl?: string): CiCheckSnapshot => ({
    id,
    name: id,
    status: 'failure',
    ...(detailsUrl ? { detailsUrl } : {}),
});

type Job = { id: number; name: string; conclusion: string };

/** Fake GitHub API: `jobs` per run id, log text per job id; anything else 404s. */
function fakeGitHub(jobs: Record<string, Job[]>, logs: Record<number, string | Error>) {
    const respond = (status: number, body: unknown) => ({
        ok: status < 400, status, headers: { get: () => null },
        json: async () => body, text: async () => String(body),
    });
    return vi.fn(async (url: string, _init?: { headers?: Record<string, string> }) => {
        const runMatch = url.match(/\/actions\/runs\/(\d+)\/jobs/);
        if (runMatch) return jobs[runMatch[1]] ? respond(200, { jobs: jobs[runMatch[1]] }) : respond(404, 'missing');
        const jobMatch = url.match(/\/actions\/jobs\/(\d+)\/logs$/);
        const log = jobMatch ? logs[Number(jobMatch[1])] : undefined;
        if (log instanceof Error) throw log;
        return log === undefined ? respond(404, 'missing') : respond(200, log);
    });
}

const request = (failingChecks: CiCheckSnapshot[]) => ({ workspaceId: 'ws1', originId: 'o1', prId: '7', failingChecks });

describe('extractGithubRunId', () => {
    it('extracts the run id from a job URL', () => {
        expect(extractGithubRunId('https://github.com/o/r/actions/runs/123456789/job/987654321')).toBe('123456789');
    });
    it('extracts the run id from a run-only URL', () => {
        expect(extractGithubRunId('https://github.com/o/r/actions/runs/42')).toBe('42');
    });
    it('returns undefined for the legacy /runs/<id> check URL', () => {
        expect(extractGithubRunId('https://github.com/o/r/runs/987654321')).toBeUndefined();
    });
    it('returns undefined for blank/missing/non-matching URLs', () => {
        expect(extractGithubRunId()).toBeUndefined();
        expect(extractGithubRunId('')).toBeUndefined();
        expect(extractGithubRunId('https://example.com/whatever')).toBeUndefined();
    });
});

describe('parseGithubActionsRun / collectFailingRuns', () => {
    it('parses host, owner, repo and run id', () => {
        expect(parseGithubActionsRun('https://GHE.example.com/o/r/actions/runs/5/job/6'))
            .toEqual({ host: 'ghe.example.com', owner: 'o', repo: 'r', runId: '5' });
        expect(parseGithubActionsRun('https://github.com/o/r/runs/5')).toBeUndefined();
        expect(parseGithubActionsRun()).toBeUndefined();
    });
    it('de-duplicates runs across jobs of the same run, preserving order', () => {
        const runs = collectFailingRuns([
            failing('a', 'https://github.com/o/r/actions/runs/100/job/1'),
            failing('b', 'https://github.com/o/r/actions/runs/100/job/2'),
            failing('c', 'https://github.com/o/r/actions/runs/200/job/3'),
            failing('d'), // no URL — skipped
        ]);
        expect(runs.map(r => r.runId)).toEqual(['100', '200']);
    });
    it('returns an empty array when no check has a resolvable run', () => {
        expect(collectFailingRuns([failing('a'), failing('b', 'https://github.com/o/r/runs/5')])).toEqual([]);
    });
});

describe('truncateToLastLines', () => {
    it('keeps the text unchanged when within the limit', () => {
        expect(truncateToLastLines('a\nb\nc', 10)).toBe('a\nb\nc');
    });
    it('keeps the LAST N lines and prepends a truncation marker', () => {
        const text = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join('\n');
        const out = truncateToLastLines(text, 5);
        const lines = out.split('\n');
        expect(lines[0]).toMatch(/truncated: showing last 5 of 50 lines; 45 omitted/);
        expect(lines.slice(1)).toEqual(['line 46', 'line 47', 'line 48', 'line 49', 'line 50']);
    });
    it('trims trailing whitespace so a final newline is not a blank kept line', () => {
        expect(truncateToLastLines('a\nb\n\n  ', 10)).toBe('a\nb');
        expect(truncateToLastLines('   \n  ')).toBe('');
    });
    it('defaults to DEFAULT_MAX_LOG_LINES', () => {
        const text = Array.from({ length: DEFAULT_MAX_LOG_LINES + 10 }, (_, i) => `l${i}`).join('\n');
        const out = truncateToLastLines(text);
        expect(out.split('\n').length).toBe(DEFAULT_MAX_LOG_LINES + 1); // +1 marker line
    });
});

describe('jobFailureExcerpt / perJobLineBudget', () => {
    it('strips timestamps and drops the post-job cleanup after the last ##[error]', () => {
        const log = [
            '2026-12-20T06:54:01.1234567Z FAIL test/docker/dockerfile-contract.test.ts',
            '2026-12-20T06:54:02.0000000Z ##[error]Process completed with exit code 1.',
            '2026-12-20T06:54:03.0000000Z Post job cleanup.',
            '2026-12-20T06:54:04.0000000Z Cleaning up orphan processes',
        ].join('\r\n');
        expect(jobFailureExcerpt(log, 10)).toBe('FAIL test/docker/dockerfile-contract.test.ts\n##[error]Process completed with exit code 1.');
    });
    it('keeps the tail when the log has no ##[error] marker', () => {
        expect(jobFailureExcerpt('a\nb\nc', 2)).toMatch(/truncated[^\n]*\nb\nc$/);
    });
    it('splits the total budget between jobs within the per-job bounds', () => {
        expect(perJobLineBudget(1, 300, 80)).toBe(80);
        expect(perJobLineBudget(5, 300, 80)).toBe(60);
        expect(perJobLineBudget(100, 300, 80)).toBe(15);
        expect(perJobLineBudget(0, 300, DEFAULT_MAX_JOB_LOG_LINES)).toBe(DEFAULT_MAX_JOB_LOG_LINES);
    });
});

describe('createCiLogFetcher', () => {
    const getToken = vi.fn(async () => 'tok');

    it('downloads failed-job logs per unique run through the REST API and labels them', async () => {
        const fetch = fakeGitHub({
            100: [{ id: 1, name: 'build', conclusion: 'failure' }, { id: 2, name: 'lint', conclusion: 'success' }],
            200: [{ id: 3, name: 'test', conclusion: 'timed_out' }],
        }, { 1: 'step output\nError: boom', 2: 'should not be read', 3: 'tests timed out' });
        const fetcher = createCiLogFetcher({ dataDir: '/unused', fetch, getToken });

        const excerpt = await fetcher(request([
            failing('a', 'https://github.com/o/r/actions/runs/100/job/1'),
            failing('b', 'https://github.com/o/r/actions/runs/100/job/2'),
            failing('c', 'https://github.com/o/r/actions/runs/200/job/3'),
        ]));

        const urls = fetch.mock.calls.map(call => call[0]);
        expect(urls).toEqual([
            'https://api.github.com/repos/o/r/actions/runs/100/jobs?filter=latest&per_page=100',
            'https://api.github.com/repos/o/r/actions/jobs/1/logs',
            'https://api.github.com/repos/o/r/actions/runs/200/jobs?filter=latest&per_page=100',
            'https://api.github.com/repos/o/r/actions/jobs/3/logs',
        ]);
        expect(fetch.mock.calls[0][1]?.headers?.Authorization).toBe('Bearer tok');
        expect(getToken).toHaveBeenCalledWith('https://github.com/o/r', 'ws1');
        expect(excerpt).toContain('===== build (run 100) =====');
        expect(excerpt).toContain('Error: boom');
        expect(excerpt).toContain('===== test (run 200) =====');
        expect(excerpt).not.toContain('should not be read');
    });

    it('uses the GitHub Enterprise API base for other hosts', async () => {
        const fetch = fakeGitHub({ 9: [] }, {});
        await createCiLogFetcher({ dataDir: '/unused', fetch, getToken })(request([failing('a', 'https://ghe.example.com/o/r/actions/runs/9')]));
        expect(fetch.mock.calls[0][0]).toBe('https://ghe.example.com/api/v3/repos/o/r/actions/runs/9/jobs?filter=latest&per_page=100');
    });

    it('returns undefined without calling GitHub when no check has a run or no token exists', async () => {
        const fetch = fakeGitHub({}, {});
        expect(await createCiLogFetcher({ dataDir: '/unused', fetch, getToken })(request([failing('a')]))).toBeUndefined();
        const noToken = createCiLogFetcher({ dataDir: '/unused', fetch, getToken: async () => undefined });
        expect(await noToken(request([failing('a', 'https://github.com/o/r/actions/runs/100/job/1')]))).toBeUndefined();
        expect(fetch).not.toHaveBeenCalled();
    });

    it('tolerates a failing run or job and keeps the others (never throws)', async () => {
        const fetch = fakeGitHub({
            200: [{ id: 3, name: 'test', conclusion: 'failure' }, { id: 4, name: 'e2e', conclusion: 'failure' }],
        }, { 3: new Error('socket hang up'), 4: 'ok output for 200' });
        const excerpt = await createCiLogFetcher({ dataDir: '/unused', fetch, getToken })(request([
            failing('a', 'https://github.com/o/r/actions/runs/100/job/1'), // jobs list 404s
            failing('b', 'https://github.com/o/r/actions/runs/200/job/3'),
        ]));
        expect(excerpt).toContain('ok output for 200');
        expect(excerpt).not.toContain('run 100');
    });

    it('returns undefined when the token resolver throws', async () => {
        const fetcher = createCiLogFetcher({ dataDir: '/unused', fetch: fakeGitHub({}, {}), getToken: async () => { throw new Error('needs sign-in'); } });
        expect(await fetcher(request([failing('a', 'https://github.com/o/r/actions/runs/100/job/1')]))).toBeUndefined();
    });

    it('truncates one job\'s excerpt to the configured maxLines', async () => {
        const big = Array.from({ length: 100 }, (_, i) => `row ${i}`).join('\n');
        const fetch = fakeGitHub({ 100: [{ id: 1, name: 'build', conclusion: 'failure' }] }, { 1: big });
        const excerpt = await createCiLogFetcher({ dataDir: '/unused', fetch, getToken, maxLines: 10 })(
            request([failing('a', 'https://github.com/o/r/actions/runs/100/job/1')]),
        );
        const lines = (excerpt as string).split('\n');
        expect(lines[0]).toBe('===== build (run 100) =====');
        expect(lines[1]).toMatch(/truncated: showing last 10 of 100/);
        expect(lines.slice(2)).toEqual(Array.from({ length: 10 }, (_, i) => `row ${90 + i}`));
    });

    it('keeps an excerpt for EVERY failed job even when one log is huge', async () => {
        const huge = Array.from({ length: 5000 }, (_, i) => `noise ${i}`).join('\n') + '\n##[error]shard 1 failed';
        const fetch = fakeGitHub({
            100: [
                { id: 1, name: 'coc-test (ubuntu, 1)', conclusion: 'failure' },
                { id: 2, name: 'docker-build-smoke', conclusion: 'failure' },
                { id: 3, name: 'coc-test (ubuntu, 2)', conclusion: 'cancelled' },
            ],
            200: [{ id: 4, name: 'ci', conclusion: 'failure' }],
        }, { 1: huge, 2: 'COPY packages/devtunnel/package.json: not found\n##[error]Process completed with exit code 1.', 4: 'lint error' });
        const excerpt = await createCiLogFetcher({ dataDir: '/unused', fetch, getToken, maxLines: 60, maxJobLines: 40 })(request([
            failing('a', 'https://github.com/o/r/actions/runs/100/job/1'),
            failing('b', 'https://github.com/o/r/actions/runs/100/job/2'),
            failing('c', 'https://github.com/o/r/actions/runs/200/job/4'),
        ])) as string;
        expect(excerpt).toContain('===== coc-test (ubuntu, 1) (run 100) =====');
        expect(excerpt).toContain('##[error]shard 1 failed');
        expect(excerpt).toContain('===== docker-build-smoke (run 100) =====');
        expect(excerpt).toContain('COPY packages/devtunnel/package.json: not found');
        expect(excerpt).toContain('===== ci (run 200) =====');
        expect(excerpt).toContain('lint error');
        expect(excerpt).not.toContain('coc-test (ubuntu, 2)'); // cancelled jobs have no failure log
        expect(excerpt.split('\n').length).toBeLessThan(60 + 3 * 2 + 4); // budget + headers/markers/blank lines
    });

    it('names a job whose excerpt did not fit the total budget or whose log could not be read', async () => {
        const fetch = fakeGitHub({
            100: [
                { id: 1, name: 'one', conclusion: 'failure' },
                { id: 2, name: 'two', conclusion: 'failure' },
                { id: 3, name: 'three', conclusion: 'failure' },
            ],
        }, { 1: Array.from({ length: 30 }, (_, i) => `a${i}`).join('\n'), 2: 'b', 3: new Error('reset') });
        const excerpt = await createCiLogFetcher({ dataDir: '/unused', fetch, getToken, maxLines: 15 })(
            request([failing('a', 'https://github.com/o/r/actions/runs/100/job/1')]),
        ) as string;
        expect(excerpt).toContain('===== two (run 100) =====\n(log omitted: excerpt budget used up; fetch it yourself)');
        expect(excerpt).toContain('===== three (run 100) =====\n(log unavailable; fetch it yourself)');
    });

    it('defaults to the connected-account token for the repository', async () => {
        const fs = await import('fs/promises');
        const os = await import('os');
        const path = await import('path');
        const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'coc-ci-log-'));
        try {
            await fs.writeFile(path.join(dataDir, 'providers.json'), JSON.stringify({ providers: { github: { token: 'legacy' } } }));
            const fetch = fakeGitHub({ 100: [] }, {});
            await createCiLogFetcher({ dataDir, fetch })(request([failing('a', 'https://github.com/o/r/actions/runs/100')]));
            expect(fetch.mock.calls[0][1]?.headers?.Authorization).toBe('Bearer legacy');
        } finally {
            const { resetAccountsServicesForTests } = await import('../../../src/server/accounts/accounts-service');
            resetAccountsServicesForTests();
            await fs.rm(dataDir, { recursive: true, force: true });
        }
    });
});

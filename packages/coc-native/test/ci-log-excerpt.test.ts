/**
 * The pure half of coc's CI failure-log fetcher, run natively: run parsing
 * from check `detailsUrl`s, de-duplication across jobs of one run,
 * last-N-lines truncation and per-job excerpts under a shared line budget.
 * (Moved from coc's `ci-log-fetcher.test.ts`.)
 */

import { describe, it, expect } from 'vitest';
import {
    collectFailingRuns,
    DEFAULT_MAX_JOB_LOG_LINES,
    DEFAULT_MAX_LOG_LINES,
    jobFailureExcerpt,
    parseGithubActionsRun,
    perJobLineBudget,
    truncateToLastLines,
    type CiCheckSnapshot,
} from '../src/triggers';

const failing = (id: string, detailsUrl?: string): CiCheckSnapshot => ({
    id,
    name: id,
    status: 'failure',
    ...(detailsUrl ? { detailsUrl } : {}),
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

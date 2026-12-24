/**
 * How `evaluateCiFailure` judges pull requests, recorded for coc-server, whose
 * `rust/server/tests/pr_watches.rs` judges the same ones without Node. Change
 * both together, then record again with COC_UPDATE_FIXTURES=1.
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { evaluateCiFailure, type CiFailedJob, type CiFailureLogs, type CiPrChecksSnapshot } from '@plusplusoneplusplus/coc-native';

const FIXTURE = path.join(__dirname, 'fixtures', 'ci-evaluation-golden.json');
const NOW = Date.parse('2026-01-01T00:00:00.000Z');
const HEAD = 'a'.repeat(40);

interface Case {
    name: string;
    event?: object;
    inFlight?: boolean;
    manualCi?: boolean;
    snapshot?: Partial<CiPrChecksSnapshot>;
    logs?: CiFailureLogs;
    rerun?: boolean;
}

const link = 'https://github.com/acme/app/actions/runs/7/job/70';
const failure = { id: 'check-70', name: 'build', status: 'failure' as const, detailsUrl: link };
const running = { id: 'check-71', name: 'lint', status: 'pending' as const };
const job = (over: Partial<CiFailedJob> = {}): CiFailedJob => ({ name: 'build', jobId: '70', run: { host: 'github.com', owner: 'acme', repo: 'app', runId: '7', attempt: 1, completed: true }, ...over });
const conflicts = { repairScope: 'ci-and-conflicts' };
const conflicting = { mergeability: { state: 'conflicting' as const } };

const CASES: Case[] = [
    { name: 'green', snapshot: { checks: [{ id: 'check-70', name: 'build', status: 'success' }, { id: '12', name: 'b', status: 'success' }, { id: '3', name: 'c', status: 'skipped' }] } },
    { name: 'merged', snapshot: { prStatus: 'merged' } },
    { name: 'closed', event: { repairStatus: 'x' }, snapshot: { prStatus: 'closed' } },
    { name: 'newly failing, no logs', snapshot: { checks: [failure] } },
    { name: 'newly failing, with logs', snapshot: { checks: [failure, running], prUrl: 'https://github.com/acme/app/pull/5' }, event: { ciFailureWaitSince: NOW - 3_600_000 }, logs: { excerpt: 'é is wrong', jobs: [job()] } },
    { name: 'failing while others run', snapshot: { checks: [failure, running] } },
    { name: 'known failure', event: { attemptSha: HEAD, attemptCount: 1, attemptNotified: false, lastSeenChecks: { 'check-70': 'failure' } }, snapshot: { checks: [failure] } },
    { name: 'known failure, by hand', manualCi: true, event: { attemptSha: HEAD, attemptCount: 1, lastSeenChecks: { 'check-70': 'failure' } }, snapshot: { checks: [failure] } },
    { name: 'retry limit', event: { attemptSha: HEAD, attemptCount: 99, attemptNotified: false }, snapshot: { checks: [failure] } },
    { name: 'busy chat', inFlight: true, snapshot: { checks: [failure] } },
    { name: 'network failure re-run', snapshot: { checks: [failure] }, logs: { excerpt: 'reset', jobs: [job({ infraReason: 'network timeout' })] }, rerun: true },
    { name: 'network failure, re-run refused', snapshot: { checks: [failure] }, logs: { excerpt: 'reset', jobs: [job({ infraReason: 'network timeout' })] }, rerun: false },
    { name: 'network failure again', event: { attemptSha: HEAD, infraReruns: { sha: HEAD, runs: { 'github.com/acme/app/7': 1 }, note: 'n' } }, snapshot: { checks: [failure] }, logs: { jobs: [job({ infraReason: 'network timeout', run: { ...job().run, attempt: 2 } })] }, rerun: true },
    { name: 'conflict not authorized', snapshot: conflicting },
    { name: 'conflict', event: conflicts, snapshot: { ...conflicting, prUrl: 'https://github.com/acme/app/pull/5' } },
    { name: 'conflict repaired with a newer target commit', event: { ...conflicts, conflictAwaitingHead: 'c'.repeat(40), conflictAttempts: { k: 1 }, conflictAttemptKey: 'k' }, snapshot: { baseSha: 'd'.repeat(40), checks: [{ id: 'check-70', name: 'build', status: 'success' }] } },
    { name: 'conflict in a busy chat', inFlight: true, event: conflicts, snapshot: conflicting },
    { name: 'conflict given up', event: { ...conflicts, conflictAttempts: { a: 10, b: 10 }, conflictAttemptKey: 'k' }, snapshot: conflicting },
    { name: 'blocked', event: conflicts, snapshot: { mergeability: { state: 'blocked', blockedReason: 'fork' } } },
    { name: 'another pull request', event: { ...conflicts, prKey: 'other' }, snapshot: conflicting },
    { name: 'no head', snapshot: { headSha: undefined, checks: [failure] } },
];

const cases = () => Promise.all(CASES.map(async ({ name, event, inFlight = false, manualCi = false, snapshot, logs, rerun = false }) => {
    const trigger = { inFlight, event: { type: 'condition-monitor', monitor: 'ci-failure', originId: 'o', prId: '5', pollIntervalMs: 60_000, lastSeenChecks: {}, ...event } };
    const read: CiPrChecksSnapshot = {
        prStatus: 'open', prNumber: 5, headRef: 'topic', headSha: HEAD, baseSha: 'b'.repeat(40), baseRef: 'main', prKey: 'acme/app#5', checksHeadSha: HEAD, mergeability: { state: 'mergeable' }, checks: [], ...snapshot,
    };
    const outcome = await evaluateCiFailure({ event: trigger.event, snapshot: read, inFlight, manualCi, now: NOW, fetchLogs: async () => logs, rerun: async () => rerun });
    return { name, trigger, snapshot: read, manualCi, now: NOW, ...(logs ? { logs } : {}), rerun, outcome };
}));

describe('ci evaluation golden', () => {
    it('is what coc-server is tested against', async () => {
        const text = `${JSON.stringify(await cases(), null, 1)}\n`;
        if (process.env.COC_UPDATE_FIXTURES) {fs.writeFileSync(FIXTURE, text);}
        expect(text).toBe(fs.readFileSync(FIXTURE, 'utf8').replace(/\r\n/g, '\n'));
    });
});

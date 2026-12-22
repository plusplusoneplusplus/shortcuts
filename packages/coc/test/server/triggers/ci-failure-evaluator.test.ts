/**
 * Unit tests for `CiFailureEvaluator` transition detection and auto-disarm.
 * The checks fetcher is faked, so these tests are pure (no provider/HTTP/file
 * I/O) and cross-platform safe.
 *
 * Covers AC-02 DoD:
 *  - green → failure fires exactly once; failure → failure does not re-fire.
 *  - a new run that newly fails fires again.
 *  - currently-green keeps the monitor armed (no fire, refreshed state).
 *  - auto-disarm on PR merge/close.
 */

import { describe, it, expect } from 'vitest';
import {
    buildCiFixPrompt as buildCiFailurePrompt,
    buildConflictRepairPrompt,
    type CiFailedJob,
    type CiPrChecksSnapshot,
} from '@plusplusoneplusplus/coc-native';
import { CiFailureEvaluator, type CiInfraRerunner } from '../../../src/server/triggers/ci-failure-evaluator';
import type {
    ConditionMonitorEvent,
    Trigger,
} from '../../../src/server/triggers/trigger-types';
import { CI_FAILURE_SETTLE_MAX_WAIT_MS, MAX_CI_FIX_ATTEMPTS, MAX_CONFLICT_FIX_ATTEMPTS, MAX_INFRA_RERUNS_PER_HEAD } from '../../../src/server/triggers/trigger-types';

// ============================================================================
// Helpers
// ============================================================================

function makeTrigger(
    lastSeenChecks: Record<string, string>,
    overrides: Partial<Trigger> = {},
    eventExtra: Partial<ConditionMonitorEvent> = {},
): Trigger {
    const event: ConditionMonitorEvent = {
        type: 'condition-monitor',
        monitor: 'ci-failure',
        originId: 'origin_1',
        prId: '42',
        pollIntervalMs: 60_000,
        lastSeenChecks,
        ...eventExtra,
    };
    return {
        id: 'trigger_1',
        workspaceId: 'ws_a',
        processId: 'proc_a',
        status: 'active',
        event,
        action: { type: 'send-message', processId: 'proc_a', prompt: 'fix the CI', mode: 'autopilot' },
        inFlight: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        expiresAt: '2099-01-01T00:00:00.000Z',
        lastTickAt: null,
        nextTickAt: null,
        ...overrides,
    };
}

/** A fetcher that returns a queue of snapshots (one per call), tracking calls. */
function queuedFetcher(snapshots: CiPrChecksSnapshot[]) {
    const calls: Array<{ workspaceId: string; originId: string; prId: string }> = [];
    let i = 0;
    const fn = async (args: { workspaceId: string; originId: string; prId: string }) => {
        calls.push(args);
        const snap = snapshots[Math.min(i, snapshots.length - 1)];
        i += 1;
        return snap;
    };
    return Object.assign(fn, { calls });
}

const openWith = (checks: CiPrChecksSnapshot['checks']): CiPrChecksSnapshot => ({
    prStatus: 'open',
    prNumber: '42',
    checks,
});

/** An open PR whose `build` check is failing, carrying a head SHA. */
const failingAtSha = (headSha: string): CiPrChecksSnapshot => ({
    prStatus: 'open',
    prNumber: '42',
    headSha,
    checks: [{ id: 'build', name: 'build', status: 'failure' }],
});

// ============================================================================
// Tests
// ============================================================================

describe('CiFailureEvaluator', () => {
    describe('authorized conflict repairs', () => {
        const prKey = '["github","github.com","example/repo",42]';
        const conflict = (extra: Partial<CiPrChecksSnapshot> = {}): CiPrChecksSnapshot => ({
            prStatus: 'open', prNumber: 42, prKey, headRef: 'feature', headSha: 'head',
            baseSha: 'base', baseRef: 'main', checksHeadSha: 'head',
            mergeability: { state: 'conflicting' },
            checks: [{ id: 'ci', name: 'CI', status: 'success' }], ...extra,
        });
        const trigger = (extra: Partial<ConditionMonitorEvent> = {}, overrides: Partial<Trigger> = {}) =>
            makeTrigger({}, overrides, { repairScope: 'ci-and-conflicts', ...extra });
        const key = JSON.stringify([prKey, 'head', 'base']);

        it.each(['success', 'pending', 'running', 'failure'] as const)(
            'repairs a confirmed conflict even when CI is %s, with one conflict-first prompt', async status => {
                const outcome = await new CiFailureEvaluator(queuedFetcher([conflict({
                    checks: [{ id: 'ci', name: 'CI', status }],
                })])).evaluate(trigger());
                expect(outcome.fire).toBe(true);
                expect(outcome.actionPrompt).toContain('confirmed merge conflict');
                expect(outcome.event).toMatchObject({ conflictAttempts: { [key]: 1 }, conflictAwaitingHead: 'head' });
            });

        it('marks a conflict repair for the owner chat and keeps the prompt unchanged', async () => {
            const outcome = await new CiFailureEvaluator(queuedFetcher([conflict({
                prUrl: 'https://github.com/example/repo/pull/42',
            })])).evaluate(trigger());
            expect(outcome.prAutoFix).toEqual({ kind: 'conflict', prNumber: '42', prUrl: 'https://github.com/example/repo/pull/42' });
            expect(outcome.actionPrompt).toBe(buildConflictRepairPrompt({
                prNumber: 42, prKey, headRef: 'feature', headSha: 'head', baseSha: 'base', baseRef: 'main',
            }));
        });
        it.each([undefined, 'ci'] as const)('preserves %s CI-only authority with green conflicting PRs', async repairScope => {
            const outcome = await new CiFailureEvaluator(queuedFetcher([conflict()])).evaluate(trigger({ repairScope }));
            expect(outcome.fire).toBe(false);
            expect(outcome.event).not.toHaveProperty('conflictAttempts');
        });

        it.each(['unknown', 'blocked'] as const)('never repairs %s mergeability as a conflict', async state => {
            const outcome = await new CiFailureEvaluator(queuedFetcher([conflict({
                mergeability: { state, blockedReason: 'Required approval' },
            })])).evaluate(trigger());
            expect(outcome.fire).toBe(false);
            expect(outcome.event).toMatchObject({ repairStatus: state === 'blocked' ? 'Required approval' : 'Waiting for provider mergeability' });
        });

        it('detects a base-only change and deduplicates the exact PR/head/base tuple', async () => {
            const evaluator = new CiFailureEvaluator(queuedFetcher([conflict(), conflict(), conflict({ baseSha: 'base-2' })]));
            const first = await evaluator.evaluate(trigger());
            const duplicate = await evaluator.evaluate(trigger(first.event as ConditionMonitorEvent));
            expect(duplicate.fire).toBe(false);
            expect(duplicate.event).toMatchObject({ repairStatus: expect.stringContaining('ambiguous') });
            const changed = await evaluator.evaluate(trigger(duplicate.event as ConditionMonitorEvent));
            expect(changed.fire).toBe(true);
            expect(changed.event).toMatchObject({ conflictAttempts: {
                [key]: 1, [JSON.stringify([prKey, 'head', 'base-2'])]: 1,
            } });
        });

        it('does not consume attempts or CI transitions while a repair is in flight', async () => {
            const outcome = await new CiFailureEvaluator(queuedFetcher([conflict()])).evaluate(trigger({}, { inFlight: true }));
            expect(outcome.fire).toBe(false);
            expect(outcome.event).toMatchObject({ lastSeenChecks: {}, repairStatus: expect.stringContaining('in flight') });
            expect(outcome.event).not.toHaveProperty('conflictAttempts');
        });

        it('allows a third conflict repair within the total budget', async () => {
            const evaluator = new CiFailureEvaluator(queuedFetcher([conflict()]));
            const outcome = await evaluator.evaluate(trigger({ conflictAttempts: { [key]: 2 } }));
            expect(outcome.fire).toBe(true);
            expect(outcome.event).toMatchObject({ conflictAttempts: { [key]: 3 } });
        });

        it('asks once for an owner-thread note when conflict repair gives up', async () => {
            const evaluator = new CiFailureEvaluator(queuedFetcher([conflict()]));
            const capped = await evaluator.evaluate(trigger({ conflictAttempts: { [key]: MAX_CONFLICT_FIX_ATTEMPTS } }));
            expect(capped.notice).toEqual({ key, text: expect.stringContaining("couldn't resolve the merge conflict on PR #42") });
            expect(capped.notice?.text).toContain('retry budget exhausted');
            expect(capped.notice?.text).toContain('Merge `main` into `feature`');
            expect(capped.notice?.text).not.toContain('human action required');
            const noted = await evaluator.evaluate(trigger({ conflictAttempts: { [key]: MAX_CONFLICT_FIX_ATTEMPTS }, conflictNoticeKey: key }));
            expect(noted.fire).toBe(false);
            expect(noted.notice).toBeUndefined();
        });

        it('asks for a note when a repair produced no new head, and none while repairing', async () => {
            const evaluator = new CiFailureEvaluator(queuedFetcher([conflict(), conflict()]));
            const first = await evaluator.evaluate(trigger());
            expect(first.fire).toBe(true);
            expect(first.notice).toBeUndefined();
            const stuck = await evaluator.evaluate(trigger(first.event as ConditionMonitorEvent));
            expect(stuck.fire).toBe(false);
            expect(stuck.notice?.text).toContain('produced no new head');
        });

        it('enforces the per-PR/head/base attempt cap', async () => {
            const evaluator = new CiFailureEvaluator(queuedFetcher([conflict()]));
            const capped = await evaluator.evaluate(trigger({ conflictAttempts: { [key]: MAX_CONFLICT_FIX_ATTEMPTS } }));
            expect(capped.fire).toBe(false);
            expect(capped.event).toMatchObject({ repairStatus: expect.stringContaining('exhausted') });
        });

        it('allows ten conflict repairs across heads then reports exhaustion once', async () => {
            const evaluator = new CiFailureEvaluator(queuedFetcher([
                ...Array.from({ length: 11 }, (_, index) => conflict({
                    headSha: `head-${index}`, checksHeadSha: `head-${index}`,
                })),
                conflict({ headSha: 'head-10', checksHeadSha: 'head-10' }),
            ]));
            let event: Partial<ConditionMonitorEvent> = {};
            for (let attempt = 1; attempt <= 10; attempt++) {
                const outcome = await evaluator.evaluate(trigger(event));
                expect(outcome.fire).toBe(true);
                expect(outcome.repairKind).toBe('conflict');
                event = outcome.event as ConditionMonitorEvent;
                expect(Object.values(event.conflictAttempts ?? {}).reduce((sum, n) => sum + n, 0)).toBe(attempt);
            }
            const first = await evaluator.evaluate(trigger(event));
            const second = await evaluator.evaluate(trigger(first.event as ConditionMonitorEvent));
            expect(first.fire).toBe(false);
            expect(first.changed).toBe(true);
            expect(second.changed).toBe(false);
            expect(second.fire).toBe(false);
        });

        it('waits for fresh CI after a pushed head instead of accepting stale green checks', async () => {
            const outcome = await new CiFailureEvaluator(queuedFetcher([conflict({
                headSha: 'new-head', checksHeadSha: 'old-head', mergeability: { state: 'mergeable' },
            })])).evaluate(trigger({ conflictAwaitingHead: 'old-head' }));
            expect(outcome.fire).toBe(false);
            expect(outcome.event).toMatchObject({ repairStatus: 'Waiting for fresh current-head CI' });
        });

        it('detects failures on a fresh head even if the provider reuses check IDs', async () => {
            const outcome = await new CiFailureEvaluator(queuedFetcher([conflict({
                headSha: 'new', checksHeadSha: 'new', mergeability: { state: 'mergeable' },
                checks: [{ id: 'ci', name: 'CI', status: 'failure' }],
            })])).evaluate(trigger({ attemptSha: 'old', lastSeenChecks: { ci: 'failure' } }));
            expect(outcome.fire).toBe(true);
            expect(outcome.actionPrompt).toContain('CI for PR');
        });

        it('does not carry old-head failures through unknown merge computation onto a fresh head', async () => {
            const evaluator = new CiFailureEvaluator(queuedFetcher([
                conflict({ headSha: 'new', checksHeadSha: undefined, mergeability: { state: 'unknown' }, checks: [] }),
                conflict({ headSha: 'new', checksHeadSha: 'new', mergeability: { state: 'mergeable' },
                    checks: [{ id: 'ci', name: 'CI', status: 'failure' }] }),
            ]));
            const waiting = await evaluator.evaluate(trigger({ attemptSha: 'old', lastSeenChecks: { ci: 'failure' } }));
            expect(waiting.fire).toBe(false);
            const fresh = await evaluator.evaluate(trigger(waiting.event as ConditionMonitorEvent));
            expect(fresh.fire).toBe(true);
            expect(fresh.repairKind).toBe('ci');
        });

        it('escalates a failed/ambiguous resolution without trying another push', async () => {
            const outcome = await new CiFailureEvaluator(queuedFetcher([conflict()])).evaluate(trigger({
                conflictAttemptKey: key, conflictBlocked: 'Ambiguous intended behavior; human action required',
            }));
            expect(outcome.fire).toBe(false);
            expect(outcome.event).toMatchObject({ repairStatus: expect.stringContaining('Ambiguous') });
        });

        it.each(['merged', 'closed'] as const)('stops on %s even with conflicting stale preview', async prStatus => {
            const outcome = await new CiFailureEvaluator(queuedFetcher([conflict({ prStatus })])).evaluate(trigger());
            expect(outcome.fire).toBe(false);
            expect(outcome.autoDisarm).toMatchObject({ status: 'disarmed' });
        });

        it('asks to steer a heads-up when the base moved under an in-flight repair, once per conflict', async () => {
            const moved = JSON.stringify([prKey, 'head', 'base-2']);
            const evaluator = new CiFailureEvaluator(queuedFetcher([conflict({ baseSha: 'base-2' })]));
            const outcome = await evaluator.evaluate(trigger({ conflictAttemptKey: key, conflictSteerKey: key }, { inFlight: true }));
            expect(outcome.fire).toBe(false);
            expect(outcome.headsUp).toEqual({ key: moved, text: expect.stringContaining('PR #42 now has a merge conflict with `main`') });
            expect(outcome.headsUp!.text).toContain('merge the latest `main` into `feature`');
            const told = await evaluator.evaluate(trigger({ conflictAttemptKey: moved, conflictSteerKey: moved }, { inFlight: true }));
            expect(told.headsUp).toBeUndefined();
        });

        it('asks for a heads-up with a fired conflict repair and records the repair as telling the thread', async () => {
            const outcome = await new CiFailureEvaluator(queuedFetcher([conflict()])).evaluate(trigger());
            expect(outcome.fire).toBe(true);
            expect(outcome.headsUp).toMatchObject({ key });
            expect(outcome.event).toMatchObject({ conflictSteerKey: key });
        });

        it('asks for no heads-up while the PR merges cleanly', async () => {
            const outcome = await new CiFailureEvaluator(queuedFetcher([conflict({ mergeability: { state: 'mergeable' } })]))
                .evaluate(trigger({}, { inFlight: true }));
            expect(outcome.headsUp).toBeUndefined();
        });
    });
    it('fires exactly once on a green → failure transition', async () => {
        const fetcher = queuedFetcher([
            openWith([{ id: 'build', name: 'build', status: 'failure', detailsUrl: 'https://ci/build' }]),
        ]);
        const evaluator = new CiFailureEvaluator(fetcher);

        const outcome = await evaluator.evaluate(makeTrigger({ build: 'success' }));

        expect(outcome.fire).toBe(true);
        expect(outcome.autoDisarm).toBeUndefined();
        expect(outcome.event.type === 'condition-monitor' && outcome.event.lastSeenChecks).toEqual({ build: 'failure' });
        expect(outcome.actionPrompt).toContain('#42');
        expect(outcome.actionPrompt).toContain('https://ci/build');
    });

    it('marks a CI repair with the failing count; the prompt is unchanged and a non-web URL is dropped', async () => {
        const checks = [
            { id: 'build', name: 'build', status: 'failure' as const },
            { id: 'lint', name: 'lint', status: 'failure' as const },
            { id: 'test', name: 'test', status: 'success' as const },
        ];
        const outcome = await new CiFailureEvaluator(queuedFetcher([{ ...openWith(checks), prUrl: 'file:///x' }]))
            .evaluate(makeTrigger({ build: 'success' }));
        expect(outcome.prAutoFix).toEqual({ kind: 'ci', prNumber: '42', failingChecks: 2 });
        expect(outcome.actionPrompt).toBe(buildCiFailurePrompt('42', checks.slice(0, 2)));
    });

    it('names the PR head branch in the fired prompt when the snapshot carries it (AC-02)', async () => {
        const fetcher = queuedFetcher([
            {
                prStatus: 'open',
                prNumber: '42',
                headRef: 'feature/login-fix',
                headSha: 'abc1234',
                checks: [{ id: 'build', name: 'build', status: 'failure' }],
            },
        ]);
        const evaluator = new CiFailureEvaluator(fetcher);

        const outcome = await evaluator.evaluate(makeTrigger({ build: 'success' }));

        expect(outcome.fire).toBe(true);
        // Branch flows into the delivery contract (AC-02 → AC-03).
        expect(outcome.actionPrompt).toContain('feature/login-fix');
    });

    it('binds the contract generically when the snapshot has no branch', async () => {
        const fetcher = queuedFetcher([
            openWith([{ id: 'build', name: 'build', status: 'failure' }]),
        ]);
        const evaluator = new CiFailureEvaluator(fetcher);

        const outcome = await evaluator.evaluate(makeTrigger({ build: 'success' }));

        expect(outcome.fire).toBe(true);
        expect(outcome.actionPrompt).toContain("the PR's existing branch");
    });

    it('fires on a pending → failure transition', async () => {
        const fetcher = queuedFetcher([openWith([{ id: 'test', name: 'test', status: 'failure' }])]);
        const evaluator = new CiFailureEvaluator(fetcher);

        const outcome = await evaluator.evaluate(makeTrigger({ test: 'pending' }));

        expect(outcome.fire).toBe(true);
    });

    it('does NOT re-fire on failure → failure for the same check', async () => {
        const fetcher = queuedFetcher([openWith([{ id: 'build', name: 'build', status: 'failure' }])]);
        const evaluator = new CiFailureEvaluator(fetcher);

        const outcome = await evaluator.evaluate(makeTrigger({ build: 'failure' }));

        expect(outcome.fire).toBe(false);
        // State is refreshed (still failure) and tracked.
        expect(outcome.event.type === 'condition-monitor' && outcome.event.lastSeenChecks).toEqual({ build: 'failure' });
    });

    it('fires again when a newly-appeared check fails', async () => {
        // A new run/check id appears (lint) and is failing; build was already
        // failing and seen, so it alone would not re-fire.
        const fetcher = queuedFetcher([
            openWith([
                { id: 'build', name: 'build', status: 'failure' },
                { id: 'lint', name: 'lint', status: 'failure', detailsUrl: 'https://ci/lint' },
            ]),
        ]);
        const evaluator = new CiFailureEvaluator(fetcher);

        const outcome = await evaluator.evaluate(makeTrigger({ build: 'failure' }));

        expect(outcome.fire).toBe(true);
        // Prompt names every currently-failing check.
        expect(outcome.actionPrompt).toContain('build');
        expect(outcome.actionPrompt).toContain('lint');
        expect(outcome.actionPrompt).toContain('https://ci/lint');
    });

    it('re-fires when a check goes failure → success → failure (same id)', async () => {
        const evaluator = new CiFailureEvaluator(
            queuedFetcher([openWith([{ id: 'build', name: 'build', status: 'failure' }])]),
        );
        // Previously seen as success (recovered), now failing again → fire.
        const outcome = await evaluator.evaluate(makeTrigger({ build: 'success' }));
        expect(outcome.fire).toBe(true);
    });

    it('does NOT fire and keeps polling when currently green', async () => {
        const fetcher = queuedFetcher([
            openWith([
                { id: 'build', name: 'build', status: 'success' },
                { id: 'test', name: 'test', status: 'running' },
            ]),
        ]);
        const evaluator = new CiFailureEvaluator(fetcher);

        const outcome = await evaluator.evaluate(makeTrigger({ build: 'success' }));

        expect(outcome.fire).toBe(false);
        expect(outcome.autoDisarm).toBeUndefined();
        // Refreshed snapshot reflects the latest observed statuses.
        expect(outcome.event.type === 'condition-monitor' && outcome.event.lastSeenChecks).toEqual({
            build: 'success',
            test: 'running',
        });
    });

    it('requests auto-disarm when the PR is merged', async () => {
        const fetcher = queuedFetcher([
            { prStatus: 'merged', prNumber: '42', checks: [{ id: 'build', name: 'build', status: 'failure' }] },
        ]);
        const evaluator = new CiFailureEvaluator(fetcher);

        const outcome = await evaluator.evaluate(makeTrigger({ build: 'success' }));

        expect(outcome.fire).toBe(false);
        expect(outcome.autoDisarm).toEqual({ status: 'disarmed', reason: 'PR merged' });
        expect(outcome.settled).toEqual({ status: 'merged', prNumber: '42' });
    });

    it('requests auto-disarm when the PR is closed', async () => {
        const fetcher = queuedFetcher([
            { prStatus: 'closed', prNumber: '42', checks: [] },
        ]);
        const evaluator = new CiFailureEvaluator(fetcher);

        const outcome = await evaluator.evaluate(makeTrigger({}));

        expect(outcome.fire).toBe(false);
        expect(outcome.autoDisarm).toEqual({ status: 'disarmed', reason: 'PR closed' });
    });

    it('keeps polling (no disarm) while the PR is a draft', async () => {
        const fetcher = queuedFetcher([
            { prStatus: 'draft', prNumber: '42', checks: [{ id: 'build', name: 'build', status: 'success' }] },
        ]);
        const evaluator = new CiFailureEvaluator(fetcher);

        const outcome = await evaluator.evaluate(makeTrigger({}));

        expect(outcome.autoDisarm).toBeUndefined();
        expect(outcome.fire).toBe(false);
    });

    it('passes the workspace/origin/PR identifiers to the fetcher', async () => {
        const fetcher = queuedFetcher([openWith([])]);
        const evaluator = new CiFailureEvaluator(fetcher);

        await evaluator.evaluate(makeTrigger({}));

        expect(fetcher.calls[0]).toEqual({ workspaceId: 'ws_a', originId: 'origin_1', prId: '42' });
    });

    // ========================================================================
    // Retry limit (AC-05) — ≤MAX_CI_FIX_ATTEMPTS per head SHA, reset on new SHA.
    // ========================================================================
    describe('waiting for the rest of the run before repairing', () => {
        const atSha = (headSha: string, checks: CiPrChecksSnapshot['checks']): CiPrChecksSnapshot => ({
            prStatus: 'open', prNumber: '42', headSha, checks,
        });
        const firstFailure = atSha('h1', [
            { id: 'test1', name: 'coc-test (ubuntu, 1)', status: 'failure' },
            { id: 'smoke', name: 'docker-build-smoke', status: 'running' },
            { id: 'ci', name: 'ci', status: 'pending' },
        ]);
        const event = (outcome: { event: unknown }) => outcome.event as ConditionMonitorEvent;

        it('holds the repair while other checks of the head are still running', async () => {
            const evaluator = new CiFailureEvaluator(queuedFetcher([firstFailure]), undefined, { now: () => 1_000 });
            const outcome = await evaluator.evaluate(makeTrigger({}, {}, { attemptSha: 'h1' }));
            expect(outcome.fire).toBe(false);
            expect(event(outcome).ciFailureWaitSince).toBe(1_000);
            expect(event(outcome).repairStatus).toBe('CI failing; waiting for 2 running checks before repairing');
            // The failure stays new, so it still fires once the run settles.
            expect(event(outcome).lastSeenChecks).toEqual({});
            expect(event(outcome).attemptCount).toBe(0);
        });

        it('fires once no check is running, naming every failed and cancelled check', async () => {
            const settled = atSha('h1', [
                { id: 'test1', name: 'coc-test (ubuntu, 1)', status: 'failure' },
                { id: 'smoke', name: 'docker-build-smoke', status: 'failure' },
                { id: 'ci', name: 'ci', status: 'failure' },
                { id: 'test2', name: 'coc-test (ubuntu, 2)', status: 'cancelled' },
                { id: 'lint', name: 'lint', status: 'success' },
            ]);
            const evaluator = new CiFailureEvaluator(queuedFetcher([firstFailure, settled]), undefined, { now: () => 1_000 });
            const waiting = await evaluator.evaluate(makeTrigger({}, {}, { attemptSha: 'h1' }));
            const outcome = await evaluator.evaluate(makeTrigger({}, {}, event(waiting)));
            expect(outcome.fire).toBe(true);
            expect(outcome.prAutoFix?.failingChecks).toBe(3);
            expect(event(outcome).ciFailureWaitSince).toBeUndefined();
            expect(event(outcome).attemptCount).toBe(1);
            expect(outcome.actionPrompt).toContain('Failing checks (3):\n- coc-test (ubuntu, 1)\n- docker-build-smoke\n- ci');
            expect(outcome.actionPrompt).toMatch(/Cancelled checks[^\n]*\n- coc-test \(ubuntu, 2\)/);
            expect(outcome.actionPrompt).not.toContain('Still running');
        });

        it('fires anyway after the wait cap, listing the checks still running', async () => {
            let now = 1_000;
            const evaluator = new CiFailureEvaluator(queuedFetcher([firstFailure]), undefined, { now: () => now });
            const waiting = await evaluator.evaluate(makeTrigger({}, {}, { attemptSha: 'h1' }));
            now += CI_FAILURE_SETTLE_MAX_WAIT_MS - 1;
            const stillWaiting = await evaluator.evaluate(makeTrigger({}, {}, event(waiting)));
            expect(stillWaiting.fire).toBe(false);
            expect(event(stillWaiting).ciFailureWaitSince).toBe(1_000);
            now += 1;
            const outcome = await evaluator.evaluate(makeTrigger({}, {}, event(stillWaiting)));
            expect(outcome.fire).toBe(true);
            expect(outcome.actionPrompt).toMatch(/Still running[^\n]*\n- docker-build-smoke\n- ci/);
        });

        it('restarts the wait on a new head commit', async () => {
            const evaluator = new CiFailureEvaluator(queuedFetcher([{ ...firstFailure, headSha: 'h2' }]), undefined, {
                now: () => 1_000 + CI_FAILURE_SETTLE_MAX_WAIT_MS * 2,
            });
            const outcome = await evaluator.evaluate(makeTrigger({}, {}, { attemptSha: 'h1', ciFailureWaitSince: 1_000 }));
            expect(outcome.fire).toBe(false);
            expect(event(outcome).ciFailureWaitSince).toBe(1_000 + CI_FAILURE_SETTLE_MAX_WAIT_MS * 2);
        });

        it('does not wait when the repair was asked for by hand', async () => {
            const evaluator = new CiFailureEvaluator(queuedFetcher([firstFailure]));
            const outcome = await evaluator.evaluate(makeTrigger({}, {}, { attemptSha: 'h1' }), { manualCi: true });
            expect(outcome.fire).toBe(true);
            expect(outcome.actionPrompt).toContain('Still running');
        });
    });

    describe('retry limit (AC-05)', () => {
        it('records the head SHA and increments the attempt count on fire', async () => {
            const evaluator = new CiFailureEvaluator(queuedFetcher([failingAtSha('sha1')]));

            const outcome = await evaluator.evaluate(
                makeTrigger({ build: 'success' }, {}, { attemptSha: 'sha1', attemptCount: 0 }),
            );

            expect(outcome.fire).toBe(true);
            const ev = outcome.event as ConditionMonitorEvent;
            expect(ev.attemptSha).toBe('sha1');
            expect(ev.attemptCount).toBe(1);
        });

        it('withholds the fix and signals retryLimitReached once the cap is hit for the SHA', async () => {
            const evaluator = new CiFailureEvaluator(queuedFetcher([failingAtSha('sha1')]));

            const outcome = await evaluator.evaluate(
                makeTrigger(
                    { build: 'success' },
                    {},
                    { attemptSha: 'sha1', attemptCount: MAX_CI_FIX_ATTEMPTS, attemptNotified: false },
                ),
            );

            expect(outcome.fire).toBe(false);
            expect(outcome.retryLimitReached).toBe(true);
            const ev = outcome.event as ConditionMonitorEvent;
            // The count is NOT advanced past the cap, and the notice is marked sent.
            expect(ev.attemptCount).toBe(MAX_CI_FIX_ATTEMPTS);
            expect(ev.attemptNotified).toBe(true);
        });

        it('does not re-notify on subsequent capped polls for the same SHA', async () => {
            const evaluator = new CiFailureEvaluator(queuedFetcher([failingAtSha('sha1')]));

            const outcome = await evaluator.evaluate(
                makeTrigger(
                    { build: 'success' },
                    {},
                    { attemptSha: 'sha1', attemptCount: MAX_CI_FIX_ATTEMPTS, attemptNotified: true },
                ),
            );

            expect(outcome.fire).toBe(false);
            expect(outcome.retryLimitReached).toBeFalsy();
        });

        it('resets the counter and fires again when a new commit changes the head SHA', async () => {
            const evaluator = new CiFailureEvaluator(queuedFetcher([failingAtSha('sha2')]));

            const outcome = await evaluator.evaluate(
                makeTrigger(
                    { build: 'success' },
                    {},
                    { attemptSha: 'sha1', attemptCount: MAX_CI_FIX_ATTEMPTS, attemptNotified: true },
                ),
            );

            expect(outcome.fire).toBe(true);
            const ev = outcome.event as ConditionMonitorEvent;
            expect(ev.attemptSha).toBe('sha2');
            expect(ev.attemptCount).toBe(1);
            expect(ev.attemptNotified).toBe(false);
        });

        it('still caps when the snapshot omits a head SHA (stable empty-string key)', async () => {
            const evaluator = new CiFailureEvaluator(
                queuedFetcher([openWith([{ id: 'build', name: 'build', status: 'failure' }])]),
            );

            const outcome = await evaluator.evaluate(
                makeTrigger(
                    { build: 'success' },
                    {},
                    { attemptSha: '', attemptCount: MAX_CI_FIX_ATTEMPTS, attemptNotified: false },
                ),
            );

            expect(outcome.fire).toBe(false);
            expect(outcome.retryLimitReached).toBe(true);
        });

        it('allows ten CI repairs on one head and blocks the eleventh', async () => {
            const evaluator = new CiFailureEvaluator(
                queuedFetcher(Array.from({ length: 11 }, () => failingAtSha('sha1'))),
            );
            let event: Partial<ConditionMonitorEvent> = { attemptSha: 'sha1', attemptCount: 0 };

            // Re-detect failure on the same head and persist each returned counter.
            for (let attempt = 1; attempt <= 10; attempt++) {
                const outcome = await evaluator.evaluate(makeTrigger({ build: 'success' }, {}, event));
                expect(outcome.fire).toBe(true);
                expect((outcome.event as ConditionMonitorEvent).attemptCount).toBe(attempt);
                event = { ...outcome.event as ConditionMonitorEvent, lastSeenChecks: { build: 'success' } };
            }

            const capped = await evaluator.evaluate(makeTrigger({ build: 'success' }, {}, event));
            expect(capped.fire).toBe(false);
            expect(capped.retryLimitReached).toBe(true);
            expect((capped.event as ConditionMonitorEvent).attemptCount).toBe(10);
        });
    });

    describe('waking the thread again after a repair turn ends', () => {
        it('ignores a failing run of an old commit, then fires again for a failure on a newer commit', async () => {
            const onHead = (head: string, checksHead: string): CiPrChecksSnapshot =>
                ({ ...failingAtSha(head), checksHeadSha: checksHead });
            const evaluator = new CiFailureEvaluator(queuedFetcher([
                onHead('sha1', 'sha1'),
                onHead('sha2', 'sha1'),
                onHead('sha2', 'sha2'),
            ]));

            const first = await evaluator.evaluate(makeTrigger({ build: 'success' }));
            expect(first.fire).toBe(true);
            expect(first.actionPrompt).toContain('Never run `gh run rerun`');
            const afterFirst = first.event as ConditionMonitorEvent;
            expect(afterFirst).toMatchObject({ attemptSha: 'sha1', attemptCount: 1 });

            // The turn pushed sha2; the provider still shows the old commit's failed run.
            const stale = await evaluator.evaluate(makeTrigger(afterFirst.lastSeenChecks, {}, afterFirst));
            expect(stale.fire).toBe(false);
            expect((stale.event as ConditionMonitorEvent).repairStatus).toBe('Waiting for fresh current-head CI');

            // The run of sha2 fails: a new failure on a newer commit wakes the thread, with a fresh count.
            const second = await evaluator.evaluate(makeTrigger(
                (stale.event as ConditionMonitorEvent).lastSeenChecks, {}, stale.event as ConditionMonitorEvent));
            expect(second.fire).toBe(true);
            expect(second.repairKind).toBe('ci');
            expect(second.event).toMatchObject({ attemptSha: 'sha2', attemptCount: 1 });
        });
    });

    // ========================================================================
    // Log excerpt injection (AC-02) — an optional injected log fetcher pre-fills
    // a truncated excerpt into the fired prompt, best-effort.
    // ========================================================================
    describe('log excerpt injection (AC-02)', () => {
        it('threads the injected log excerpt into the fired prompt as a fenced block', async () => {
            const logCalls: Array<{ workspaceId: string; originId: string; prId: string; failingChecks: unknown[] }> = [];
            const logFetcher = async (args: { workspaceId: string; originId: string; prId: string; failingChecks: unknown[] }) => {
                logCalls.push(args);
                return 'Error: build failed\n  at line 12';
            };
            const evaluator = new CiFailureEvaluator(
                queuedFetcher([openWith([{ id: 'build', name: 'build', status: 'failure' }])]),
                logFetcher,
            );

            const outcome = await evaluator.evaluate(makeTrigger({ build: 'success' }));

            expect(outcome.fire).toBe(true);
            expect(outcome.actionPrompt).toContain('Recent failure log excerpt');
            expect(outcome.actionPrompt).toContain('Error: build failed');
            // the fetcher receives the scope + the currently-failing checks
            expect(logCalls).toHaveLength(1);
            expect(logCalls[0].workspaceId).toBe('ws_a');
            expect(logCalls[0].originId).toBe('origin_1');
            expect(logCalls[0].prId).toBe('42');
            expect(logCalls[0].failingChecks).toHaveLength(1);
        });

        it('fires without an excerpt when the log fetcher rejects (never blocks the fix)', async () => {
            const logFetcher = async () => { throw new Error('gh exploded'); };
            const evaluator = new CiFailureEvaluator(
                queuedFetcher([openWith([{ id: 'build', name: 'build', status: 'failure', detailsUrl: 'https://ci/build' }])]),
                logFetcher,
            );

            const outcome = await evaluator.evaluate(makeTrigger({ build: 'success' }));

            expect(outcome.fire).toBe(true);
            expect(outcome.actionPrompt).toContain('https://ci/build');
            expect(outcome.actionPrompt).not.toContain('Recent failure log excerpt');
        });

        it('fires without an excerpt when the fetcher returns undefined', async () => {
            const evaluator = new CiFailureEvaluator(
                queuedFetcher([openWith([{ id: 'build', name: 'build', status: 'failure' }])]),
                async () => undefined,
            );

            const outcome = await evaluator.evaluate(makeTrigger({ build: 'success' }));

            expect(outcome.fire).toBe(true);
            expect(outcome.actionPrompt).not.toContain('Recent failure log excerpt');
        });

        it('does not invoke the log fetcher when no fix fires', async () => {
            let called = false;
            const evaluator = new CiFailureEvaluator(
                queuedFetcher([openWith([{ id: 'build', name: 'build', status: 'success' }])]),
                async () => { called = true; return 'x'; },
            );

            const outcome = await evaluator.evaluate(makeTrigger({ build: 'success' }));

            expect(outcome.fire).toBe(false);
            expect(called).toBe(false);
        });
    });

    // ========================================================================
    // CI infrastructure failures: CoC re-runs them itself when they are the
    // head's only failures, bounded per run and per head.
    // ========================================================================
    describe('CI infrastructure failures', () => {
        const url = (run: number, job: number) => `https://github.com/o/r/actions/runs/${run}/job/${job}`;
        const job = (name: string, run: number, jobId: number, infraReason?: string, attempt = 1): CiFailedJob => ({
            name, jobId: String(jobId), ...(infraReason ? { infraReason } : {}),
            run: { host: 'github.com', owner: 'o', repo: 'r', runId: String(run), attempt, completed: true },
        });
        const failingHead = (checks: Array<[string, number, number]>, headSha = 'sha1'): CiPrChecksSnapshot => ({
            prStatus: 'open', prNumber: '42', headSha, headRef: 'feature',
            checks: checks.map(([id, run, jobId]) => ({ id, name: id, status: 'failure' as const, detailsUrl: url(run, jobId) })),
        });
        const recordingRerunner = (result = true) => {
            const calls: Array<Parameters<CiInfraRerunner>[0]> = [];
            const fn: CiInfraRerunner = async args => { calls.push(args); return result; };
            return Object.assign(fn, { calls });
        };

        it('re-runs the failed jobs itself when every failure is infra, without waking the thread', async () => {
            const rerunner = recordingRerunner();
            const evaluator = new CiFailureEvaluator(
                queuedFetcher([failingHead([['rust', 100, 1], ['docker', 100, 2]])]),
                async () => ({ excerpt: 'x', jobs: [job('rust', 100, 1, 'registry limit'), job('docker', 100, 2, 'registry limit')] }),
                { rerunner },
            );
            const outcome = await evaluator.evaluate(makeTrigger({ rust: 'running', docker: 'running' }));

            expect(outcome.fire).toBe(false);
            expect(outcome.changed).toBe(true);
            expect(rerunner.calls).toHaveLength(1);
            expect(rerunner.calls[0]).toMatchObject({ workspaceId: 'ws_a', originId: 'origin_1', prId: '42', run: { runId: '100' } });
            const event = outcome.event as ConditionMonitorEvent;
            expect(event.repairStatus).toBe('Re-ran 2 jobs that failed on CI infrastructure (registry limit)');
            expect(event.infraReruns).toMatchObject({ sha: 'sha1', runs: { 'github.com/o/r/100': 1 } });
            expect(event.attemptCount).toBe(0);
            // The failures are now seen: a stale poll of the same check runs does not act again.
            expect(event.lastSeenChecks).toEqual({ rust: 'failure', docker: 'failure' });
        });

        it('wakes the thread once the re-run failed on infra again, telling it to report the blocker', async () => {
            const rerunner = recordingRerunner();
            const evaluator = new CiFailureEvaluator(
                queuedFetcher([failingHead([['rust-2', 100, 11]])]),
                async () => ({ jobs: [job('rust', 100, 11, 'registry limit', 2)] }),
                { rerunner },
            );
            const outcome = await evaluator.evaluate(makeTrigger({}, {}, {
                attemptSha: 'sha1', infraReruns: { sha: 'sha1', runs: { 'github.com/o/r/100': 1 }, note: 'n' },
            }));

            expect(rerunner.calls).toHaveLength(0);
            expect(outcome.fire).toBe(true);
            expect(outcome.actionPrompt).toContain('CoC already re-ran the failed jobs once automatically');
            expect(outcome.actionPrompt).toContain('Post ONE comment on PR #42');
            expect(outcome.actionPrompt).toContain('- rust (registry limit)');
            expect(outcome.actionPrompt).toContain('rust-2 (CI infrastructure failure: registry limit)');
        });

        it('waits, without waking the thread, while the provider still reports the attempt it re-ran', async () => {
            const rerunner = recordingRerunner();
            const evaluator = new CiFailureEvaluator(
                queuedFetcher([failingHead([['rust', 100, 1]])]),
                async () => ({ jobs: [job('rust', 100, 1, 'registry limit', 1)] }),
                { rerunner },
            );
            const outcome = await evaluator.evaluate(makeTrigger({ rust: 'running' }, {}, {
                attemptSha: 'sha1', infraReruns: { sha: 'sha1', runs: { 'github.com/o/r/100': 1 } },
            }));
            expect(outcome.fire).toBe(false);
            expect(rerunner.calls).toHaveLength(0);
            // The failure stays new, so the next poll looks again.
            expect((outcome.event as ConditionMonitorEvent).lastSeenChecks).toEqual({ rust: 'running' });
        });

        it(`re-runs at most ${MAX_INFRA_RERUNS_PER_HEAD} runs per head`, async () => {
            const rerunner = recordingRerunner();
            const evaluator = new CiFailureEvaluator(
                queuedFetcher([failingHead([['c', 300, 3]])]),
                async () => ({ jobs: [job('c', 300, 3, 'runner lost')] }),
                { rerunner },
            );
            const outcome = await evaluator.evaluate(makeTrigger({}, {}, {
                attemptSha: 'sha1', infraReruns: { sha: 'sha1', runs: { 'github.com/o/r/100': 1, 'github.com/o/r/200': 1 } },
            }));
            expect(rerunner.calls).toHaveLength(0);
            expect(outcome.fire).toBe(true);
            expect(outcome.actionPrompt).toContain('CoC already re-ran');
        });

        it('forgets the rerun record on a new head', async () => {
            const rerunner = recordingRerunner();
            const evaluator = new CiFailureEvaluator(
                queuedFetcher([failingHead([['rust', 100, 1]], 'sha2')]),
                async () => ({ jobs: [job('rust', 100, 1, 'network timeout')] }),
                { rerunner },
            );
            const outcome = await evaluator.evaluate(makeTrigger({}, {}, {
                attemptSha: 'sha1', infraReruns: { sha: 'sha1', runs: { 'github.com/o/r/100': 1 } },
            }));
            expect(outcome.fire).toBe(false);
            expect(rerunner.calls).toHaveLength(1);
            expect((outcome.event as ConditionMonitorEvent).infraReruns).toMatchObject({ sha: 'sha2', runs: { 'github.com/o/r/100': 1 } });
        });

        it('wakes the thread for mixed failures, marking the infra ones, and re-runs nothing', async () => {
            const rerunner = recordingRerunner();
            const evaluator = new CiFailureEvaluator(
                queuedFetcher([failingHead([['rust', 100, 1], ['test', 100, 2]])]),
                async () => ({ excerpt: 'FAIL a.test.ts', jobs: [job('rust', 100, 1, 'registry limit'), job('test', 100, 2)] }),
                { rerunner },
            );
            const outcome = await evaluator.evaluate(makeTrigger({ rust: 'running', test: 'running' }));

            expect(rerunner.calls).toHaveLength(0);
            expect(outcome.fire).toBe(true);
            expect(outcome.event).toMatchObject({ attemptCount: 1 });
            const prompt = outcome.actionPrompt as string;
            expect(prompt).toContain('CoC classified these failed jobs as CI infrastructure failures');
            expect(prompt).toContain('- rust (registry limit)');
            expect(prompt).toContain('your push starts a new CI run. Fix the other failing checks.');
            expect(prompt).toContain('rust (CI infrastructure failure: registry limit)');
            expect(prompt).not.toContain('test (CI infrastructure failure');
            // The section follows the summary line.
            expect(prompt.indexOf('CoC classified')).toBeLessThan(prompt.indexOf('Failing checks ('));
        });

        it('treats a failing check it cannot match to a classified job as real', async () => {
            const rerunner = recordingRerunner();
            const evaluator = new CiFailureEvaluator(
                queuedFetcher([{ ...failingHead([['rust', 100, 1]]), checks: [
                    { id: 'rust', name: 'rust', status: 'failure', detailsUrl: url(100, 1) },
                    { id: 'status-9', name: 'external/ci', status: 'failure' },
                ] }]),
                async () => ({ jobs: [job('rust', 100, 1, 'registry limit')] }),
                { rerunner },
            );
            const outcome = await evaluator.evaluate(makeTrigger({}));
            expect(rerunner.calls).toHaveLength(0);
            expect(outcome.fire).toBe(true);
            expect(outcome.actionPrompt).toContain('CoC classified these failed jobs');
        });

        it('asks the thread to re-run once when CoC cannot (refused, run not complete, or no rerunner)', async () => {
            for (const [rerunner, completed] of [[recordingRerunner(false), true], [recordingRerunner(), false], [undefined, true]] as const) {
                const infraJob = { ...job('rust', 100, 1, 'container pull'), run: { ...job('rust', 100, 1).run, completed } };
                const evaluator = new CiFailureEvaluator(
                    queuedFetcher([failingHead([['rust', 100, 1]])]),
                    async () => ({ jobs: [infraJob] }),
                    rerunner ? { rerunner } : {},
                );
                const outcome = await evaluator.evaluate(makeTrigger({}));
                expect(outcome.fire).toBe(true);
                expect(outcome.actionPrompt).toContain('CoC could not re-run it automatically');
                expect(outcome.actionPrompt).toContain('`gh run rerun <run-id> --failed`');
                expect((outcome.event as ConditionMonitorEvent).infraReruns).toBeUndefined();
            }
        });

        it('records a run that was re-run even when another run was refused', async () => {
            const rerunner: CiInfraRerunner = async ({ run }) => run.runId === '100';
            const evaluator = new CiFailureEvaluator(
                queuedFetcher([failingHead([['a', 100, 1], ['b', 200, 2]])]),
                async () => ({ jobs: [job('a', 100, 1, 'runner lost'), job('b', 200, 2, 'runner lost')] }),
                { rerunner },
            );
            const outcome = await evaluator.evaluate(makeTrigger({}));
            expect(outcome.fire).toBe(true);
            expect(outcome.actionPrompt).toContain('CoC could not re-run it automatically');
            expect((outcome.event as ConditionMonitorEvent).infraReruns?.runs).toEqual({ 'github.com/o/r/100': 1 });
        });

        it('never re-runs on a manual "Fix now"; the thread gets the infra marks', async () => {
            const rerunner = recordingRerunner();
            const evaluator = new CiFailureEvaluator(
                queuedFetcher([failingHead([['rust', 100, 1]])]),
                async () => ({ jobs: [job('rust', 100, 1, 'registry limit')] }),
                { rerunner },
            );
            const outcome = await evaluator.evaluate(makeTrigger({ rust: 'failure' }, {}, { attemptSha: 'sha1' }), { manualCi: true });
            expect(rerunner.calls).toHaveLength(0);
            expect(outcome.fire).toBe(true);
            expect(outcome.actionPrompt).toContain('rust (CI infrastructure failure: registry limit)');
        });

        it('shows the rerun note while the re-run CI runs under conflict-aware monitoring', async () => {
            const evaluator = new CiFailureEvaluator(queuedFetcher([{
                prStatus: 'open', prNumber: 42, headSha: 'sha1', checksHeadSha: 'sha1', headRef: 'feature',
                mergeability: { state: 'mergeable' }, checks: [{ id: 'rust-2', name: 'rust', status: 'running' }],
            }]));
            const outcome = await evaluator.evaluate(makeTrigger({}, {}, {
                repairScope: 'ci-and-conflicts', attemptSha: 'sha1',
                infraReruns: { sha: 'sha1', runs: { 'github.com/o/r/100': 1 }, note: 'Re-ran 1 job that failed on CI infrastructure (runner lost)' },
            }));
            expect((outcome.event as ConditionMonitorEvent).repairStatus)
                .toBe('Re-ran 1 job that failed on CI infrastructure (runner lost); waiting for CI');
        });
    });
});

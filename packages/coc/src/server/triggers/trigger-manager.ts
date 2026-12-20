/**
 * Owns the per-trigger lifecycle of the generic `event → action` framework:
 *  - Arms/disarms `trigger:<id>` jobs on the shared `BackgroundScheduler`.
 *  - On each tick, evaluates the trigger's event through a pluggable
 *    `EventEvaluator` (resolved by event type/monitor) and decides whether to
 *    fire the action.
 *  - Fires the action through a pluggable `ActionExecutor` (which reuses the
 *    `TaskQueueManager` / `FollowUpExecutor` follow-up path).
 *  - Hands fires of bound one-shot triggers (Sentinel To-do PR-merge wake
 *    rules) to an injected `OneShotFirer` instead of the action executor.
 *  - Enforces one-in-flight-fix-at-a-time suppression, TTL expiry, and
 *    evaluator-requested auto-disarm (e.g. PR merged/closed).
 *  - Re-arms active triggers from persisted `nextTickAt` on server startup.
 *
 * The manager is intentionally generic: it knows nothing about CI checks or
 * follow-up delivery specifics. Those live in the injected evaluator/executor.
 */

import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import type { PrAutoFixSource } from '@plusplusoneplusplus/forge';
import { createHash, randomUUID } from 'crypto';
import type { BackgroundScheduler } from '../schedule/background-scheduler';
import { PeriodicEntryScheduler } from '../schedule/periodic-entry-scheduler';
import type { TriggerStore } from './trigger-store';
import type {
    Trigger,
    TriggerAction,
    TriggerEvent,
    TriggerChangeEvent,
    TriggerOutcome,
    TriggerStatus,
} from './trigger-types';
import { DEFAULT_CI_POLL_INTERVAL_MS, MAX_CONFLICT_FIX_TOTAL, isTriggerExpired } from './trigger-types';
import { getPrMergedPollDelay } from './pr-merged-evaluator';

// ============================================================================
// Pluggable interfaces
// ============================================================================

/**
 * Result of evaluating a trigger's event on a tick.
 */
export interface EvaluationOutcome {
    /** Whether the action should fire now. */
    fire: boolean;
    /**
     * Updated event state to persist (e.g. refreshed `lastSeenChecks`). When
     * the manager suppresses a fire (in-flight), it deliberately does NOT
     * persist this so the pending transition is re-detected later.
     */
    event: TriggerEvent;
    /**
     * If set, the trigger should terminally stop with this status/reason
     * (e.g. PR merged/closed → `disarmed`). No further ticks are scheduled.
     */
    autoDisarm?: {
        status: Extract<TriggerStatus, 'disarmed' | 'expired'>;
        reason: string;
        /** Terminal one-shot result recorded with the stop (e.g. `closed-unmerged`). */
        outcome?: TriggerOutcome;
    };
    /**
     * Optional prompt override for the action (e.g. a message naming the
     * failing checks). Falls back to `trigger.action.prompt` when absent.
     */
    actionPrompt?: string;
    repairKind?: 'ci' | 'conflict';
    /** Marks the repair turn so the owner chat shows a short row, not the prompt. */
    prAutoFix?: PrAutoFixSource;
    /**
     * Set by an evaluator when a fire was withheld because the per-head-SHA
     * retry cap was reached (AC-05, {@link MAX_CI_FIX_ATTEMPTS}). The manager
     * surfaces this once as a human-facing notice (log + `trigger-updated`
     * change event). Cleared automatically once a new commit resets the count.
     */
    retryLimitReached?: boolean;
    /**
     * A one-time note for the owner thread (e.g. conflict repair gave up). The
     * manager delivers it through {@link TriggerManagerDeps.notify} and records
     * `conflictNoticeKey` once it lands; until then each tick asks again.
     */
    notice?: { key: string; text: string };
    /**
     * A conflict the owner thread does not know about yet. The manager steers
     * `text` into the owner's running turn (once per `key`) so a long turn
     * learns its PR cannot merge before it ends; an idle owner is left to the
     * normal repair turn.
     */
    headsUp?: { key: string; text: string };
    /** Set with `autoDisarm` when the watched PR merged or closed. */
    settled?: { status: 'merged' | 'closed'; prNumber: string };
    /**
     * The persisted event changed in a way watchers should see (e.g. a merge
     * watch entered or left its read-error state); emits `trigger-updated`.
     */
    changed?: boolean;
}

export interface EvaluationOptions {
    manualCi?: boolean;
    refreshOutcome?: boolean;
}

/** Evaluates a trigger's event each tick. One per event kind. */
export interface EventEvaluator {
    evaluate(trigger: Trigger, options?: EvaluationOptions): Promise<EvaluationOutcome>;
}

/**
 * Delivers a trigger's action. The default implementation enqueues a follow-up
 * via the `TaskQueueManager`; completion is reported back asynchronously
 * through {@link TriggerManager.onActionComplete}.
 */
export interface ActionExecutor {
    execute(trigger: Trigger, action: TriggerAction, prompt: string, prAutoFix?: PrAutoFixSource): Promise<void>;
}

export type TriggerEventEmit = (event: TriggerChangeEvent) => void;

export interface TriggerManagerDeps {
    store: TriggerStore;
    /** Shared background scheduler; trigger ticks are `trigger:<id>` jobs. */
    scheduler: BackgroundScheduler;
    /** Resolve the evaluator for a given event (by type/monitor). */
    resolveEvaluator: (event: TriggerEvent) => EventEvaluator | undefined;
    actionExecutor: ActionExecutor;
    emit?: TriggerEventEmit;
    /**
     * Post a display-only note in the trigger's owner chat, once per receipt.
     * Resolves true when delivered, false when deferred (chat busy).
     */
    notify?: (trigger: Trigger, receiptId: string, text: string) => Promise<boolean>;
    /**
     * Read a ci-failure trigger's PR state and head now. Lets a fix request that
     * waited (buffered behind a running turn) be dropped when it no longer
     * applies. Absent: waiting requests are always delivered.
     */
    readPrHead?: (trigger: Trigger) => Promise<{ prStatus: string; headSha?: string }>;
    /**
     * Steer `text` into the owner chat's running turn, once per receipt.
     * Resolves true when the running turn took it (or already had it), false
     * when no turn is running or it could not join.
     */
    steer?: (trigger: Trigger, receiptId: string, text: string) => Promise<boolean>;
    /**
     * The PR of a ci-failure monitor merged or closed. Lets the owner thread
     * continue now instead of at its own next poll. Best effort.
     */
    onPrSettled?: (trigger: Trigger, settled: { status: 'merged' | 'closed'; prNumber: string }) => Promise<void> | void;
    /** Clock injection for deterministic tests. Defaults to `Date.now`. */
    now?: () => number;
}

// ============================================================================
// TriggerManager
// ============================================================================

export class TriggerManager {
    private readonly deps: TriggerManagerDeps;
    private readonly now: () => number;
    private stopped = false;
    private readonly ticking = new Set<string>();

    /** Shared timer-arming lifecycle kernel (delay/overdue/reschedule/shutdown). */
    private readonly scheduler: PeriodicEntryScheduler<Trigger>;

    constructor(deps: TriggerManagerDeps) {
        this.deps = deps;
        this.now = deps.now ?? Date.now;
        this.scheduler = new PeriodicEntryScheduler<Trigger>({
            scheduler: deps.scheduler,
            idPrefix: 'trigger:',
            getFallbackIntervalMs: trigger => getPollInterval(trigger.event),
            isActive: trigger => this.eventAllowed(trigger) && (trigger.status === 'active' || hasPendingRepair(trigger)),
            persist: trigger => this.deps.store.update(trigger),
            onTick: id => { void this.onTick(id); },
            logLabel: 'TriggerManager',
            now: this.now,
        });
    }

    // ========================================================================
    // Public API
    // ========================================================================

    /**
     * Arm timers for all active triggers. Called once at server startup after
     * triggers are loaded from the DB.
     */
    armAll(): void {
        this.scheduler.armAll(this.deps.store.getAll().filter(trigger =>
            this.eventAllowed(trigger) && (trigger.status === 'active' || hasPendingRepair(trigger))));
    }

    /** Sentinel-bound and date/time rules were removed; stored ones stay inert. */
    private eventAllowed(trigger: Trigger): boolean {
        return trigger.event.type !== 'date-time' && !trigger.binding;
    }

    /**
     * Arm the timer for a single trigger. Computes the delay from `nextTickAt`
     * (or falls back to the event's poll cadence from now).
     */
    arm(trigger: Trigger): void {
        if (this.stopped) return;
        this.scheduler.arm(trigger);
    }

    /** Cancel the timer without mutating persisted state. */
    disarm(triggerId: string): void {
        this.scheduler.disarm(triggerId);
    }

    /**
     * Disarm all active trigger timers during shutdown without mutating
     * persisted state. Active triggers re-arm on the next startup.
     */
    shutdownAll(): void {
        this.stopped = true;
        this.scheduler.shutdownAll();
    }

    /**
     * Report that an in-flight action finished (success or failure). Clears the
     * suppression guard so the next failing transition can fire again — subject
     * to the per-head-SHA retry cap enforced by the CI-failure evaluator
     * ({@link MAX_CI_FIX_ATTEMPTS}). The trigger keeps polling either way.
     */
    onActionComplete(triggerId: string, _success: boolean, deliveryId?: string): void {
        const trigger = this.deps.store.getById(triggerId);
        if (!trigger) return;
        if (!trigger.inFlight) return;
        if (trigger.event.monitor === 'ci-failure' && trigger.event.repairDelivery
            && trigger.event.repairDelivery.id !== deliveryId) return;
        trigger.inFlight = false;
        trigger.revision += 1;
        if (trigger.event.monitor === 'ci-failure') {
            trigger.event.repairDelivery = undefined;
            trigger.event.repairStatus = _success
                ? 'Repair completed; waiting for the provider head and fresh CI'
                : 'Repair failed or resolution is ambiguous; human action required';
            if (!_success && trigger.event.conflictAwaitingHead) {
                trigger.event.conflictBlocked = trigger.event.repairStatus;
            }
        }
        this.deps.store.update(trigger);
        this.emit({ type: 'trigger-updated', trigger });
    }

    /**
     * Why a CI fix request that is about to run no longer applies, or
     * undefined when it still does. Outdated: the PR merged or closed, its
     * monitor was turned off, or a newer commit was pushed after the failure
     * was seen (that push's CI is judged on its own). Read-only; a provider
     * read failure counts as still current, since dropping a real fix is worse
     * than running one late.
     */
    async findStaleRepairReason(triggerId: string, deliveryId: string): Promise<string | undefined> {
        const trigger = this.deps.store.getById(triggerId);
        if (!trigger || trigger.event.monitor !== 'ci-failure') return undefined;
        const receipt = trigger.event.repairDelivery;
        if (!receipt || receipt.id !== deliveryId) return undefined;
        if (trigger.status === 'disarmed') return 'the PR monitor is off';
        if (!this.deps.readPrHead) return undefined;
        let pr: { prStatus: string; headSha?: string };
        try {
            pr = await this.deps.readPrHead(trigger);
        } catch (err) {
            getLogger().debug(LogCategory.AI, `[TriggerManager] Could not re-check PR for ${triggerId}; delivering the fix request: ${err instanceof Error ? err.message : String(err)}`);
            return undefined;
        }
        if (pr.prStatus === 'merged' || pr.prStatus === 'closed') return `the PR is ${pr.prStatus}`;
        if (receipt.headSha && pr.headSha && pr.headSha !== receipt.headSha) {
            return `a newer commit ${pr.headSha.slice(0, 7)} was pushed`;
        }
        return undefined;
    }

    /**
     * Drop an outdated fix request that never ran: clear the in-flight guard so
     * the monitor judges the current head on its next tick. No turn is created.
     */
    releaseStaleRepair(triggerId: string, deliveryId: string, reason: string): void {
        const trigger = this.deps.store.getById(triggerId);
        if (!trigger || trigger.event.monitor !== 'ci-failure' || trigger.event.repairDelivery?.id !== deliveryId) return;
        getLogger().info(LogCategory.AI, `[TriggerManager] Skipped an outdated CI fix request for ${triggerId}: ${reason}`);
        trigger.inFlight = false;
        trigger.revision += 1;
        trigger.event.repairDelivery = undefined;
        trigger.event.repairStatus = `Skipped an outdated fix request: ${reason}`;
        this.deps.store.update(trigger);
        this.emit({ type: 'trigger-updated', trigger });
    }

    // ========================================================================
    // Internal: tick handler
    // ========================================================================

    /** Manual CI repair uses exactly the same PR-qualified writer admission. */
    async repairNow(triggerId: string): Promise<void> {
        if (this.ticking.has(triggerId)) throw new Error('PR evaluation or repair admission is already in flight');
        await this.onTick(triggerId, true);
    }

    private async onTick(triggerId: string, manualCi = false): Promise<void> {
        if (this.ticking.has(triggerId)) return;
        this.ticking.add(triggerId);
        try {
            await this.evaluateTick(triggerId, manualCi);
        }
        finally {
            this.ticking.delete(triggerId);
        }
    }

    private async evaluateTick(triggerId: string, manualCi: boolean): Promise<void> {
        if (this.stopped) return;
        const logger = getLogger();
        const trigger = this.deps.store.getById(triggerId);
        if (!trigger) {
            logger.warn(LogCategory.AI, `[TriggerManager] Tick for unknown trigger ${triggerId}`);
            return;
        }
        if (!this.eventAllowed(trigger)) return;
        if (trigger.status !== 'active' && !(manualCi && trigger.status === 'paused') && !hasPendingRepair(trigger)) return;
        // TTL expiry → terminal auto-disarm.
        if (isTriggerExpired(trigger, this.now())) {
            this.terminate(trigger, 'expired', 'TTL exceeded');
            return;
        }

        const evaluator = this.deps.resolveEvaluator(trigger.event);
        if (!evaluator) {
            logger.warn(LogCategory.AI, `[TriggerManager] No evaluator for event type ${trigger.event.type}; rescheduling`);
            this.reschedule(trigger);
            return;
        }

        let outcome: EvaluationOutcome;
        try {
            outcome = await evaluator.evaluate(trigger, manualCi ? { manualCi: true } : undefined);
        } catch (err) {
            logger.warn(LogCategory.AI, `[TriggerManager] Evaluator error for ${triggerId}: ${err instanceof Error ? err.message : String(err)}`);
            const current = this.deps.store.getById(triggerId);
            if (current?.event.monitor === 'ci-failure') {
                current.event.repairStatus = 'Provider read failed; check authentication, permissions or provider availability';
                this.deps.store.update(current);
                this.emit({ type: 'trigger-updated', trigger: current });
            }
            if (current?.status === 'active') this.reschedule(current);
            if (manualCi) throw err;
            return;
        }

        // Re-read in case state changed during the async evaluate (e.g. the
        // in-flight action completed and cleared the guard).
        if (this.stopped) return;
        const current = this.deps.store.getById(triggerId);
        if (!current || (current.status !== 'active' && !(manualCi && current.status === 'paused') && !hasPendingRepair(current))) return;
        if (current.revision !== trigger.revision) {
            // Edited while evaluating (e.g. a new PR): the outcome is stale.
            this.reschedule(current);
            return;
        }
        if (!this.eventAllowed(current)) return;
        current.lastTickAt = new Date(this.now()).toISOString();

        // Evaluator-requested terminal auto-disarm (e.g. PR merged/closed).
        if (outcome.autoDisarm) {
            current.event = outcome.event;
            this.terminate(current, outcome.autoDisarm.status, outcome.autoDisarm.reason, outcome.autoDisarm.outcome);
            if (outcome.settled && current.event.monitor === 'ci-failure') await this.onPrSettled(current, outcome.settled);
            return;
        }

        if (outcome.headsUp && await this.steerHeadsUp(triggerId, outcome) && current.event.monitor === 'ci-failure') {
            // Later writes of `current` (delivery retries) must keep the key.
            current.event.conflictSteerKey = outcome.headsUp.key;
        }

        if (current.inFlight && current.event.monitor === 'ci-failure' && current.event.repairDelivery?.state === 'pending') {
            if (manualCi) throw new Error('A repair is already in flight for this PR');
            // A delivery retry for a head the PR has moved past is outdated.
            const receipt = current.event.repairDelivery;
            const seenHead = outcome.event.monitor === 'ci-failure' ? outcome.event.attemptSha : undefined;
            if (receipt.headSha && seenHead && seenHead !== receipt.headSha) {
                this.releaseStaleRepair(triggerId, receipt.id, `a newer commit ${seenHead.slice(0, 7)} was pushed`);
                this.reschedule(this.deps.store.getById(triggerId) ?? current);
                return;
            }
            await this.deliverRepair(current);
            this.reschedule(this.deps.store.getById(triggerId) ?? current);
            return;
        }
        if (current.inFlight && current.event.monitor === 'ci-failure' && current.event.repairDelivery?.state === 'blocked') {
            this.reschedule(current);
            return;
        }

        if (outcome.fire && !current.inFlight) {
            const prompt = outcome.actionPrompt ?? current.action.prompt;
            if (outcome.event.monitor === 'ci-failure') {
                outcome.event.repairDelivery = { id: randomUUID(), prompt, state: 'pending', attempts: 0,
                    ...(outcome.prAutoFix ? { prAutoFix: outcome.prAutoFix } : {}),
                    ...(outcome.event.attemptSha ? { headSha: outcome.event.attemptSha } : {}) };
            }
            let claimBlocker = 'Waiting for the existing PR repair writer';
            const claimed = this.deps.store.transaction(() => {
                const latest = this.deps.store.getById(triggerId);
                if (!latest || latest.inFlight || latest.status !== current.status
                    || latest.revision !== current.revision || latest.lastTickAt !== trigger.lastTickAt) return false;
                if (outcome.event.monitor === 'ci-failure') {
                    const event = outcome.event;
                    const peers = this.deps.store.getAll().filter(t => t.id !== triggerId
                        && t.event.monitor === 'ci-failure'
                        && ((event.prKey && t.event.prKey === event.prKey)
                            || (t.event.originId === event.originId && t.event.prId === event.prId)));
                    if (peers.some(t => t.inFlight)) return false;
                    if (outcome.repairKind === 'conflict' && event.conflictAttemptKey) {
                        const attemptKey = event.conflictAttemptKey;
                        const previousAttempt = peers.some(t => t.event.monitor === 'ci-failure'
                            && (t.event.conflictAttempts?.[attemptKey] ?? 0) > 0);
                        const total = [latest, ...peers].reduce((sum, t) => sum + (t.event.monitor === 'ci-failure'
                            ? Object.values(t.event.conflictAttempts ?? {}).reduce((count, n) => count + n, 0) : 0), 0);
                        if (previousAttempt || total >= MAX_CONFLICT_FIX_TOTAL) {
                            claimBlocker = previousAttempt
                                ? 'This PR/head/base conflict already has a repair attempt; inspect its owner chat'
                                : 'PR conflict repair budget exhausted across owner monitors; human action required';
                            return false;
                        }
                    }
                }
                latest.inFlight = true;
                latest.event = outcome.event;
                latest.lastTickAt = current.lastTickAt;
                this.deps.store.update(latest);
                return true;
            });
            if (!claimed) {
                const latest = this.deps.store.getById(triggerId);
                if (latest?.event.monitor === 'ci-failure') {
                    const changed = latest.event.repairStatus !== claimBlocker;
                    latest.event.repairStatus = claimBlocker;
                    this.reschedule(latest);
                    if (changed) this.emit({ type: 'trigger-updated', trigger: latest });
                }
                if (manualCi) throw new Error(`A repair writer already owns this PR: ${claimBlocker}`);
                return;
            }
            // Fire: advance state, set the suppression guard, reschedule, then
            // enqueue the action.
            current.inFlight = true;
            current.event = outcome.event;
            this.reschedule(current);
            this.emit({ type: 'trigger-fired', trigger: current });

            if (current.event.monitor === 'ci-failure') {
                await this.deliverRepair(current, manualCi);
                return;
            }
            try {
                await this.deps.actionExecutor.execute(current, current.action, prompt);
            } catch (err) {
                logger.error(LogCategory.AI, `[TriggerManager] Action execute failed for ${triggerId}: ${err instanceof Error ? err.message : String(err)}`);
                this.onActionComplete(triggerId, false);
                if (manualCi) throw err;
            }
            return;
        }

        if (outcome.fire && current.inFlight) {
            // Suppressed: a fix is already in flight. Deliberately do NOT
            // persist the advanced event state, so the pending failing
            // transition is re-detected once the in-flight fix completes.
            logger.debug(LogCategory.AI, `[TriggerManager] Suppressing fire for ${triggerId} (fix in flight)`);
            this.reschedule(current);
            if (manualCi) throw new Error('A repair is already in flight for this PR');
            return;
        }

        // No fire: track the latest observed state and keep polling.
        current.event = outcome.event;
        this.reschedule(current);

        // Surface a one-time human-facing notice when the per-head-SHA retry cap
        // is first reached (AC-05). The trigger stays armed so a new commit can
        // reset the cap and resume auto-fixing.
        if (outcome.retryLimitReached) {
            logger.warn(
                LogCategory.AI,
                `[TriggerManager] CI auto-fix retry limit reached for ${triggerId}; pausing auto-fixes until a new commit`,
            );
        }
        if (outcome.retryLimitReached || outcome.changed) {
            this.emit({ type: 'trigger-updated', trigger: current });
        }
        if (outcome.notice) await this.deliverNotice(triggerId, outcome.notice);
    }

    /**
     * Steer a conflict heads-up into the owner's running turn; records the key
     * once it landed so later ticks do not repeat it. True when it landed.
     * Never throws.
     */
    private async steerHeadsUp(triggerId: string, outcome: EvaluationOutcome): Promise<boolean> {
        const headsUp = outcome.headsUp;
        const trigger = this.deps.store.getById(triggerId);
        if (!headsUp || !this.deps.steer || trigger?.event.monitor !== 'ci-failure') return false;
        const receiptId = `pr-conflict-steer:${trigger.id}:${createHash('sha256').update(headsUp.key).digest('hex').slice(0, 16)}`;
        let steered = false;
        try {
            steered = await this.deps.steer(trigger, receiptId, headsUp.text);
        } catch (err) {
            getLogger().warn(LogCategory.AI, `[TriggerManager] Conflict heads-up for ${triggerId} failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (!steered) return false;
        getLogger().info(LogCategory.AI, `[TriggerManager] Steered a conflict heads-up into the running turn of ${trigger.action.processId} (${triggerId})`);
        if (outcome.event.monitor === 'ci-failure') outcome.event.conflictSteerKey = headsUp.key;
        const latest = this.deps.store.getById(triggerId);
        if (latest?.event.monitor === 'ci-failure' && latest.event.conflictSteerKey !== headsUp.key) {
            latest.event.conflictSteerKey = headsUp.key;
            this.deps.store.update(latest);
        }
        return true;
    }

    /**
     * The monitored PR merged or closed: tell the owner (so a thread waiting on
     * it continues now) and, after a merge, re-check the other monitored PRs of
     * the same origin soon, since their target branch probably moved.
     */
    private async onPrSettled(trigger: Trigger, settled: { status: 'merged' | 'closed'; prNumber: string }): Promise<void> {
        if (settled.status === 'merged' && trigger.event.monitor === 'ci-failure') {
            const originId = trigger.event.originId;
            const soon = this.now() + BASE_MOVED_RECHECK_MS;
            for (const sibling of this.deps.store.getAll()) {
                if (sibling.id === trigger.id || sibling.status !== 'active' || sibling.event.monitor !== 'ci-failure'
                    || sibling.event.originId !== originId || !this.eventAllowed(sibling)) continue;
                const due = sibling.nextTickAt ? Date.parse(sibling.nextTickAt) : NaN;
                if (!Number.isNaN(due) && due <= soon) continue;
                sibling.nextTickAt = new Date(soon).toISOString();
                this.deps.store.update(sibling);
                this.arm(sibling);
            }
        }
        if (!this.deps.onPrSettled) return;
        try {
            await this.deps.onPrSettled(trigger, settled);
        } catch (err) {
            getLogger().warn(LogCategory.AI, `[TriggerManager] PR ${settled.status} wake for ${trigger.id} failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    /** Deliver an evaluator's one-time owner-thread note; never throws. */
    private async deliverNotice(triggerId: string, notice: { key: string; text: string }): Promise<void> {
        const trigger = this.deps.store.getById(triggerId);
        if (!trigger || !this.deps.notify || trigger.event.monitor !== 'ci-failure') return;
        const receiptId = `pr-repair-notice:${trigger.id}:${createHash('sha256').update(notice.key).digest('hex').slice(0, 16)}`;
        try {
            if (!await this.deps.notify(trigger, receiptId, notice.text)) return;
        } catch (err) {
            getLogger().warn(LogCategory.AI, `[TriggerManager] Notice for ${triggerId} failed: ${err instanceof Error ? err.message : String(err)}`);
            return;
        }
        const latest = this.deps.store.getById(triggerId);
        if (latest?.event.monitor !== 'ci-failure') return;
        latest.event.conflictNoticeKey = notice.key;
        this.deps.store.update(latest);
        this.emit({ type: 'trigger-updated', trigger: latest });
    }

    // ========================================================================
    // Internal: state transitions
    // ========================================================================

    private async deliverRepair(trigger: Trigger, manual = false): Promise<void> {
        if (trigger.event.monitor !== 'ci-failure') return;
        const receipt = trigger.event.repairDelivery;
        if (!receipt || receipt.state !== 'pending' || (receipt.retryAt ?? 0) > this.now()) return;
        if (receipt.attempts >= 2) {
            receipt.state = 'blocked';
            trigger.event.repairStatus = 'Repair delivery exhausted or ambiguous; inspect the owner chat before retrying';
            this.deps.store.update(trigger);
            this.emit({ type: 'trigger-updated', trigger });
            return;
        }
        receipt.attempts += 1;
        this.deps.store.update(trigger);
        try {
            await this.deps.actionExecutor.execute(trigger, trigger.action, receipt.prompt, receipt.prAutoFix);
            const current = this.deps.store.getById(trigger.id);
            if (current?.event.monitor === 'ci-failure' && current.event.repairDelivery?.id === receipt.id) {
                current.event.repairDelivery.state = 'admitted';
                if (current.status === 'paused') {
                    this.disarm(current.id);
                    current.nextTickAt = null;
                }
                this.deps.store.update(current);
            }
        } catch (error) {
            const current = this.deps.store.getById(trigger.id);
            if (current?.event.monitor === 'ci-failure' && current.event.repairDelivery?.id === receipt.id) {
                const exhausted = receipt.attempts >= 2;
                current.event.repairDelivery.state = exhausted ? 'blocked' : 'pending';
                current.event.repairDelivery.retryAt = this.now() + 2 * current.event.pollIntervalMs;
                current.event.repairStatus = exhausted
                    ? 'Repair delivery exhausted or ambiguous; check owner chat and permissions before retrying'
                    : 'Repair delivery failed; backing off with the same durable receipt';
                this.deps.store.update(current);
                this.emit({ type: 'trigger-updated', trigger: current });
            }
            getLogger().error(LogCategory.AI, `[TriggerManager] Repair delivery failed for ${trigger.id}: ${String(error)}`);
            if (manual) throw error;
        }
    }

    /** Persist `nextTickAt` and (re)arm the timer at the event's poll cadence. */
    private reschedule(trigger: Trigger): void {
        if (!this.stopped && (trigger.status === 'active' || hasPendingRepair(trigger))) {
            this.scheduler.reschedule(trigger);
        }
        else this.deps.store.update(trigger);
    }

    /** Terminally stop a trigger (expired/disarmed) and cancel its timer. */
    private terminate(
        trigger: Trigger,
        status: Extract<TriggerStatus, 'disarmed' | 'expired'>,
        reason: string,
        outcome?: TriggerOutcome,
    ): void {
        getLogger().info(LogCategory.AI, `[TriggerManager] ${status} trigger ${trigger.id}: ${reason}`);
        this.disarm(trigger.id);
        trigger.status = status;
        trigger.nextTickAt = null;
        if (outcome) {
            trigger.outcome = outcome;
            trigger.outcomeReason = reason;
            trigger.revision += 1;
        }
        this.deps.store.update(trigger);
        this.emit({ type: status === 'expired' ? 'trigger-expired' : 'trigger-disarmed', trigger });
    }

    private emit(event: TriggerChangeEvent): void {
        if (!this.deps.emit) return;
        try {
            this.deps.emit(event);
        } catch {
            // Best-effort broadcast — never let a listener break the tick.
        }
    }
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * After a monitored PR merges, other monitored PRs of the same origin are
 * re-checked this soon (their base probably moved). Short enough to beat the
 * steady poll, long enough for the provider to recompute mergeability.
 */
export const BASE_MOVED_RECHECK_MS = 15_000;

/** Poll cadence for an event; merge watches back off after read errors. */
function getPollInterval(event: TriggerEvent): number {
    if (event.type === 'condition-monitor' && event.monitor === 'pr-merged') return getPrMergedPollDelay(event);
    if (event.type === 'condition-monitor') return event.pollIntervalMs;
    return DEFAULT_CI_POLL_INTERVAL_MS;
}

function hasPendingRepair(trigger: Trigger): boolean {
    return trigger.status === 'paused' && trigger.inFlight && trigger.event.monitor === 'ci-failure'
        && trigger.event.repairDelivery?.state === 'pending';
}

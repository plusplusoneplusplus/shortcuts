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
 *
 * The decisions (tick gates and route, writer admission, receipt delivery
 * states, completion, stale-request release, terminal stops, sibling
 * rechecks, receipt ids) run in coc-native (`trigger-lifecycle`); they
 * answer patches applied onto the trigger objects here, so the persisted
 * key order is unchanged. This class owns timers, store writes, events and
 * the async calls.
 */

import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import {
    admitTriggerDelivery,
    beginTriggerDelivery,
    claimTriggerWriter,
    completeTriggerAction,
    failTriggerDelivery,
    isTriggerWatched,
    newTriggerRepairDelivery,
    releaseStaleTriggerRepair,
    terminateTrigger,
    triggerEvaluatedGate,
    triggerKeepsPolling,
    triggerPollIntervalMs,
    triggerReceiptId,
    triggerSettledRechecks,
    triggerStaleRepairCheck,
    triggerTickGate,
    triggerTickRoute,
} from '@plusplusoneplusplus/coc-native';
import type { PrAutoFixSource } from '@plusplusoneplusplus/forge';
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
     * retry cap was reached (AC-05, coc-native's `MAX_CI_FIX_ATTEMPTS`). The manager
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

/** What the rest of the server uses of the watches; coc-server's are behind the same calls (`front-pr-watches.ts`). */
export interface TriggerWatches {
    armAll(): void;
    arm(trigger: Trigger): void;
    disarm(triggerId: string): void;
    shutdownAll(): void;
    onActionComplete(triggerId: string, success: boolean, deliveryId?: string): Promise<void> | void;
    findStaleRepairReason(triggerId: string, deliveryId: string): Promise<string | undefined>;
    releaseStaleRepair(triggerId: string, deliveryId: string, reason: string): Promise<void> | void;
    repairNow(triggerId: string): Promise<void>;
}

/**
 * Why a CI fix request that is about to run no longer applies, or
 * undefined when it still does. Outdated: the PR merged or closed, its
 * monitor was turned off, or a newer commit was pushed after the failure
 * was seen (that push's CI is judged on its own). Read-only; a provider
 * read failure counts as still current, since dropping a real fix is worse
 * than running one late.
 */
export async function findStaleRepairReason(
    deps: Pick<TriggerManagerDeps, 'store' | 'readPrHead'>, triggerId: string, deliveryId: string,
): Promise<string | undefined> {
    const trigger = deps.store.getById(triggerId);
    let check = triggerStaleRepairCheck(trigger, deliveryId, !!deps.readPrHead);
    if (check.kind === 'readPr' && trigger && deps.readPrHead) {
        let pr: { prStatus: string; headSha?: string };
        try {
            pr = await deps.readPrHead(trigger);
        } catch (err) {
            getLogger().debug(LogCategory.AI, `[TriggerManager] Could not re-check PR for ${triggerId}; delivering the fix request: ${err instanceof Error ? err.message : String(err)}`);
            return undefined;
        }
        check = triggerStaleRepairCheck(trigger, deliveryId, true, pr);
    }
    return check.kind === 'stale' ? check.reason : undefined;
}

// ============================================================================
// TriggerManager
// ============================================================================

export class TriggerManager implements TriggerWatches {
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
            getFallbackIntervalMs: trigger => triggerPollIntervalMs(trigger),
            isActive: trigger => isTriggerWatched(trigger),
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
        // To-do wake rules (PR merge and date/time) were removed; stored ones stay inert.
        this.scheduler.armAll(this.deps.store.getAll().filter(trigger => isTriggerWatched(trigger)));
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
     * (coc-native's `MAX_CI_FIX_ATTEMPTS`). The trigger keeps polling either way.
     */
    onActionComplete(triggerId: string, _success: boolean, deliveryId?: string): void {
        const trigger = this.deps.store.getById(triggerId);
        if (!trigger || !completeTriggerAction(trigger, _success, deliveryId)) return;
        this.deps.store.update(trigger);
        this.emit({ type: 'trigger-updated', trigger });
    }

    findStaleRepairReason(triggerId: string, deliveryId: string): Promise<string | undefined> {
        return findStaleRepairReason(this.deps, triggerId, deliveryId);
    }

    /**
     * Drop an outdated fix request that never ran: clear the in-flight guard so
     * the monitor judges the current head on its next tick. No turn is created.
     */
    releaseStaleRepair(triggerId: string, deliveryId: string, reason: string): void {
        const trigger = this.deps.store.getById(triggerId);
        if (!trigger || !releaseStaleTriggerRepair(trigger, deliveryId, reason)) return;
        getLogger().info(LogCategory.AI, `[TriggerManager] Skipped an outdated CI fix request for ${triggerId}: ${reason}`);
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
        const gate = triggerTickGate(trigger, manualCi, this.now());
        if (gate === 'skip') return;
        // TTL expiry → terminal auto-disarm.
        if (gate === 'expire') {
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
        const after = triggerEvaluatedGate(current, trigger.revision, manualCi);
        if (after === 'skip' || !current) return;
        if (after === 'stale') {
            // Edited while evaluating (e.g. a new PR): the outcome is stale.
            this.reschedule(current);
            return;
        }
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

        const seenHead = outcome.event.monitor === 'ci-failure' ? outcome.event.attemptSha : undefined;
        const route = triggerTickRoute(current, outcome.fire, seenHead, manualCi);
        if (route.route === 'deliverPending' || route.route === 'releaseStale') {
            if (route.error) throw new Error(route.error);
            // A delivery retry for a head the PR has moved past is outdated.
            if (route.route === 'releaseStale') this.releaseStaleRepair(triggerId, route.deliveryId!, route.reason!);
            else await this.deliverRepair(current);
            this.reschedule(this.deps.store.getById(triggerId) ?? current);
            return;
        }
        if (route.route === 'wait') {
            this.reschedule(current);
            return;
        }

        if (route.route === 'fire') {
            const prompt = outcome.actionPrompt ?? current.action.prompt;
            if (outcome.event.monitor === 'ci-failure') {
                outcome.event.repairDelivery = newTriggerRepairDelivery(prompt, outcome.prAutoFix, outcome.event.attemptSha);
            }
            let claimBlocker: string | undefined;
            const claimed = this.deps.store.transaction(() => {
                const latest = this.deps.store.getById(triggerId);
                claimBlocker = claimTriggerWriter({
                    id: triggerId,
                    latest,
                    expected: { status: current.status, revision: current.revision, lastTickAt: trigger.lastTickAt },
                    event: outcome.event,
                    repairKind: outcome.repairKind,
                    all: latest ? this.deps.store.getAll() : [],
                });
                if (claimBlocker !== undefined || !latest) return false;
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
                    latest.event.repairStatus = claimBlocker!;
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

        if (route.route === 'suppress') {
            // Suppressed: a fix is already in flight. Deliberately do NOT
            // persist the advanced event state, so the pending failing
            // transition is re-detected once the in-flight fix completes.
            logger.debug(LogCategory.AI, `[TriggerManager] Suppressing fire for ${triggerId} (fix in flight)`);
            this.reschedule(current);
            if (route.error) throw new Error(route.error);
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
        const receiptId = triggerReceiptId('pr-conflict-steer', trigger.id, headsUp.key);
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
            const all = this.deps.store.getAll();
            for (const { id, nextTickAt } of triggerSettledRechecks(trigger, true, all, this.now())) {
                const sibling = all.find(t => t.id === id)!;
                sibling.nextTickAt = nextTickAt;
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
        const receiptId = triggerReceiptId('pr-repair-notice', trigger.id, notice.key);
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
        const start = beginTriggerDelivery(trigger, this.now());
        if (start === 'skip') return;
        this.deps.store.update(trigger);
        if (start === 'exhausted') {
            this.emit({ type: 'trigger-updated', trigger });
            return;
        }
        const receipt = trigger.event.repairDelivery!;
        try {
            await this.deps.actionExecutor.execute(trigger, trigger.action, receipt.prompt, receipt.prAutoFix);
            const current = this.deps.store.getById(trigger.id);
            const admitted = current ? admitTriggerDelivery(current, receipt.id) : undefined;
            if (current && admitted) {
                if (admitted.disarm) this.disarm(current.id);
                this.deps.store.update(current);
            }
        } catch (error) {
            const current = this.deps.store.getById(trigger.id);
            if (current && failTriggerDelivery(current, receipt.id, receipt.attempts, this.now())) {
                this.deps.store.update(current);
                this.emit({ type: 'trigger-updated', trigger: current });
            }
            getLogger().error(LogCategory.AI, `[TriggerManager] Repair delivery failed for ${trigger.id}: ${String(error)}`);
            if (manual) throw error;
        }
    }

    /** Persist `nextTickAt` and (re)arm the timer at the event's poll cadence. */
    private reschedule(trigger: Trigger): void {
        if (!this.stopped && triggerKeepsPolling(trigger)) {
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
        const type = terminateTrigger(trigger, status, reason, outcome);
        this.deps.store.update(trigger);
        this.emit({ type, trigger });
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

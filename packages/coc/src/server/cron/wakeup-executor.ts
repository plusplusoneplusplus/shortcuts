/**
 * Owns the one-shot lifecycle of durable wakeups:
 * - Arms a single one-shot job per pending wakeup on the shared
 *   `BackgroundScheduler`, keyed `wakeup:<id>` so it survives per-turn executor
 *   teardown (the executor never touches the scheduler).
 * - Re-arms all pending wakeups at startup; overdue ones fire immediately.
 * - On fire: resolves the follow-up mode and runs a wakeup-sourced follow-up
 *   turn, then marks the wakeup terminally `fired` or `failed` and persists a
 *   failure reason. Wakeups never recur.
 * - Structured logging + optional event emission for observability.
 *
 * Shares only timer/store primitives with crons — no recurrence or
 * failure-count policy.
 */

import type { ProcessStore, TurnSource } from '@plusplusoneplusplus/forge';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import { readPendingRestartResume, RESTART_RESUME_WAKEUP_PREFIX, wakeupDelayMs } from '@plusplusoneplusplus/coc-native';
import type { ChatMode } from '../tasks/task-types';
import type { BackgroundScheduler } from '../schedule/background-scheduler';
import { resolveFollowUpMode } from '../executors/follow-up-mode';
import type { WakeupEntry, WakeupChangeEvent, WakeupStore } from './wakeup-types';

// ============================================================================
// Timer key
// ============================================================================

/** Scheduler job-id prefix for one-shot scheduled wakeups. */
export const WAKEUP_TIMER_KEY_PREFIX = 'wakeup:';

/** The scheduler job id under which a wakeup's timer is armed. */
export function wakeupTimerKey(wakeupId: string): string {
    return `${WAKEUP_TIMER_KEY_PREFIX}${wakeupId}`;
}

// ============================================================================
// Types
// ============================================================================

export type WakeupEventEmit = (event: WakeupChangeEvent) => void;

/**
 * Minimal follow-up runner the wakeup timer invokes when it fires. Matches the
 * leading arguments of the queue bridge's `executeFollowUp`.
 */
export type WakeupExecuteFollowUp = (
    processId: string,
    message: string,
    attachments: undefined,
    mode: ChatMode,
    deliveryMode: undefined,
    images: undefined,
    selectedSkillNames: undefined,
    model: string | undefined,
    turnSource: TurnSource,
) => Promise<void>;

export interface WakeupMessageDeps {
    processStore: ProcessStore;
    executeFollowUp: WakeupExecuteFollowUp;
}

export interface WakeupExecutorDeps extends WakeupMessageDeps {
    store: WakeupStore;
    /** Shared background scheduler; each pending wakeup is a `wakeup:<id>` one-shot. */
    scheduler: BackgroundScheduler;
    /** Optional emitter for broadcasting wakeup state changes. */
    emit?: WakeupEventEmit;
    /** Clock injection for deterministic tests. Defaults to `Date.now`. */
    now?: () => number;
}

/** What the rest of the server uses of it; coc-server's timers are behind the same calls (`front-chat-timers.ts`). */
export type WakeupTimers = Pick<WakeupExecutor, 'arm' | 'cancel' | 'fireNow'>;

/** Run a wakeup's turn, with `note` before its prompt; ends with the turn. */
export async function sendWakeupMessage(deps: WakeupMessageDeps, wakeup: WakeupEntry, note?: string): Promise<void> {
    const mode = await resolveFollowUpMode(deps.processStore, wakeup.processId);
    await deps.executeFollowUp(
        wakeup.processId,
        note ? `${note}\n\n${wakeup.prompt}` : wakeup.prompt,
        undefined,
        mode,
        undefined,
        undefined,
        undefined,
        wakeup.model ?? undefined,
        { source: 'wakeup', wakeupId: wakeup.id },
    );
}

// ============================================================================
// WakeupExecutor
// ============================================================================

export class WakeupExecutor {
    private readonly deps: WakeupExecutorDeps;
    private readonly now: () => number;
    /** Wakeups whose follow-up is being handed off; guards a timer racing `fireNow`. */
    private readonly firing = new Set<string>();

    constructor(deps: WakeupExecutorDeps) {
        this.deps = deps;
        this.now = deps.now ?? Date.now;
    }

    // ========================================================================
    // Public API
    // ========================================================================

    /**
     * Arm timers for all pending wakeups. Called once at server startup after
     * the store is opened. Overdue wakeups (`firesAt` in the past) are armed
     * with a zero delay so they fire immediately on the next tick.
     */
    armAll(): void {
        const pending = this.deps.store.getPending();
        let overdue = 0;
        for (const wakeup of pending) {
            if (this.delayFor(wakeup) <= 0) overdue++;
            this.arm(wakeup);
        }
        if (pending.length > 0) {
            getLogger().info(
                LogCategory.AI,
                `[WakeupExecutor] Armed ${pending.length} pending wakeup(s)` +
                (overdue > 0 ? `, ${overdue} overdue (firing immediately)` : ''),
            );
        }
    }

    /**
     * Arm the timer for a single pending wakeup. No-op for terminal wakeups.
     * The delay is `firesAt - now`, clamped to `0` for overdue values.
     */
    arm(wakeup: WakeupEntry): void {
        if (wakeup.status !== 'pending') return;
        const id = wakeup.id;
        this.deps.scheduler.register({
            id: wakeupTimerKey(id),
            when: { after: this.delayFor(wakeup) },
            // Detached: the follow-up turn must not hold up scheduler shutdown.
            run: () => { void this.fire(id); },
        });
    }

    /** Cancel a wakeup's timer without mutating persisted state. */
    disarm(wakeupId: string): void {
        this.deps.scheduler.cancel(wakeupTimerKey(wakeupId));
    }

    /**
     * Cancel a pending wakeup: disarm its timer and mark it terminally
     * cancelled. Returns false if the wakeup is missing or already terminal.
     */
    cancel(wakeupId: string): boolean {
        this.disarm(wakeupId);
        const cancelled = this.deps.store.cancel(wakeupId);
        if (cancelled) {
            const wakeup = this.deps.store.getById(wakeupId);
            if (wakeup) this.emit({ type: 'wakeup-cancelled', wakeup });
        }
        return cancelled;
    }

    /**
     * Fire a pending wakeup now instead of at its `firesAt` (something it was
     * waiting for already happened). `note` is put before its prompt so the
     * turn knows why it woke early. Returns false if it is missing, terminal or
     * already firing. Like a timer fire, the follow-up runs detached.
     */
    fireNow(wakeupId: string, note?: string): boolean {
        const wakeup = this.deps.store.getById(wakeupId);
        if (!wakeup || wakeup.status !== 'pending' || this.firing.has(wakeupId)) return false;
        this.disarm(wakeupId);
        void this.fire(wakeupId, note);
        return true;
    }

    /**
     * Disarm pending wakeup timers during shutdown without mutating persisted
     * state. Pending wakeups are re-armed on the next startup.
     */
    shutdownAll(): void {
        for (const wakeup of this.deps.store.getPending()) {
            this.disarm(wakeup.id);
        }
    }

    // ========================================================================
    // Internal
    // ========================================================================

    /**
     * Compute the arm delay (ms): time remaining until `firesAt`, clamped to
     * `0` for overdue (or unparseable) values. Pure — reads only the clock.
     */
    private delayFor(wakeup: WakeupEntry): number {
        return wakeupDelayMs(wakeup.firesAt, this.now());
    }

    /**
     * Fired by the timer registry when a wakeup's delay elapses. Runs the
     * follow-up and marks the wakeup terminally fired/failed.
     */
    private async fire(wakeupId: string, note?: string): Promise<void> {
        if (this.firing.has(wakeupId)) return;
        this.firing.add(wakeupId);
        try {
            await this.fireOnce(wakeupId, note);
        } finally {
            this.firing.delete(wakeupId);
        }
    }

    private async fireOnce(wakeupId: string, note?: string): Promise<void> {
        const logger = getLogger();
        const wakeup = this.deps.store.getById(wakeupId);

        if (!wakeup) {
            logger.warn(LogCategory.AI, `[WakeupExecutor] Fire for unknown wakeup ${wakeupId}`);
            return;
        }
        if (wakeup.status !== 'pending') {
            logger.debug(LogCategory.AI, `[WakeupExecutor] Skipping fire for non-pending wakeup ${wakeupId} (status: ${wakeup.status})`);
            return;
        }

        try {
            if (wakeupId.startsWith(RESTART_RESUME_WAKEUP_PREFIX)) {
                const process = await this.deps.processStore.getProcess(wakeup.processId);
                const recovery = readPendingRestartResume(process?.metadata, process?.status);
                // Persisted timers may be overdue at startup, before recovery
                // cleanup runs. Only the still-current interruption may resume.
                if (!process || !recovery || recovery.wakeupId !== wakeupId) {
                    this.cancel(wakeupId);
                    return;
                }
            }
            await sendWakeupMessage(this.deps, wakeup, note);
            this.deps.store.markFired(wakeupId, new Date(this.now()).toISOString());
            const fired = this.deps.store.getById(wakeupId);
            if (fired) this.emit({ type: 'wakeup-fired', wakeup: fired });
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.deps.store.markFailed(wakeupId, msg, new Date(this.now()).toISOString());
            logger.error(LogCategory.AI, `[WakeupExecutor] Failed to execute wakeup ${wakeupId}: ${msg}`);
            const failed = this.deps.store.getById(wakeupId);
            if (failed) this.emit({ type: 'wakeup-failed', wakeup: failed });
        }
    }

    private emit(event: WakeupChangeEvent): void {
        if (!this.deps.emit) return;
        try {
            this.deps.emit(event);
        } catch {
            // Best-effort broadcast — never fail firing on a bad listener.
        }
    }
}

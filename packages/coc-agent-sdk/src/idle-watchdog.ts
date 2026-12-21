/**
 * IdleWatchdog — provider-agnostic idle + wall-clock timers for a single turn.
 *
 * One implementation shared by every provider so `idleTimeoutMs` means the same
 * thing everywhere:
 *
 *   - Any provider event is activity: call {@link IdleWatchdog.reset} as the
 *     first statement of the stream loop body, before any event-type branching.
 *   - Suppressed while the agent is provably blocked rather than idle (a
 *     long-running tool such as `ask_user`, or pending background work). On
 *     expiry with suppression active the watchdog reschedules instead of firing.
 *     The wall-clock cap still applies.
 *   - `idleTimeoutMs` of 0/undefined disables the idle timer; `timeoutMs` of
 *     0/undefined (or no `onTimeout`) disables the wall-clock cap.
 *
 * The decisions (which timer is due, suppression, the turn-end grace period)
 * run natively (coc-native's agent turn timers); this class keeps one
 * `setTimeout` to the next deadline and calls back.
 *
 * Callers own what happens on fire — typically: log, flag, abort the turn's
 * AbortController, and settle with the idle-timeout error text.
 */

import { createTurnTimers, type NativeTurnTimers } from '@plusplusoneplusplus/coc-native';

export interface IdleWatchdogOptions {
    /** Idle window in ms. 0/undefined = disabled. */
    idleTimeoutMs?: number;
    /**
     * Evaluated at fire time. When it returns true the watchdog reschedules the
     * idle timer for another full window instead of firing.
     */
    isSuppressed?: () => boolean;
    /** Called when the idle window expires with no activity and no suppression. */
    onIdle: (elapsedMs: number) => void;
    /** Called instead of {@link onIdle} when the fire was suppressed. */
    onSuppressed?: (elapsedMs: number) => void;
    /** Optional wall-clock cap in ms. 0/undefined = disabled. */
    timeoutMs?: number;
    /** Called when the wall-clock cap expires. Required for the cap to arm. */
    onTimeout?: (elapsedMs: number) => void;
    /** Turn-end grace period in ms, armed by {@link IdleWatchdog.turnEnd}. 0/undefined = off. */
    turnEndGraceMs?: number;
    /** Called when the turn-end grace period expires with no new turn_start. */
    onTurnEndGrace?: () => void;
}

export class IdleWatchdog {
    private readonly timers: NativeTurnTimers;
    private timerId?: ReturnType<typeof setTimeout>;
    private armedFor?: number;
    private disposed = false;

    constructor(private readonly options: IdleWatchdogOptions) {
        // The wall-clock cap arms only with a callback to call.
        this.timers = createTurnTimers(options.onTimeout ? options.timeoutMs ?? 0 : 0, options.idleTimeoutMs ?? 0, options.turnEndGraceMs ?? 0);
    }

    /** Whether the idle timer is configured (window > 0). */
    get idleEnabled(): boolean {
        return this.timers.idleMs != null;
    }

    /** Whether the turn-end grace timer is armed. */
    get graceArmed(): boolean {
        return this.timers.graceArmed;
    }

    /** Arm the wall-clock cap (if configured) and the idle timer. */
    start(): void {
        if (this.disposed) return;
        this.timers.start(Date.now());
        this.schedule();
    }

    /** Restart the idle window. Call on every provider event. */
    reset(): void {
        if (this.disposed || !this.idleEnabled) return;
        this.timers.activity(Date.now());
        this.schedule();
    }

    /** `turn_end`: arm the grace timer (if configured) unless it is armed. */
    turnEnd(): void {
        if (this.disposed) return;
        this.timers.turnEnd(Date.now());
        this.schedule();
    }

    /** `turn_start`: cancel the grace timer. */
    turnStart(): void {
        if (this.disposed) return;
        this.timers.turnStart();
        this.schedule();
    }

    /** Clear every timer. Idempotent; safe to call from a `finally`. */
    dispose(): void {
        this.disposed = true;
        this.timers.dispose();
        this.clear();
    }

    private clear(): void {
        if (this.timerId !== undefined) clearTimeout(this.timerId);
        this.timerId = undefined;
        this.armedFor = undefined;
    }

    /** Keep one timeout, at the earliest deadline. */
    private schedule(): void {
        const next = this.disposed ? null : this.timers.nextDeadline();
        if (next == null) { this.clear(); return; }
        if (next === this.armedFor) return;
        this.clear();
        this.armedFor = next;
        this.timerId = setTimeout(() => this.fire(), Math.max(0, next - Date.now()));
    }

    private fire(): void {
        this.timerId = undefined;
        this.armedFor = undefined;
        if (this.disposed) return;
        const now = Date.now();
        for (const kind of this.timers.takeDue(now)) {
            if (this.disposed) return;
            if (kind === 'timeout') {
                this.options.onTimeout?.(this.options.timeoutMs!);
            } else if (kind === 'grace') {
                this.options.onTurnEndGrace?.();
            } else {
                const idleMs = this.options.idleTimeoutMs!;
                const suppressed = this.options.isSuppressed?.() === true;
                if (this.timers.idleFired(now, suppressed)) this.options.onIdle(idleMs);
                else if (suppressed) this.options.onSuppressed?.(idleMs);
            }
        }
        this.schedule();
    }
}

/** The single error text every provider settles with on an idle kill. */
export function idleTimeoutErrorMessage(idleTimeoutMs: number): string {
    return `Request idle-timed out after ${idleTimeoutMs}ms with no activity`;
}

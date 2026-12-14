/**
 * The task queue's scheduling state: the queue-wide and autopilot pauses and
 * their deadlines, cooldowns between tasks, drain mode, paused repositories,
 * and the conversations running or still-settling tasks own.
 *
 * forge's `TaskQueueManager` holds one {@link NativeTaskQueueState}. The
 * manager keeps the task objects, the queue order, history, repository gate
 * records, pause reasons and the change events; mutators here answer whether
 * anything changed so it emits only then. Pinned to the TypeScript it
 * replaced by `rust/core/tests/fixtures/queue_state/golden.json`. There is no
 * JavaScript fallback.
 *
 * These shapes alias `native-bindings.ts`, generated from the `#[napi]` items
 * in `rust/napi/src/queue_state.rs`.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type {
    NativeQueueDelayScope,
    NativeQueueSchedulerEntry,
    NativeQueueSchedulerSweep,
} from './queue-scheduler';
import type { NativeAddonStatus } from './types';

export type NativeQueueStateSnapshot = Bindings.QueueStateSnapshot;
export type NativeQueueStateReservation = Bindings.QueueStateReservation;
/** An active implement-plan gate, as a pick reads it. */
export type NativeQueueGate = Bindings.QueueSchedulerGate;

/** The exact addon slice the queue state requires. */
export interface NativeQueueStateAddon {
    NativeTaskQueueStateHandle: typeof Bindings.NativeTaskQueueStateHandle;
}

function isQueueStateAddon(addon: unknown): addon is NativeQueueStateAddon {
    return typeof (addon as NativeQueueStateAddon | null)?.NativeTaskQueueStateHandle === 'function';
}

/** Throws {@link NativeAddonLoadError} for a missing, unloadable or capability-stale binary. */
export function loadNativeQueueState(): NativeQueueStateAddon {
    const addon = loadNativeAddon();
    if (isQueueStateAddon(addon)) return addon;
    const { binaryPath } = nativeAddonStatus();
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${binaryPath} loaded but does not export the task queue state.\n` +
            'The binary predates it — rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Whether the capability is usable, and why not. Never throws. */
export function nativeQueueStateStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded) return status;
    if (isQueueStateAddon(loadNativeAddon())) return status;
    return {
        loaded: false,
        binaryPath: status.binaryPath,
        reason: `${status.binaryPath} does not export the task queue state`,
    };
}

const opt = <T>(value: T | null | undefined): T | undefined => (value === null ? undefined : value);

/** One task queue's scheduling state. Every call is synchronous. */
export class NativeTaskQueueState {
    private readonly handle: Bindings.NativeTaskQueueStateHandle;

    public constructor() {
        this.handle = new (loadNativeQueueState().NativeTaskQueueStateHandle)();
    }

    /** Everything the state holds. */
    public snapshot(): NativeQueueStateSnapshot {
        return this.handle.snapshot();
    }

    /** Replace everything with `snapshot`. */
    public restore(snapshot: NativeQueueStateSnapshot): void {
        this.handle.restore(snapshot);
    }

    /** Back to a fresh queue's state. */
    public reset(): void {
        this.handle.reset();
    }

    /** Pause, until `until` when it is a finite number. Whether anything changed. */
    public pause(until?: number): boolean {
        return this.handle.pause(until);
    }

    public resume(): boolean {
        return this.handle.resume();
    }

    public isPaused(): boolean {
        return this.handle.isPaused();
    }

    public pausedUntil(): number | undefined {
        return opt(this.handle.pausedUntil());
    }

    /** Pause autopilot work, until `until` when finite. Whether anything changed. */
    public pauseAutopilot(until?: number): boolean {
        return this.handle.pauseAutopilot(until);
    }

    public resumeAutopilot(): boolean {
        return this.handle.resumeAutopilot();
    }

    public isAutopilotPaused(): boolean {
        return this.handle.isAutopilotPaused();
    }

    public autopilotPausedUntil(): number | undefined {
        return opt(this.handle.autopilotPausedUntil());
    }

    /** Whether a timed queue or autopilot pause is in force. */
    public hasTimedPause(): boolean {
        return this.handle.hasTimedPause();
    }

    /** Set a cooldown, or turn it off with `null`; the caller checks the range. Whether it changed. */
    public setTaskDelayMinutes(scope: NativeQueueDelayScope, minutes: number | null): boolean {
        return this.handle.setTaskDelayMinutes(scope, minutes);
    }

    public taskDelayMinutes(scope: NativeQueueDelayScope): number | undefined {
        return opt(this.handle.taskDelayMinutes(scope));
    }

    /** Whether a cooldown is set and a task has ended since: only then can it hold anything. */
    public taskDelayArmed(scope: NativeQueueDelayScope): boolean {
        return this.handle.taskDelayArmed(scope);
    }

    /** When the scope's cooldown elapses over `queue`, or `undefined`. */
    public taskDelayUntil(scope: NativeQueueDelayScope, queue: NativeQueueSchedulerEntry[], now: number): number | undefined {
        return opt(this.handle.taskDelayUntil(scope, queue, now));
    }

    /** Release a pending cooldown. Whether one was pending. */
    public skipTaskDelay(scope: NativeQueueDelayScope, queue: NativeQueueSchedulerEntry[], now: number): boolean {
        return this.handle.skipTaskDelay(scope, queue, now);
    }

    /** A task ended at `now`; `exclusive` also starts the autopilot clock. */
    public recordTaskEnd(now: number, exclusive: boolean): void {
        this.handle.recordTaskEnd(now, exclusive);
    }

    public enterDrainMode(): boolean {
        return this.handle.enterDrainMode();
    }

    public exitDrainMode(): boolean {
        return this.handle.exitDrainMode();
    }

    public isDraining(): boolean {
        return this.handle.isDraining();
    }

    /** Whether the repository was newly paused. */
    public pauseRepo(repoId: string): boolean {
        return this.handle.pauseRepo(repoId);
    }

    /** Whether the repository was paused. */
    public resumeRepo(repoId: string): boolean {
        return this.handle.resumeRepo(repoId);
    }

    public isRepoPaused(repoId: string): boolean {
        return this.handle.isRepoPaused(repoId);
    }

    /** In pause order. */
    public pausedRepos(): string[] {
        return this.handle.pausedRepos();
    }

    public taskStarted(processId: string): void {
        this.handle.taskStarted(processId);
    }

    public taskEnded(processId: string): void {
        this.handle.taskEnded(processId);
    }

    public beginExecution(taskId: string, processId: string): void {
        this.handle.beginExecution(taskId, processId);
    }

    public endExecution(taskId: string): void {
        this.handle.endExecution(taskId);
    }

    /** The index of the item that runs next, or `undefined`. */
    public pickNext(
        queue: NativeQueueSchedulerEntry[],
        repoGates: NativeQueueGate[],
        mode: 'peek' | 'dequeue',
        now: number,
    ): number | undefined {
        return opt(this.handle.pickNext(queue, repoGates, mode, now));
    }

    /** Which timed pauses and freezes expired by `now`. Nothing is applied. */
    public sweep(queue: NativeQueueSchedulerEntry[], now: number): NativeQueueSchedulerSweep {
        return this.handle.sweep(queue, now);
    }
}

/**
 * The task queue's scheduling state: the queue-wide and autopilot pauses and
 * their deadlines, cooldowns between tasks, drain mode, paused repositories,
 * the conversations running or still-settling tasks own, and the repository
 * gates (which implement-plan chain each repository lets through, with its PR
 * progress).
 *
 * forge's `TaskQueueManager` holds one {@link NativeTaskQueueState}. The
 * manager keeps the task objects, the queue order, history, pause reasons and
 * the change events; mutators here answer whether anything changed so it
 * emits only then. Pinned to the TypeScript it replaced by
 * `rust/core/tests/fixtures/queue_state/golden.json` and
 * `rust/core/tests/fixtures/queue_gates/golden.json`. There is no JavaScript
 * fallback.
 *
 * Gates come back as plain objects shaped as the manager's records were:
 * their own keys in the order they were first set, a key assigned
 * `undefined` still present. Updates merge like `Object.assign`.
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

/** A repository's implement-plan gate: the chain it lets through and the chain's PR progress. */
export interface NativeRepoGate {
    chainId: string;
    /** The chain's first task, whose execution defines the PR commit range. */
    implementTaskId: string;
    implementProcessId?: string;
    taskKind?: 'pr-submit';
    baselineSha?: string;
    endSha?: string;
    commitShas?: string[];
    outcome?: 'commits-recorded' | 'no-commits';
    submissionStatus?: 'pending' | 'submitted' | 'failed';
    prUrl?: string;
    prNumber?: number;
    reason?: string;
}

/** Fields merged into a gate; a key set to `undefined` clears that field. */
export type NativeRepoGateUpdate = Partial<Omit<NativeRepoGate, 'chainId' | 'implementTaskId'>>;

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

/** The object a record stands for: its keys in order, values or `undefined`. */
function fromRecord(record: Bindings.RepoGateRecord | null | undefined): NativeRepoGate | undefined {
    if (!record) return undefined;
    const values = record as unknown as Record<string, unknown>;
    const gate: Record<string, unknown> = {};
    for (const key of record.keys) gate[key] = values[key] ?? undefined;
    return gate as unknown as NativeRepoGate;
}

/** A gate or update with its own keys, in order. */
function toRecord<T extends object>(value: T): T & { keys: string[] } {
    return { ...value, keys: Object.keys(value) };
}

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

    /** Replace the scheduling state with `snapshot`; the gates stay. */
    public restore(snapshot: NativeQueueStateSnapshot): void {
        this.handle.restore(snapshot);
    }

    /** Back to a fresh queue's state, gates included. */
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

    /** The index of the item that runs next, or `undefined`; the state's gates hold back other chains. */
    public pickNext(queue: NativeQueueSchedulerEntry[], mode: 'peek' | 'dequeue', now: number): number | undefined {
        return opt(this.handle.pickNext(queue, mode, now));
    }

    /** A copy of the repository's gate. */
    public repoGate(repoId: string): NativeRepoGate | undefined {
        return fromRecord(this.handle.repoGate(repoId));
    }

    public hasRepoGate(repoId: string): boolean {
        return this.handle.hasRepoGate(repoId);
    }

    /** Copies of every gate, in activation order. */
    public repoGates(): Map<string, NativeRepoGate> {
        return new Map(this.handle.repoGates().map(({ repoId, gate }) => [repoId, fromRecord(gate)!]));
    }

    /** Put a persisted gate in place; a repository that has one keeps its position. */
    public restoreRepoGate(repoId: string, gate: NativeRepoGate): void {
        this.handle.restoreRepoGate(repoId, toRecord(gate));
    }

    /** Gate the repository for `chainId` unless it has a gate. The new gate, or `undefined`. */
    public activateRepoGate(repoId: string, chainId: string, implementTaskId: string): NativeRepoGate | undefined {
        return fromRecord(this.handle.activateRepoGate(repoId, chainId, implementTaskId));
    }

    /**
     * Merge `update` into the gate when it is `chainId`'s and, given
     * `implementTaskId`, that task's. The merged gate, or `undefined` when
     * none matched; a match counts even when no value differs.
     */
    public updateRepoGate(
        repoId: string,
        chainId: string,
        implementTaskId: string | undefined,
        update: NativeRepoGateUpdate,
    ): NativeRepoGate | undefined {
        return fromRecord(this.handle.updateRepoGate(repoId, chainId, implementTaskId, toRecord(update)));
    }

    /** Remove the gate if `chainId` (when given) is its chain. The released gate, or `undefined`. */
    public releaseRepoGate(repoId: string, chainId?: string): NativeRepoGate | undefined {
        return fromRecord(this.handle.releaseRepoGate(repoId, chainId));
    }

    /** Which timed pauses and freezes expired by `now`. Nothing is applied. */
    public sweep(queue: NativeQueueSchedulerEntry[], now: number): NativeQueueSchedulerSweep {
        return this.handle.sweep(queue, now);
    }
}

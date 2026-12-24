/**
 * The task queue's scheduling state: the queue-wide and autopilot pauses and
 * their deadlines, cooldowns between tasks, drain mode, paused repositories
 * and why each was paused, the conversations running or still-settling tasks
 * own, the repository gates (which implement-plan chain each repository lets
 * through, with its PR progress), the queue order and running set (each
 * item's scheduling fields and status), and the history (each finished
 * task's id and status, newest first, trimmed to the manager's cap).
 *
 * forge's `TaskQueueManager` holds one {@link NativeTaskQueueState}. The
 * manager keeps the task objects, keyed by the key each queued item or
 * history entry gets here, and the change events; it re-syncs an item
 * whenever it changes a field the scheduler reads. Mutators answer whether
 * anything changed so it emits only then. Pinned to the TypeScript it
 * replaced by `rust/core/tests/fixtures/queue_state/golden.json`,
 * `queue_gates/golden.json`, `queue_order/golden.json` and
 * `queue_history/golden.json`. There is no JavaScript fallback.
 *
 * Pause reasons are stored as JSON and come back as fresh copies.
 *
 * Edits by id (move a task up, down, to the top or to a position, insert a
 * marker at a clamped index) apply the manager's index rules, JavaScript
 * clamping and `splice` truncation included, pinned by
 * `queue_edits/golden.json` with the admission check.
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
import type { NativeAddonStatus } from './types';

/** One queue item's scheduling fields. A pause marker sets only `marker` and `id`. */
export type NativeQueueSchedulerEntry = Bindings.QueueSchedulerEntry;
export type NativeQueueDelayScope = 'all' | 'autopilot';

export type NativeQueueStateSnapshot = Bindings.QueueStateSnapshot;
export type NativeQueueStateReservation = Bindings.QueueStateReservation;
/** A queued item's key and its index in the queue, markers included. */
export type NativeQueueOrderSlot = Bindings.QueueOrderSlot;
/** A queued task an edit by id found: its key and whether it moved. */
export type NativeQueueOrderMove = Bindings.QueueOrderMove;
/** A queued task moved to the top: its key and, when it moved, the key of the item that headed the queue. */
export type NativeQueueOrderTopMove = Bindings.QueueOrderTopMove;
export type NativeQueueOrderItem = Bindings.QueueOrderItem;
export type NativeQueueHistoryStatus = Bindings.QueueHistoryStatus;
export type NativeQueueHistoryItem = Bindings.QueueHistoryItem;
export type NativeQueueHistoryAdd = Bindings.QueueHistoryAdd;
export type NativeQueueOrderAdmission = Bindings.QueueOrderAdmission;
export type NativeQueueOrderSweep = Bindings.QueueOrderSweep;
/** What a lookup by id matches. */
export type NativeQueueItemKind = 'task' | 'marker' | 'any';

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

/**
 * What the queue reports about itself, keyed and ordered as forge's
 * `QueueStats`: a cooldown's deadline is listed (possibly `undefined`) only
 * when its minutes are set, and `pauseReason` only when a repository has one.
 */
export interface NativeQueueStats<R = unknown> {
    queued: number;
    running: number;
    completed: number;
    failed: number;
    cancelled: number;
    total: number;
    isPaused: boolean;
    pausedUntil: number | undefined;
    isDraining: boolean;
    pausedRepos: string[];
    isAutopilotPaused: boolean;
    autopilotPausedUntil: number | undefined;
    taskDelayMinutes?: number;
    taskDelayUntil?: number;
    autopilotTaskDelayMinutes?: number;
    autopilotTaskDelayUntil?: number;
    pauseReason?: R;
}

/** Fields merged into a gate; a key set to `undefined` clears that field. */
export type NativeRepoGateUpdate = Partial<Omit<NativeRepoGate, 'chainId' | 'implementTaskId'>>;

/** The exact addon slice the queue state requires. */
export interface NativeQueueStateAddon {
    NativeTaskQueueStateHandle: typeof Bindings.NativeTaskQueueStateHandle;
}

/** The handle, from a binary new enough to move tasks and assemble the stats. */
function isQueueStateAddon(addon: unknown): addon is NativeQueueStateAddon {
    const handle = (addon as NativeQueueStateAddon | null)?.NativeTaskQueueStateHandle;
    return typeof handle === 'function' && typeof handle.prototype?.finishRunning === 'function';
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

    /** Back to a fresh queue's state, gates, order and history included; the history's cap and the pause reasons stay. */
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

    /**
     * Whether the repository was newly paused; only then is `reason`
     * recorded (as `JSON.stringify` writes it), replacing a reason that
     * outlived a reset.
     */
    public pauseRepo(repoId: string, reason?: unknown): boolean {
        return this.handle.pauseRepo(repoId, reason === undefined ? undefined : JSON.stringify(reason));
    }

    /** Whether the repository was paused; only then is its reason dropped. */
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

    /** A copy of why the repository was paused. */
    public pauseReason<T = unknown>(repoId: string): T | undefined {
        const reason = this.handle.pauseReason(repoId);
        return reason === null ? undefined : (JSON.parse(reason) as T);
    }

    /** Copies of every pause reason, in `Map` order. */
    public pauseReasons<T = unknown>(): Map<string, T> {
        return new Map(this.handle.pauseReasons().map(({ repoId, reason }) => [repoId, JSON.parse(reason) as T]));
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

    // ---- queue order ------------------------------------------------------

    /** Every queued item's key, in order. */
    public queuedKeys(): number[] {
        return this.handle.queuedKeys();
    }

    /** Queued items, pause markers included. */
    public queuedLength(): number {
        return this.handle.queuedLength();
    }

    /** Queued tasks, pause markers excluded. */
    public queuedTaskCount(): number {
        return this.handle.queuedTaskCount();
    }

    /** The first queued item of `kind` with `id`. */
    public findQueued(id: string, kind: NativeQueueItemKind): NativeQueueOrderSlot | undefined {
        return opt(this.handle.findQueued(id, kind));
    }

    /** Append an item; its key. */
    public pushQueued(item: NativeQueueSchedulerEntry, status: string | undefined): number {
        return this.handle.pushQueued(item, status);
    }

    /** Insert a task in admission order (`route`) or priority order alone; its key. */
    public insertQueued(item: NativeQueueSchedulerEntry, status: string | undefined, route: boolean): number {
        return this.handle.insertQueued(item, status, route);
    }

    /** Insert an item at a whole `index`, clamped to the end; its key. */
    public insertQueuedAt(index: number, item: NativeQueueSchedulerEntry, status: string | undefined): number {
        return this.handle.insertQueuedAt(index, item, status);
    }

    /** Whether the item with `key` was queued and is now removed. */
    public removeQueued(key: number): boolean {
        return this.handle.removeQueued(key);
    }

    /** Move the item at `from` to the whole index `to`, clamped to the end. */
    public moveQueued(from: number, to: number): boolean {
        return this.handle.moveQueued(from, to);
    }

    /** The first queued task with `id` swaps with the item before it. Its key, when it moved. */
    public moveQueuedUp(id: string): number | undefined {
        return opt(this.handle.moveQueuedUp(id));
    }

    /** The first queued task with `id` swaps with the item after it. Its key, when it moved. */
    public moveQueuedDown(id: string): number | undefined {
        return opt(this.handle.moveQueuedDown(id));
    }

    /** The first queued task with `id` goes to the head. */
    public moveQueuedToTop(id: string): NativeQueueOrderTopMove | undefined {
        return opt(this.handle.moveQueuedToTop(id));
    }

    /** The first queued task with `id` goes to `target`, clamped as `Math.max(0, Math.min(target, length - 1))`. */
    public moveQueuedToPosition(id: string, target: number): NativeQueueOrderMove | undefined {
        return opt(this.handle.moveQueuedToPosition(id, target));
    }

    /** Insert an item at `index`, clamped as `Math.max(0, Math.min(index, length))` and truncated (`NaN` is the head); its key. */
    public insertQueuedClamped(index: number, item: NativeQueueSchedulerEntry, status: string | undefined): number {
        return this.handle.insertQueuedClamped(index, item, status);
    }

    /** The 1-based place of the first queued item (task or marker) with `id`, or -1. */
    public queuedPosition(id: string): number {
        return this.handle.queuedPosition(id);
    }

    /** Throws what `enqueue` throws while draining, or when a positive `maxQueueSize` of tasks is queued. */
    public checkAdmission(maxQueueSize: number): void {
        const error = this.handle.checkAdmission(maxQueueSize);
        if (typeof error === 'string') throw new Error(error);
    }

    /** Replace an item's fields and status in place. Whether it was queued. */
    public syncQueued(key: number, item: NativeQueueSchedulerEntry, status: string | undefined): boolean {
        return this.handle.syncQueued(key, item, status);
    }

    /** Empty the queue; the keys it held, in order. */
    public clearQueued(): number[] {
        return this.handle.clearQueued();
    }

    /** Every queued task loses its admission. */
    public clearQueuedAdmissions(): void {
        this.handle.clearQueuedAdmissions();
    }

    /** The queued items in order, with keys and statuses. */
    public queuedItems(): NativeQueueOrderItem[] {
        return this.handle.queuedItems();
    }

    /** Set a running task by id; one that runs already is replaced in place. */
    public setRunning(item: NativeQueueSchedulerEntry, status: string | undefined): void {
        this.handle.setRunning(item, status);
    }

    /** Whether a task with `id` was running and is now removed. */
    public deleteRunning(id: string): boolean {
        return this.handle.deleteRunning(id);
    }

    /** The running tasks in start order, with statuses. */
    public runningItems(): NativeQueueOrderItem[] {
        return this.handle.runningItems();
    }

    // ---- history -----------------------------------------------------------

    /** Whether finished tasks are kept, and the cap, read as `Number(maxHistorySize)` (`NaN` never trims). */
    public configureHistory(keep: boolean, maxSize: number): void {
        this.handle.configureHistory(keep, maxSize);
    }

    /** Record a finished task as the newest entry and trim to the cap; `undefined` when history is off. */
    public addHistory(id: string, status: string | undefined): NativeQueueHistoryAdd | undefined {
        return opt(this.handle.addHistory(id, status));
    }

    /** The key of the newest entry with `id`. */
    public findHistory(id: string): number | undefined {
        return opt(this.handle.findHistory(id));
    }

    /** Whether the entry with `key` was in history and is now removed. */
    public removeHistory(key: number): boolean {
        return this.handle.removeHistory(key);
    }

    /** Replace an entry's id and status in place. Whether it was there. */
    public syncHistory(key: number, id: string, status: string | undefined): boolean {
        return this.handle.syncHistory(key, id, status);
    }

    /** Empty the history; the keys it held, newest first. */
    public clearHistory(): number[] {
        return this.handle.clearHistory();
    }

    /** The keys of the entries with `status` (all when omitted), newest first. */
    public historyKeys(status?: string): number[] {
        return this.handle.historyKeys(status);
    }

    /** How many entries have `status` (all when omitted). */
    public historyCount(status?: string): number {
        return this.handle.historyCount(status);
    }

    /** The entries, newest first. */
    public historyItems(): NativeQueueHistoryItem[] {
        return this.handle.historyItems();
    }

    /** Per id, the newest history entry's status when it is `queued` or `running`. */
    public historyStatuses(): NativeQueueHistoryStatus[] {
        return this.handle.historyStatuses();
    }

    /** The queued item that runs next; nothing is removed. */
    public pickQueued(mode: 'peek' | 'dequeue', now: number): NativeQueueOrderSlot | undefined {
        return opt(this.handle.pickQueued(mode, now));
    }

    /** Which timed pauses and freezes of queued tasks expired by `now`. Nothing is applied. */
    public sweepQueued(now: number): NativeQueueOrderSweep {
        return this.handle.sweepQueued(now);
    }

    /** When the scope's cooldown elapses over the queue, or `undefined`. */
    public queuedTaskDelayUntil(scope: NativeQueueDelayScope, now: number): number | undefined {
        return opt(this.handle.queuedTaskDelayUntil(scope, now));
    }

    /** Release the scope's pending cooldown over the queue. Whether one was pending. */
    public skipQueuedTaskDelay(scope: NativeQueueDelayScope, now: number): boolean {
        return this.handle.skipQueuedTaskDelay(scope, now);
    }

    /** The dependency links for the task `taskId` joining conversation `processId`; heads are keys. */
    public planQueuedAdmission(processId: string, hasPredecessorKey: boolean, beforeQueued: boolean, taskId: string): NativeQueueOrderAdmission {
        return this.handle.planQueuedAdmission(processId, hasPredecessorKey, beforeQueued, taskId);
    }

    /** The key of the queued task whose chain takes the released gate. */
    public queuedGateSuccessor(repoId: string, releasedChain: string): number | undefined {
        return opt(this.handle.queuedGateSuccessor(repoId, releasedChain));
    }

    // ---- moves between the queue, the running set and the history --------

    /** Whether nothing is queued (markers aside) or running. */
    public isIdle(): boolean {
        return this.handle.isIdle();
    }

    /** The queued item with `key` runs with `item`, its conversation busy. Whether it was queued. */
    public startQueued(key: number, item: NativeQueueSchedulerEntry): boolean {
        return this.handle.startQueued(key, item);
    }

    /** The history entry with `key` runs again with `item`. Whether it was in the history. */
    public startFromHistory(key: number, item: NativeQueueSchedulerEntry): boolean {
        return this.handle.startFromHistory(key, item);
    }

    /**
     * Running task `id`, of conversation `processId` (the task's current
     * one), ended at `now` with `status`: it frees the conversation, goes to
     * the history and starts the cooldowns (the autopilot one only for
     * `exclusive` work). The history entry, or `undefined` when history is off.
     */
    public finishRunning(
        id: string,
        processId: string | undefined,
        status: string,
        now: number,
        exclusive: boolean,
    ): NativeQueueHistoryAdd | undefined {
        return opt(this.handle.finishRunning(id, processId, status, now, exclusive));
    }

    /** Running task `id` goes back to the queue in priority order with `item`. Its queue key. */
    public requeueRunning(id: string, processId: string | undefined, item: NativeQueueSchedulerEntry): number {
        return this.handle.requeueRunning(id, processId, item);
    }

    /** The history entry with `key` is queued again with `item`, routed as an admission. Its queue key. */
    public requeueFromHistory(key: number, item: NativeQueueSchedulerEntry): number | undefined {
        return opt(this.handle.requeueFromHistory(key, item));
    }

    /** The queued item with `key` (task `id`) goes to the history with `status`. The history entry. */
    public finishQueued(key: number, id: string, status: string): NativeQueueHistoryAdd | undefined {
        return opt(this.handle.finishQueued(key, id, status));
    }

    /** The keys of queued tasks waiting for task `id`, in queue order. */
    public queuedSuccessors(id: string): number[] {
        return this.handle.queuedSuccessors(id);
    }

    /**
     * Undo a failed admission: the queued item with `key` leaves (when it is still queued), and
     * `repoId`'s gate goes when this admission of `taskId` opened it (there
     * was none before, `hadGate`). Whether the gate was released.
     */
    public rollbackAdmission(key: number | undefined, repoId: string | undefined, taskId: string, hadGate: boolean): boolean {
        return this.handle.rollbackAdmission(key, repoId, taskId, hadGate);
    }

    /** What `getStats()` reports at `now`, with a copy of the first pause reason. Sweep expiries first. */
    public stats<R = unknown>(now: number): NativeQueueStats<R> {
        const s = this.handle.stats(now);
        const stats: NativeQueueStats<R> = {
            queued: s.queued,
            running: s.running,
            completed: s.completed,
            failed: s.failed,
            cancelled: s.cancelled,
            total: s.total,
            isPaused: s.isPaused,
            pausedUntil: opt(s.pausedUntil),
            isDraining: s.isDraining,
            pausedRepos: s.pausedRepos,
            isAutopilotPaused: s.isAutopilotPaused,
            autopilotPausedUntil: opt(s.autopilotPausedUntil),
        };
        if (s.taskDelayMinutes !== undefined && s.taskDelayMinutes !== null) {
            stats.taskDelayMinutes = s.taskDelayMinutes;
            stats.taskDelayUntil = opt(s.taskDelayUntil);
        }
        if (s.autopilotTaskDelayMinutes !== undefined && s.autopilotTaskDelayMinutes !== null) {
            stats.autopilotTaskDelayMinutes = s.autopilotTaskDelayMinutes;
            stats.autopilotTaskDelayUntil = opt(s.autopilotTaskDelayUntil);
        }
        if (typeof s.pauseReason === 'string') stats.pauseReason = JSON.parse(s.pauseReason) as R;
        return stats;
    }
}

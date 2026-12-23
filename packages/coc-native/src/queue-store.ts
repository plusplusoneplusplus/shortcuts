/**
 * The queue store — `queue_tasks` (tasks and pause markers)
 * and per-repo `queue_repo_state` — in Rust over a shared
 * {@link NativeDatabase}.
 *
 * Every call is synchronous and runs on the database's writer connection, so
 * it joins an enclosing `NativeDatabase.transaction`. Tasks, pause markers
 * and repo states cross as JSON; mapping them to and from rows happens in
 * Rust (`rust/core/src/store/queue_domain.rs`). forge's `SqliteQueueStore`
 * types them. There is no JavaScript fallback.
 *
 * These shapes alias `native-bindings.ts`, generated from the `#[napi]` items
 * in `rust/napi/src/queue_store.rs`.
 */

import { observed } from './observe';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { type NativeDatabase, nativeDatabaseHandle, withSqliteError } from './sqlite';

export type NativeQueueControlState = Bindings.NativeQueueControlState;

/** The exact addon slice the queue store requires. */
export interface NativeQueueStoreAddon {
    NativeQueueStoreHandle: typeof Bindings.NativeQueueStoreHandle;
}

function isQueueStoreAddon(addon: unknown): addon is NativeQueueStoreAddon {
    const handle = (addon as NativeQueueStoreAddon | null)?.NativeQueueStoreHandle;
    // The last capability added; a binary without it predates the domain mapping.
    return typeof handle === 'function' && typeof handle.prototype?.getAllQueueRepoStatesJson === 'function';
}

/** Throws {@link NativeAddonLoadError} for a missing, unloadable or capability-stale binary. */
export function loadNativeQueueStore(): NativeQueueStoreAddon {
    const addon = loadNativeAddon();
    if (isQueueStoreAddon(addon)) return addon;
    const { binaryPath } = nativeAddonStatus();
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${binaryPath} loaded but does not export the queue store.\n` +
            'The binary predates it — rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** A queued task or pause marker in forge's shape (`QueuedTask`, `PauseMarker`). */
export type NativeQueueItemObject = Record<string, any>;

/** A repo's persisted queue state in forge's `QueueRepoState` shape. */
export type NativeQueueRepoStateObject = Record<string, any>;

const REPO_STATE_KEYS = ['isPaused', 'pauseReason', 'queuePaused', 'queuePausedUntil', 'autopilotPaused',
    'autopilotPausedUntil', 'taskDelayMinutes', 'autopilotTaskDelayMinutes', 'prGate'] as const;

/** Every repo-state key present, unset ones as `undefined`, as forge's mapping returned them. */
function repoState(parsed: NativeQueueRepoStateObject): NativeQueueRepoStateObject {
    const state: NativeQueueRepoStateObject = {};
    for (const key of REPO_STATE_KEYS) state[key] = parsed[key];
    return state;
}

/** The queue store over one shared database. */
export class NativeQueueStore {
    private readonly handle: Bindings.NativeQueueStoreHandle;

    public constructor(database: NativeDatabase) {
        const databaseHandle = nativeDatabaseHandle(database);
        this.handle = observed(new (loadNativeQueueStore().NativeQueueStoreHandle)(databaseHandle), 'queue');
    }

    /** Insert or replace a task. */
    public upsertQueueTask(task: NativeQueueItemObject, queuePosition?: number): void {
        withSqliteError(() => this.handle.upsertQueueTaskJson(JSON.stringify(task), queuePosition));
    }

    /** Insert or replace a task or pause marker; `repoId` stands in for a marker without one. */
    public upsertQueueItem(item: NativeQueueItemObject, repoId: string, queuePosition?: number): void {
        withSqliteError(() => this.handle.upsertQueueItemJson(JSON.stringify(item), repoId, queuePosition));
    }

    public removeQueueTask(id: string): number {
        return withSqliteError(() => this.handle.removeQueueTask(id));
    }

    /** Remove a chat's finished tasks; how many there were. */
    public removeFinishedTasksOf(processId: string): number {
        return withSqliteError(() => this.handle.removeFinishedTasksOf(processId));
    }

    /**
     * Tasks in queue order (position, unpositioned last, then creation time),
     * optionally of one repo and in the given statuses (empty means any).
     */
    public getQueueTasks(repoId?: string, statuses?: readonly string[]): NativeQueueItemObject[] {
        return JSON.parse(withSqliteError(() => this.handle.getQueueTasksJson(repoId, statuses ? [...statuses] : undefined)));
    }

    /** Tasks and pause markers in queue order; throws on an invalid persisted marker. */
    public getQueueItems(repoId?: string, statuses?: readonly string[]): NativeQueueItemObject[] {
        return JSON.parse(withSqliteError(() => this.handle.getQueueItemsJson(repoId, statuses ? [...statuses] : undefined)));
    }

    /** One repo's rows, or every row without a repo id. */
    public clearQueueTasks(repoId?: string): number {
        return withSqliteError(() => this.handle.clearQueueTasks(repoId));
    }

    public getQueueRepoState(repoId: string): NativeQueueRepoStateObject | undefined {
        const json = withSqliteError(() => this.handle.getQueueRepoStateJson(repoId));
        return json === null ? undefined : repoState(JSON.parse(json));
    }

    /** Every repo's state, keyed by repo id. */
    public getAllQueueRepoStates(): Map<string, NativeQueueRepoStateObject> {
        const pairs: [string, NativeQueueRepoStateObject][] = JSON.parse(withSqliteError(() => this.handle.getAllQueueRepoStatesJson()));
        return new Map(pairs.map(([repoId, state]) => [repoId, repoState(state)]));
    }

    /** Set the legacy pause flag and reason, keeping the repo's other state. */
    public setQueueRepoState(repoId: string, isPaused: boolean, pauseReason?: unknown): void {
        const reason = pauseReason !== undefined ? JSON.stringify(pauseReason) : null;
        withSqliteError(() => this.handle.setQueueRepoState(repoId, isPaused, reason));
    }

    public setQueueControlState(repoId: string, state: NativeQueueControlState): void {
        withSqliteError(() => this.handle.setQueueControlState(repoId, state));
    }

    /** Persist the repo's implement-plan chain gate; `undefined` clears it. */
    public setRepoGateState(repoId: string, gate?: unknown): void {
        withSqliteError(() => this.handle.setRepoGateState(repoId, gate === undefined ? null : JSON.stringify(gate)));
    }

    public removeQueueRepoState(repoId: string): number {
        return withSqliteError(() => this.handle.removeQueueRepoState(repoId));
    }
}

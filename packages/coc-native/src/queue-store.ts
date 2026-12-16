/**
 * The queue store's row queries — `queue_tasks` (tasks and pause markers)
 * and per-repo `queue_repo_state` — in Rust over a shared
 * {@link NativeDatabase}.
 *
 * Every call is synchronous and runs on the database's writer connection, so
 * it joins an enclosing `NativeDatabase.transaction`. Rows come back as plain
 * SQLite rows; serializing tasks to rows and back stays with the caller
 * (forge's `SqliteQueueStore`). There is no JavaScript fallback.
 *
 * These shapes alias `native-bindings.ts`, generated from the `#[napi]` items
 * in `rust/napi/src/queue_store.rs`.
 */

import { observed } from './observe';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import {
    type NativeDatabase,
    nativeDatabaseHandle,
    type NativeSqliteRow,
    normalizeValue,
    withSqliteError,
} from './sqlite';

export type NativeQueueControlState = Bindings.NativeQueueControlState;

/** The exact addon slice the queue store requires. */
export interface NativeQueueStoreAddon {
    NativeQueueStoreHandle: typeof Bindings.NativeQueueStoreHandle;
}

function isQueueStoreAddon(addon: unknown): addon is NativeQueueStoreAddon {
    return typeof (addon as NativeQueueStoreAddon | null)?.NativeQueueStoreHandle === 'function';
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

function normalizeRow(row: Record<string, unknown>): NativeSqliteRow {
    const result: NativeSqliteRow = {};
    for (const [name, value] of Object.entries(row)) result[name] = normalizeValue(value);
    return result;
}

/** The queue store's row queries over one shared database. */
export class NativeQueueStore {
    private readonly handle: Bindings.NativeQueueStoreHandle;

    public constructor(database: NativeDatabase) {
        const databaseHandle = nativeDatabaseHandle(database);
        this.handle = observed(new (loadNativeQueueStore().NativeQueueStoreHandle)(databaseHandle), 'queue');
    }

    /** Insert or replace a task or pause-marker row; missing columns bind NULL. */
    public upsertQueueTask(row: Record<string, unknown>): void {
        withSqliteError(() => this.handle.upsertQueueTask(normalizeRow(row)));
    }

    public removeQueueTask(id: string): number {
        return withSqliteError(() => this.handle.removeQueueTask(id));
    }

    /**
     * Rows in queue order (position, unpositioned last, then creation time),
     * optionally of one repo and in the given statuses. `tasksOnly` leaves
     * out pause markers.
     */
    public getQueueTaskRows(repoId: string | undefined, statuses: readonly string[] | undefined, tasksOnly: boolean): NativeSqliteRow[] {
        return withSqliteError(
            () => this.handle.getQueueTaskRows(repoId, statuses ? [...statuses] : undefined, tasksOnly) as NativeSqliteRow[],
        );
    }

    /** One repo's rows, or every row without a repo id. */
    public clearQueueTasks(repoId?: string): number {
        return withSqliteError(() => this.handle.clearQueueTasks(repoId));
    }

    public getQueueRepoStateRow(repoId: string): NativeSqliteRow | undefined {
        return withSqliteError(() => (this.handle.getQueueRepoStateRow(repoId) as NativeSqliteRow | null) ?? undefined);
    }

    public getAllQueueRepoStateRows(): NativeSqliteRow[] {
        return withSqliteError(() => this.handle.getAllQueueRepoStateRows() as NativeSqliteRow[]);
    }

    /** `pauseReason` is JSON or `null`. */
    public setQueueRepoState(repoId: string, isPaused: boolean, pauseReason: string | null): void {
        withSqliteError(() => this.handle.setQueueRepoState(repoId, isPaused, pauseReason));
    }

    public setQueueControlState(repoId: string, state: NativeQueueControlState): void {
        withSqliteError(() => this.handle.setQueueControlState(repoId, state));
    }

    /** `gate` is JSON; `null` clears it. */
    public setRepoGateState(repoId: string, gate: string | null): void {
        withSqliteError(() => this.handle.setRepoGateState(repoId, gate));
    }

    public removeQueueRepoState(repoId: string): number {
        return withSqliteError(() => this.handle.removeQueueRepoState(repoId));
    }
}

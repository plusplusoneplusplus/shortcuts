/**
 * The task-group store's row queries — `task_groups` and their
 * `task_group_members` links — in Rust over a shared {@link NativeDatabase}.
 *
 * Every call is synchronous and runs on the database's writer connection, so
 * it joins an enclosing `NativeDatabase.transaction`. Rows come back as plain
 * SQLite rows; mapping them to records and merging partial updates stays with
 * the caller (forge's `SqliteTaskGroupStore`). There is no JavaScript
 * fallback.
 *
 * These shapes alias `native-bindings.ts`, generated from the `#[napi]` items
 * in `rust/napi/src/task_group_store.rs`.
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

export type NativeTaskGroupChildLink = Bindings.NativeTaskGroupChildLink;
export type NativeTaskGroupFilter = Bindings.NativeTaskGroupFilter;

/** A group row and its member rows (by `member_index`, then `id`). */
export interface NativeTaskGroupRows {
    group: NativeSqliteRow;
    members: NativeSqliteRow[];
}

/** Matching group rows (most recently updated first) and the workspace's member rows. */
export interface NativeTaskGroupList {
    groups: NativeSqliteRow[];
    members: NativeSqliteRow[];
}

/** The exact addon slice the task-group store requires. */
export interface NativeTaskGroupStoreAddon {
    NativeTaskGroupStoreHandle: typeof Bindings.NativeTaskGroupStoreHandle;
}

function isTaskGroupStoreAddon(addon: unknown): addon is NativeTaskGroupStoreAddon {
    return typeof (addon as NativeTaskGroupStoreAddon | null)?.NativeTaskGroupStoreHandle === 'function';
}

/** Throws {@link NativeAddonLoadError} for a missing, unloadable or capability-stale binary. */
export function loadNativeTaskGroupStore(): NativeTaskGroupStoreAddon {
    const addon = loadNativeAddon();
    if (isTaskGroupStoreAddon(addon)) return addon;
    const { binaryPath } = nativeAddonStatus();
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${binaryPath} loaded but does not export the task-group store.\n` +
            'The binary predates it — rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

function normalizeRow(row: Record<string, unknown>): NativeSqliteRow {
    const result: NativeSqliteRow = {};
    for (const [name, value] of Object.entries(row)) result[name] = normalizeValue(value);
    return result;
}

/** The task-group store's row queries over one shared database. */
export class NativeTaskGroupStore {
    private readonly handle: Bindings.NativeTaskGroupStoreHandle;

    public constructor(database: NativeDatabase) {
        const databaseHandle = nativeDatabaseHandle(database);
        this.handle = observed(new (loadNativeTaskGroupStore().NativeTaskGroupStoreHandle)(databaseHandle), 'taskGroup');
    }

    /**
     * Insert a group or update it, keeping `created_at` and, where the new
     * value is `null`, its title, origin process and extra.
     */
    public upsertGroup(row: Record<string, unknown>): void {
        withSqliteError(() => this.handle.upsertGroup(normalizeRow(row)));
    }

    public getGroup(workspaceId: string, groupId: string): NativeTaskGroupRows | undefined {
        return withSqliteError(() => (this.handle.getGroup(workspaceId, groupId) as NativeTaskGroupRows | null) ?? undefined);
    }

    public getMemberRows(workspaceId: string, groupId: string): NativeSqliteRow[] {
        return withSqliteError(() => this.handle.getMemberRows(workspaceId, groupId) as NativeSqliteRow[]);
    }

    /** The oldest group with this id in any workspace, optionally of one type. */
    public findGroupAnywhere(groupId: string, type?: string): NativeSqliteRow | undefined {
        return withSqliteError(() => (this.handle.findGroupAnywhere(groupId, type) as NativeSqliteRow | null) ?? undefined);
    }

    public listGroups(workspaceId: string, filter?: NativeTaskGroupFilter): NativeTaskGroupList {
        return withSqliteError(() => this.handle.listGroups(workspaceId, filter) as NativeTaskGroupList);
    }

    /**
     * Record or refresh a child link in one transaction: an existing link
     * matches by task id, then process id, then (with neither recorded) role
     * and item key; otherwise a new link is inserted.
     */
    public linkChild(workspaceId: string, groupId: string, link: NativeTaskGroupChildLink): void {
        withSqliteError(() => this.handle.linkChild(workspaceId, groupId, link));
    }

    public unlinkChild(workspaceId: string, groupId: string, processId: string): number {
        return withSqliteError(() => this.handle.unlinkChild(workspaceId, groupId, processId));
    }

    /** The most recent member row linking a process into a group, optionally of one type. */
    public findMembership(workspaceId: string, processId: string, type?: string): NativeSqliteRow | undefined {
        return withSqliteError(
            () => (this.handle.findMembership(workspaceId, processId, type) as NativeSqliteRow | null) ?? undefined,
        );
    }

    /** Process memberships, oldest link first. */
    public listMemberships(workspaceId: string, type?: string): Bindings.NativeTaskGroupMembership[] {
        return withSqliteError(() => this.handle.listMemberships(workspaceId, type));
    }

    /** Delete a group and its links in one transaction; true when it existed. */
    public removeGroup(workspaceId: string, groupId: string): boolean {
        return withSqliteError(() => this.handle.removeGroup(workspaceId, groupId));
    }
}

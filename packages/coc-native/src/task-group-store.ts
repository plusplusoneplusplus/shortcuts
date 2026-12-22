/**
 * Generic registry for parent/child task relationships ("task groups").
 * A task group is a workspace-scoped record describing one hierarchical run
 * (a For Each run, Map Reduce run, Ralph session, Dream run, or any future
 * hierarchical feature). Children are linked with a role label so a single
 * flat membership table covers generation chats, per-item children, reduce
 * steps, iterations, and internal analysis steps.
 *
 * The registry stores the relationship and a normalized summary only —
 * feature-specific orchestration state (plans, items, journals, cards) stays
 * in each feature's own store.
 *
 * Queries, row-to-record mapping and partial-update merging run in Rust
 * (`rust/core/src/store/task_group_domain.rs`), synchronously on the shared
 * database's writer connection, so calls join an enclosing
 * `NativeDatabase.transaction`. Records cross as JSON. There is no
 * JavaScript fallback.
 */

import { observed } from './observe';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { type NativeDatabase, nativeDatabaseHandle, withSqliteError } from './sqlite';

/**
 * Normalized group lifecycle. Feature-specific states (e.g. 'reducing',
 * 'grilling') belong in `extra.detailStatus`, not here. A stored status
 * outside this list reads as 'draft'.
 */
export type TaskGroupStatus = 'draft' | 'running' | 'completed' | 'failed' | 'cancelled';

/**
 * Group type for user-created chat folders. Folders reuse the task-group
 * tables but carry no run lifecycle, so this type deliberately has no client
 * task-group descriptor — it must never be rendered as a run header.
 */
export const CHAT_FOLDER_GROUP_TYPE = 'chat-folder';

/** One linked child of a task group. */
export interface TaskGroupChildLink {
    /** Child role within the group ('generation' | 'item' | 'reduce' | 'iteration' | 'grilling' | 'analyzer' | 'critic' | ...). */
    role: string;
    /** Queue task ID, when known. */
    taskId?: string;
    /** Process ID, when known (may be linked after the task starts). */
    processId?: string;
    /** Stable per-item key (For Each/Map Reduce item ID, Ralph iteration index, ...). */
    itemKey?: string;
    /** Optional ordering hint within the group (e.g. iteration number). */
    memberIndex?: number;
    /** ISO timestamp of when the link was first recorded. */
    linkedAt: string;
}

export interface TaskGroupRecord {
    groupId: string;
    workspaceId: string;
    /** Open group type: 'for-each' | 'map-reduce' | 'ralph' | 'dream' | future types. */
    type: string;
    title?: string;
    status: TaskGroupStatus;
    /** Hidden groups are linkage-only (e.g. Dream internals) — not rendered as chat-list groups. */
    hidden?: boolean;
    /** Process ID of the visible origin chat (generation chat, grilling chat). */
    originProcessId?: string;
    /**
     * Containing group, for group types that nest. Always undefined for the
     * run-style groups and for v1 chat folders, which are flat.
     */
    parentGroupId?: string;
    createdAt: string;
    updatedAt: string;
    completedAt?: string;
    /** Feature summary extras (itemCount, reduceStatus, detailStatus, loopCount, ...). */
    extra?: Record<string, unknown>;
}

/** Group record plus aggregated child links. */
export interface TaskGroupSummaryRecord extends TaskGroupRecord {
    childCount: number;
    children: TaskGroupChildLink[];
}

export interface ListTaskGroupsOptions {
    type?: string;
    status?: TaskGroupStatus | TaskGroupStatus[];
    /** Include hidden (linkage-only) groups. Default: false. */
    includeHidden?: boolean;
}

/** Fields `updateGroup` can change; `updatedAt` is required. */
export type TaskGroupUpdate = Partial<
    Pick<TaskGroupRecord, 'title' | 'status' | 'hidden' | 'originProcessId' | 'parentGroupId' | 'completedAt' | 'extra'>
> & { updatedAt: string };

/** The exact addon slice the task-group store requires. */
export interface NativeTaskGroupStoreAddon {
    NativeTaskGroupStoreHandle: typeof Bindings.NativeTaskGroupStoreHandle;
}

function isTaskGroupStoreAddon(addon: unknown): addon is NativeTaskGroupStoreAddon {
    const handle = (addon as NativeTaskGroupStoreAddon | null)?.NativeTaskGroupStoreHandle;
    // The last capability added; a binary without it predates the domain mapping.
    return typeof handle === 'function' && typeof handle.prototype?.updateGroupJson === 'function';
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

function parseOptional<T>(json: string | null): T | undefined {
    return json === null ? undefined : (JSON.parse(json) as T);
}

/** The task-group store over one shared database. */
export class SqliteTaskGroupStore {
    private readonly handle: Bindings.NativeTaskGroupStoreHandle;

    constructor(db: NativeDatabase) {
        this.handle = observed(new (loadNativeTaskGroupStore().NativeTaskGroupStoreHandle)(nativeDatabaseHandle(db)), 'taskGroup');
    }

    /**
     * INSERT a group, or update its mutable fields when it already exists.
     * `createdAt` is preserved on conflict; `updatedAt` always refreshes; an
     * omitted title, origin process or extra keeps the stored one.
     */
    upsertGroup(record: TaskGroupRecord): TaskGroupRecord {
        return parseOptional<TaskGroupSummaryRecord>(withSqliteError(() => this.handle.upsertGroupJson(JSON.stringify(record)))) as TaskGroupRecord;
    }

    /**
     * Partial-update a group's mutable fields (`extra` is shallow-merged).
     * Returns the updated record, or undefined when the group does not exist.
     */
    updateGroup(workspaceId: string, groupId: string, updates: TaskGroupUpdate): TaskGroupSummaryRecord | undefined {
        return parseOptional(withSqliteError(() => this.handle.updateGroupJson(workspaceId, groupId, JSON.stringify(updates))));
    }

    getGroup(workspaceId: string, groupId: string): TaskGroupSummaryRecord | undefined {
        return parseOptional(withSqliteError(() => this.handle.getGroupJson(workspaceId, groupId)));
    }

    /**
     * Locate a group by ID without knowing its workspace, optionally narrowed
     * to a group type. Chat-folder membership is written against the process's
     * own workspace, so a caller needs this to tell "no such folder" apart from
     * "that folder lives in another workspace" — two different HTTP statuses.
     */
    findGroupAnywhere(groupId: string, options?: { type?: string }): TaskGroupRecord | undefined {
        return parseOptional(withSqliteError(() => this.handle.findGroupAnywhereJson(groupId, options?.type)));
    }

    /** A workspace's groups with their children, most recently updated first. */
    listGroups(workspaceId: string, options?: ListTaskGroupsOptions): TaskGroupSummaryRecord[] {
        const statuses = options?.status === undefined
            ? []
            : Array.isArray(options.status) ? options.status : [options.status];
        return JSON.parse(withSqliteError(() => this.handle.listGroupsJson(workspaceId, {
            type: options?.type,
            statuses,
            includeHidden: options?.includeHidden === true,
        })));
    }

    /**
     * Record (or refresh) a child link. Matching precedence for upsert:
     * an existing row with the same taskId, then the same processId, then the
     * same (role, itemKey) when neither ID matched but the link carries an
     * itemKey with no IDs recorded yet. Otherwise a new row is inserted, so
     * retries of the same item legitimately add additional links.
     * `linkedAt` defaults to now.
     */
    linkChild(
        workspaceId: string,
        groupId: string,
        link: Omit<TaskGroupChildLink, 'linkedAt'> & { linkedAt?: string },
    ): void {
        withSqliteError(() => this.handle.linkChild(workspaceId, groupId, {
            role: link.role,
            taskId: link.taskId,
            processId: link.processId,
            itemKey: link.itemKey,
            memberIndex: link.memberIndex,
            linkedAt: link.linkedAt,
        }));
    }

    /** A group's children, by `memberIndex`, then insertion order. */
    getChildren(workspaceId: string, groupId: string): TaskGroupChildLink[] {
        return JSON.parse(withSqliteError(() => this.handle.getChildrenJson(workspaceId, groupId)));
    }

    /**
     * DELETE the member links a process holds in one group. Returns the number
     * of rows removed, so a caller can tell a real unfiling from a no-op.
     */
    unlinkChild(workspaceId: string, groupId: string, processId: string): number {
        return withSqliteError(() => this.handle.unlinkChild(workspaceId, groupId, processId));
    }

    /**
     * The group one process belongs to, optionally narrowed to a group type.
     * When a process is linked into several matching groups the most recent
     * link wins — callers that enforce single membership (chat folders) unlink
     * before linking, so this only matters for malformed data.
     */
    findMembership(
        workspaceId: string,
        processId: string,
        options?: { type?: string },
    ): { groupId: string; link: TaskGroupChildLink } | undefined {
        return parseOptional(withSqliteError(() => this.handle.findMembershipJson(workspaceId, processId, options?.type)));
    }

    /**
     * Every process membership in a workspace as a `processId -> groupId` map,
     * optionally narrowed to a group type. One query, so a list endpoint can
     * stamp membership onto its rows without a per-row lookup.
     */
    listMembershipsByProcess(workspaceId: string, options?: { type?: string }): Map<string, string> {
        const rows = withSqliteError(() => this.handle.listMemberships(workspaceId, options?.type));
        const byProcess = new Map<string, string>();
        // Oldest link first plus overwrite means the most recent link wins.
        for (const row of rows) byProcess.set(row.processId, row.groupId);
        return byProcess;
    }

    /**
     * DELETE a group and its member links in one transaction. Returns true when
     * the group existed. An orphaned member row would render a phantom count,
     * so the two deletes must not be separable.
     */
    removeGroup(workspaceId: string, groupId: string): boolean {
        return withSqliteError(() => this.handle.removeGroup(workspaceId, groupId));
    }
}

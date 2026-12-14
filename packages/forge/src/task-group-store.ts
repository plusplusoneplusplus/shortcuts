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
 * The queries run in Rust (coc-native's `NativeTaskGroupStore`),
 * synchronously on the shared connection; this class maps rows to records
 * and merges partial updates.
 */

import { type NativeDatabase, NativeTaskGroupStore } from '@plusplusoneplusplus/coc-native';

/**
 * Normalized group lifecycle. Feature-specific states (e.g. 'reducing',
 * 'grilling') belong in `extra.detailStatus`, not here.
 */
export type TaskGroupStatus = 'draft' | 'running' | 'completed' | 'failed' | 'cancelled';

/**
 * Group type for user-created chat folders. Folders reuse the task-group
 * tables but carry no run lifecycle, so this type deliberately has no client
 * task-group descriptor — it must never be rendered as a run header.
 */
export const CHAT_FOLDER_GROUP_TYPE = 'chat-folder';

export const TASK_GROUP_STATUSES: readonly TaskGroupStatus[] = ['draft', 'running', 'completed', 'failed', 'cancelled'];

export function isTaskGroupStatus(value: unknown): value is TaskGroupStatus {
    return typeof value === 'string' && (TASK_GROUP_STATUSES as readonly string[]).includes(value);
}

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

// ============================================================================
// Row types (snake_case, matching SQLite columns)
// ============================================================================

interface TaskGroupRow {
    workspace_id: string;
    group_id: string;
    type: string;
    title: string | null;
    status: string;
    hidden: number;
    origin_process_id: string | null;
    parent_group_id: string | null;
    created_at: string;
    updated_at: string;
    completed_at: string | null;
    extra: string | null;
}

interface TaskGroupMemberRow {
    id: number;
    workspace_id: string;
    group_id: string;
    role: string;
    task_id: string | null;
    process_id: string | null;
    item_key: string | null;
    member_index: number | null;
    linked_at: string;
}

function rowToRecord(row: TaskGroupRow): TaskGroupRecord {
    const record: TaskGroupRecord = {
        groupId: row.group_id,
        workspaceId: row.workspace_id,
        type: row.type,
        status: isTaskGroupStatus(row.status) ? row.status : 'draft',
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    };
    if (row.title !== null) record.title = row.title;
    if (row.hidden === 1) record.hidden = true;
    if (row.origin_process_id !== null) record.originProcessId = row.origin_process_id;
    if (row.parent_group_id !== null) record.parentGroupId = row.parent_group_id;
    if (row.completed_at !== null) record.completedAt = row.completed_at;
    if (row.extra !== null) {
        try {
            const parsed = JSON.parse(row.extra);
            if (parsed && typeof parsed === 'object') {
                record.extra = parsed as Record<string, unknown>;
            }
        } catch {
            // Ignore malformed extra payloads — relationship data stays usable.
        }
    }
    return record;
}

function memberRowToLink(row: TaskGroupMemberRow): TaskGroupChildLink {
    const link: TaskGroupChildLink = {
        role: row.role,
        linkedAt: row.linked_at,
    };
    if (row.task_id !== null) link.taskId = row.task_id;
    if (row.process_id !== null) link.processId = row.process_id;
    if (row.item_key !== null) link.itemKey = row.item_key;
    if (row.member_index !== null) link.memberIndex = row.member_index;
    return link;
}

// ============================================================================
// SqliteTaskGroupStore
// ============================================================================

export class SqliteTaskGroupStore {
    /** Task-group row queries, in Rust over the shared database. */
    private readonly native: NativeTaskGroupStore;

    constructor(db: NativeDatabase) {
        this.native = new NativeTaskGroupStore(db);
    }

    /**
     * INSERT a group, or update its mutable fields when it already exists.
     * `createdAt` is preserved on conflict; `updatedAt` always refreshes.
     */
    upsertGroup(record: TaskGroupRecord): TaskGroupRecord {
        this.native.upsertGroup({
            workspace_id: record.workspaceId,
            group_id: record.groupId,
            type: record.type,
            title: record.title ?? null,
            status: record.status,
            hidden: record.hidden ? 1 : 0,
            origin_process_id: record.originProcessId ?? null,
            parent_group_id: record.parentGroupId ?? null,
            created_at: record.createdAt,
            updated_at: record.updatedAt,
            completed_at: record.completedAt ?? null,
            extra: record.extra !== undefined ? JSON.stringify(record.extra) : null,
        });
        return this.getGroup(record.workspaceId, record.groupId) as TaskGroupRecord;
    }

    /**
     * Partial-update a group's mutable fields. Returns the updated record,
     * or undefined when the group does not exist.
     */
    updateGroup(
        workspaceId: string,
        groupId: string,
        updates: Partial<Pick<TaskGroupRecord, 'title' | 'status' | 'hidden' | 'originProcessId' | 'parentGroupId' | 'completedAt' | 'extra'>> & { updatedAt: string },
    ): TaskGroupSummaryRecord | undefined {
        const existing = this.getGroup(workspaceId, groupId);
        if (!existing) return undefined;

        const merged: TaskGroupRecord = {
            ...existing,
            title: updates.title !== undefined ? updates.title : existing.title,
            status: updates.status !== undefined ? updates.status : existing.status,
            hidden: updates.hidden !== undefined ? updates.hidden : existing.hidden,
            originProcessId: updates.originProcessId !== undefined ? updates.originProcessId : existing.originProcessId,
            parentGroupId: updates.parentGroupId !== undefined ? updates.parentGroupId : existing.parentGroupId,
            completedAt: updates.completedAt !== undefined ? updates.completedAt : existing.completedAt,
            extra: updates.extra !== undefined ? { ...existing.extra, ...updates.extra } : existing.extra,
            updatedAt: updates.updatedAt,
        };
        this.upsertGroup(merged);
        return this.getGroup(workspaceId, groupId);
    }

    getGroup(workspaceId: string, groupId: string): TaskGroupSummaryRecord | undefined {
        const found = this.native.getGroup(workspaceId, groupId);
        if (!found) return undefined;

        const children = (found.members as unknown as TaskGroupMemberRow[]).map(memberRowToLink);
        return { ...rowToRecord(found.group as unknown as TaskGroupRow), childCount: children.length, children };
    }

    /**
     * Locate a group by ID without knowing its workspace, optionally narrowed
     * to a group type. Chat-folder membership is written against the process's
     * own workspace, so a caller needs this to tell "no such folder" apart from
     * "that folder lives in another workspace" — two different HTTP statuses.
     */
    findGroupAnywhere(groupId: string, options?: { type?: string }): TaskGroupRecord | undefined {
        const row = this.native.findGroupAnywhere(groupId, options?.type) as unknown as TaskGroupRow | undefined;
        return row ? rowToRecord(row) : undefined;
    }

    listGroups(workspaceId: string, options?: ListTaskGroupsOptions): TaskGroupSummaryRecord[] {
        const statuses = options?.status === undefined
            ? []
            : Array.isArray(options.status) ? options.status : [options.status];
        const { groups, members } = this.native.listGroups(workspaceId, {
            type: options?.type,
            statuses,
            includeHidden: options?.includeHidden === true,
        });
        const rows = groups as unknown as TaskGroupRow[];
        if (rows.length === 0) return [];

        const memberRows = members as unknown as TaskGroupMemberRow[];
        const childrenByGroup = new Map<string, TaskGroupChildLink[]>();
        for (const memberRow of memberRows) {
            const links = childrenByGroup.get(memberRow.group_id);
            const link = memberRowToLink(memberRow);
            if (links) {
                links.push(link);
            } else {
                childrenByGroup.set(memberRow.group_id, [link]);
            }
        }

        return rows.map(row => {
            const children = childrenByGroup.get(row.group_id) ?? [];
            return { ...rowToRecord(row), childCount: children.length, children };
        });
    }

    /**
     * Record (or refresh) a child link. Matching precedence for upsert:
     * an existing row with the same taskId, then the same processId, then the
     * same (role, itemKey) when neither ID matched but the link carries an
     * itemKey with no IDs recorded yet. Otherwise a new row is inserted, so
     * retries of the same item legitimately add additional links.
     */
    linkChild(
        workspaceId: string,
        groupId: string,
        link: Omit<TaskGroupChildLink, 'linkedAt'> & { linkedAt?: string },
    ): void {
        const linkedAt = link.linkedAt ?? new Date().toISOString();
        this.native.linkChild(workspaceId, groupId, {
            role: link.role,
            taskId: link.taskId,
            processId: link.processId,
            itemKey: link.itemKey,
            memberIndex: link.memberIndex,
            linkedAt,
        });
    }

    getChildren(workspaceId: string, groupId: string): TaskGroupChildLink[] {
        const rows = this.native.getMemberRows(workspaceId, groupId) as unknown as TaskGroupMemberRow[];
        return rows.map(memberRowToLink);
    }

    /**
     * DELETE the member links a process holds in one group. Returns the number
     * of rows removed, so a caller can tell a real unfiling from a no-op.
     */
    unlinkChild(workspaceId: string, groupId: string, processId: string): number {
        return this.native.unlinkChild(workspaceId, groupId, processId);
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
        const row = this.native.findMembership(workspaceId, processId, options?.type) as unknown as TaskGroupMemberRow | undefined;
        if (!row) return undefined;
        return { groupId: row.group_id, link: memberRowToLink(row) };
    }

    /**
     * Every process membership in a workspace as a `processId -> groupId` map,
     * optionally narrowed to a group type. One query, so a list endpoint can
     * stamp membership onto its rows without a per-row lookup.
     */
    listMembershipsByProcess(workspaceId: string, options?: { type?: string }): Map<string, string> {
        const rows = this.native.listMemberships(workspaceId, options?.type);

        const byProcess = new Map<string, string>();
        for (const row of rows) {
            // Ascending order plus overwrite means the most recent link wins.
            byProcess.set(row.processId, row.groupId);
        }
        return byProcess;
    }

    /**
     * DELETE a group and its member links in one transaction. Returns true when
     * the group existed. An orphaned member row would render a phantom count,
     * so the two deletes must not be separable.
     */
    removeGroup(workspaceId: string, groupId: string): boolean {
        return this.native.removeGroup(workspaceId, groupId);
    }
}

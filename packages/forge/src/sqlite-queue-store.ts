/**
 * Persists queue tasks and per-repo queue state in the existing SQLite
 * database. The queries run in Rust (coc-native's `NativeQueueStore`),
 * synchronously on the shared connection; this class maps tasks to rows and
 * back.
 */

import { type NativeDatabase, NativeQueueStore } from '@plusplusoneplusplus/coc-native';
import type { QueuedTask, QueueStatus, PauseReason, QueueItem, PauseMarker, PauseDurationHours, PauseScope, TaskDelayMinutes, RepoGateState } from './queue/types';

// ============================================================================
// Row types (snake_case, matching SQLite columns)
// ============================================================================

interface QueueTaskRow {
    id: string;
    repo_id: string;
    folder_path: string | null;
    type: string;
    priority: string;
    status: string;
    created_at: number;
    started_at: number | null;
    completed_at: number | null;
    display_name: string | null;
    process_id: string | null;
    error: string | null;
    retry_count: number;
    concurrency_mode: string | null;
    frozen: number;
    frozen_until?: number | null;
    admitted: number;
    kind?: string | null;
    queue_position?: number | null;
    duration_hours?: number | null;
    scope?: string | null;
    bot_control?: string | null;
    payload: string;
    config: string;
    result: string | null;
}

export interface QueueRepoState {
    isPaused: boolean;
    pauseReason?: PauseReason;
    queuePaused?: boolean;
    queuePausedUntil?: number;
    autopilotPaused?: boolean;
    autopilotPausedUntil?: number;
    taskDelayMinutes?: TaskDelayMinutes;
    autopilotTaskDelayMinutes?: TaskDelayMinutes;
    prGate?: RepoGateState;
}

interface RepoStateRow {
    repo_id: string;
    is_paused: number;
    pause_reason: string | null;
    queue_paused?: number;
    queue_paused_until?: number | null;
    autopilot_paused?: number;
    autopilot_paused_until?: number | null;
    task_delay_minutes?: number | null;
    autopilot_task_delay_minutes?: number | null;
    pr_gate?: string | null;
}

// ============================================================================
// Serialization helpers
// ============================================================================

function normalizePauseDurationHours(value: number | null | undefined): PauseDurationHours | undefined {
    if (value === null || value === undefined) return undefined;
    if (Number.isFinite(value) && value > 0 && value <= 24) {
        return value;
    }
    throw new Error(`Invalid persisted pause marker durationHours: ${value}`);
}

/**
 * Hydrate a persisted pause-marker scope.
 *
 * Unlike `normalizePauseDurationHours` this never throws. A row written before
 * the column existed has no scope at all and stays that way — absent already
 * means `'all'`. A row with an unrecognised value falls back to `'all'`.
 */
function normalizePauseScope(value: string | null | undefined): PauseScope | undefined {
    if (value === null || value === undefined) return undefined;
    return value === 'autopilot' ? 'autopilot' : 'all';
}

function taskToRow(task: QueuedTask, queuePosition?: number): QueueTaskRow {
    return {
        id: task.id,
        repo_id: task.repoId ?? '',
        folder_path: task.folderPath ?? null,
        type: task.type,
        priority: task.priority,
        status: task.status,
        created_at: task.createdAt,
        started_at: task.startedAt ?? null,
        completed_at: task.completedAt ?? null,
        display_name: task.displayName ?? null,
        process_id: task.processId ?? null,
        error: task.error ?? null,
        retry_count: task.retryCount ?? 0,
        concurrency_mode: task.concurrencyMode ?? null,
        frozen: task.frozen ? 1 : 0,
        frozen_until: task.frozenUntil ?? null,
        admitted: task.admitted ? 1 : 0,
        kind: 'task',
        queue_position: queuePosition ?? null,
        duration_hours: null,
        scope: null,
        bot_control: task.botControl === undefined ? null : JSON.stringify(task.botControl),
        payload: JSON.stringify(task.payload),
        config: JSON.stringify(task.config),
        result: task.result !== undefined ? JSON.stringify(task.result) : null,
    };
}

function pauseMarkerToRow(marker: PauseMarker, repoId: string, queuePosition?: number): QueueTaskRow {
    return {
        id: marker.id,
        repo_id: marker.repoId ?? repoId,
        folder_path: null,
        type: 'pause-marker',
        priority: 'normal',
        status: 'queued',
        created_at: marker.createdAt,
        started_at: null,
        completed_at: null,
        display_name: null,
        process_id: null,
        error: null,
        retry_count: 0,
        concurrency_mode: null,
        frozen: 0,
        frozen_until: null,
        admitted: 0,
        kind: 'pause-marker',
        queue_position: queuePosition ?? null,
        duration_hours: marker.durationHours ?? null,
        scope: marker.scope ?? null,
        bot_control: null,
        payload: '{}',
        config: '{}',
        result: null,
    };
}

function rowToTask(row: QueueTaskRow): QueuedTask {
    const task: QueuedTask = {
        id: row.id,
        type: row.type,
        priority: row.priority as QueuedTask['priority'],
        status: row.status as QueuedTask['status'],
        createdAt: row.created_at,
        payload: JSON.parse(row.payload),
        config: JSON.parse(row.config),
    };

    if (row.repo_id) task.repoId = row.repo_id;
    if (row.folder_path !== null) task.folderPath = row.folder_path;
    if (row.started_at !== null) task.startedAt = row.started_at;
    if (row.completed_at !== null) task.completedAt = row.completed_at;
    if (row.display_name !== null) task.displayName = row.display_name;
    if (row.process_id !== null) task.processId = row.process_id;
    if (row.result !== null) task.result = JSON.parse(row.result);
    if (row.error !== null) task.error = row.error;
    if (row.retry_count !== 0) task.retryCount = row.retry_count;
    if (row.concurrency_mode !== null) task.concurrencyMode = row.concurrency_mode as QueuedTask['concurrencyMode'];
    if (row.frozen === 1) task.frozen = true;
    if (row.frozen_until !== null && row.frozen_until !== undefined) task.frozenUntil = row.frozen_until;
    if (row.admitted === 1) task.admitted = true;
    if (row.bot_control != null) task.botControl = JSON.parse(row.bot_control);

    return task;
}

function rowToQueueItem(row: QueueTaskRow): QueueItem {
    if (row.kind === 'pause-marker' || row.type === 'pause-marker') {
        const durationHours = normalizePauseDurationHours(row.duration_hours);
        const scope = normalizePauseScope(row.scope);
        return {
            kind: 'pause-marker',
            id: row.id,
            ...(row.repo_id ? { repoId: row.repo_id } : {}),
            createdAt: row.created_at,
            ...(durationHours !== undefined ? { durationHours } : {}),
            ...(scope !== undefined ? { scope } : {}),
        };
    }
    return rowToTask(row);
}

function pauseReasonToJson(r?: PauseReason): string | null {
    return r !== undefined ? JSON.stringify(r) : null;
}

function jsonToPauseReason(s: string | null): PauseReason | undefined {
    return s !== null ? (JSON.parse(s) as PauseReason) : undefined;
}

function repoGateToJson(gate?: RepoGateState): string | null {
    return gate === undefined ? null : JSON.stringify(gate);
}

function jsonToRepoGate(value: string | null | undefined): RepoGateState | undefined {
    return value === null || value === undefined ? undefined : JSON.parse(value) as RepoGateState;
}

function rowToRepoState(row: RepoStateRow): QueueRepoState {
    return {
        isPaused: row.is_paused === 1,
        pauseReason: jsonToPauseReason(row.pause_reason),
        queuePaused: row.queue_paused === 1,
        queuePausedUntil: row.queue_paused_until ?? undefined,
        autopilotPaused: row.autopilot_paused === 1,
        autopilotPausedUntil: row.autopilot_paused_until ?? undefined,
        taskDelayMinutes: row.task_delay_minutes ?? undefined,
        autopilotTaskDelayMinutes: row.autopilot_task_delay_minutes ?? undefined,
        prGate: jsonToRepoGate(row.pr_gate),
    };
}

// ============================================================================
// SqliteQueueStore
// ============================================================================

export interface SqliteQueueStoreOptions {
    db: NativeDatabase;
}

export class SqliteQueueStore {
    /** Queue row queries, in Rust over the shared database. */
    private readonly native: NativeQueueStore;

    constructor(db: NativeDatabase) {
        this.native = new NativeQueueStore(db);
    }

    // ── queue_tasks ──────────────────────────────────────────────────

    /** INSERT OR REPLACE a task row. Serializes payload/config/result to JSON. */
    upsertQueueTask(task: QueuedTask, queuePosition?: number): void {
        this.native.upsertQueueTask({ ...taskToRow(task, queuePosition) });
    }

    /** INSERT OR REPLACE any queued item row, including pause markers. */
    upsertQueueItem(item: QueueItem, repoId: string, queuePosition?: number): void {
        if ((item as PauseMarker).kind === 'pause-marker') {
            this.native.upsertQueueTask({ ...pauseMarkerToRow(item as PauseMarker, repoId, queuePosition) });
            return;
        }
        this.upsertQueueTask(item as QueuedTask, queuePosition);
    }

    /** DELETE a single task by id. No-op if not found. */
    removeQueueTask(id: string): void {
        this.native.removeQueueTask(id);
    }

    /**
     * SELECT tasks with optional filters.
     * If repoId is provided, filters by repo_id.
     * If statuses is provided (non-empty), filters by status IN (...).
     * Returns deserialized QueuedTask[].
     */
    getQueueTasks(repoId?: string, statuses?: QueueStatus[]): QueuedTask[] {
        const rows = this.native.getQueueTaskRows(repoId, statuses, true) as unknown as QueueTaskRow[];
        return rows.map(rowToTask);
    }

    /**
     * SELECT queued items with optional filters. Includes pause markers.
     */
    getQueueItems(repoId?: string, statuses?: QueueStatus[]): QueueItem[] {
        const rows = this.native.getQueueTaskRows(repoId, statuses, false) as unknown as QueueTaskRow[];
        return rows.map(rowToQueueItem);
    }

    /**
     * DELETE tasks. If repoId is provided, scoped to that repo.
     * Otherwise deletes all tasks.
     */
    clearQueueTasks(repoId?: string): void {
        this.native.clearQueueTasks(repoId);
    }

    // ── queue_repo_state ────────────────────────────────────────────

    /** SELECT queue_repo_state for a repo. Returns undefined if not found. */
    getQueueRepoState(repoId: string): QueueRepoState | undefined {
        const row = this.native.getQueueRepoStateRow(repoId) as unknown as RepoStateRow | undefined;
        return row ? rowToRepoState(row) : undefined;
    }

    /** INSERT OR REPLACE queue_repo_state. Serializes pauseReason to JSON. */
    setQueueRepoState(repoId: string, isPaused: boolean, pauseReason?: PauseReason): void {
        this.native.setQueueRepoState(repoId, isPaused, pauseReasonToJson(pauseReason));
    }

    /** Persist manager-level queue and autopilot pause state for this repo queue. */
    setQueueControlState(
        repoId: string,
        state: {
            queuePaused: boolean;
            queuePausedUntil?: number;
            autopilotPaused: boolean;
            autopilotPausedUntil?: number;
            taskDelayMinutes?: TaskDelayMinutes;
            autopilotTaskDelayMinutes?: TaskDelayMinutes;
        }
    ): void {
        this.native.setQueueControlState(repoId, {
            queuePaused: state.queuePaused,
            queuePausedUntil: state.queuePausedUntil,
            autopilotPaused: state.autopilotPaused,
            autopilotPausedUntil: state.autopilotPausedUntil,
            taskDelayMinutes: state.taskDelayMinutes,
            autopilotTaskDelayMinutes: state.autopilotTaskDelayMinutes,
        });
    }

    /** Persist or clear the active implement-plan chain gate for a repository. */
    setRepoGateState(repoId: string, gate?: RepoGateState): void {
        this.native.setRepoGateState(repoId, repoGateToJson(gate));
    }

    /** DELETE queue_repo_state row for a repo. No-op if not found. */
    removeQueueRepoState(repoId: string): void {
        this.native.removeQueueRepoState(repoId);
    }

    /** SELECT all queue_repo_state rows. Returns a Map keyed by repoId. */
    getAllQueueRepoStates(): Map<string, QueueRepoState> {
        const rows = this.native.getAllQueueRepoStateRows() as unknown as RepoStateRow[];
        const map = new Map<string, QueueRepoState>();
        for (const row of rows) {
            map.set(row.repo_id, rowToRepoState(row));
        }
        return map;
    }
}

/**
 * Persists queue tasks and per-repo queue state in the existing SQLite
 * database. The queries and the mapping between tasks and rows run in Rust
 * (coc-native's `NativeQueueStore`), synchronously on the shared connection;
 * this class types them with forge's queue types.
 */

import { type NativeDatabase, NativeQueueStore } from '@plusplusoneplusplus/coc-native';
import type { QueuedTask, QueueStatus, PauseReason, QueueItem, TaskDelayMinutes, RepoGateState } from './queue/types';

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

export class SqliteQueueStore {
    private readonly native: NativeQueueStore;

    constructor(db: NativeDatabase) {
        this.native = new NativeQueueStore(db);
    }

    // ── queue_tasks ──────────────────────────────────────────────────

    /** INSERT OR REPLACE a task row. */
    upsertQueueTask(task: QueuedTask, queuePosition?: number): void {
        this.native.upsertQueueTask(task, queuePosition);
    }

    /** INSERT OR REPLACE any queued item row, including pause markers. */
    upsertQueueItem(item: QueueItem, repoId: string, queuePosition?: number): void {
        this.native.upsertQueueItem(item, repoId, queuePosition);
    }

    /** DELETE a single task by id. No-op if not found. */
    removeQueueTask(id: string): void {
        this.native.removeQueueTask(id);
    }

    /** Tasks (no pause markers) in queue order, optionally of one repo and in the given statuses. */
    getQueueTasks(repoId?: string, statuses?: QueueStatus[]): QueuedTask[] {
        return this.native.getQueueTasks(repoId, statuses) as QueuedTask[];
    }

    /** Queued items in queue order, including pause markers. */
    getQueueItems(repoId?: string, statuses?: QueueStatus[]): QueueItem[] {
        return this.native.getQueueItems(repoId, statuses) as QueueItem[];
    }

    /** DELETE tasks of one repo, or all tasks. */
    clearQueueTasks(repoId?: string): void {
        this.native.clearQueueTasks(repoId);
    }

    // ── queue_repo_state ────────────────────────────────────────────

    /** A repo's queue state, or undefined if it has none. */
    getQueueRepoState(repoId: string): QueueRepoState | undefined {
        return this.native.getQueueRepoState(repoId) as QueueRepoState | undefined;
    }

    /** Set a repo's legacy pause flag and reason. */
    setQueueRepoState(repoId: string, isPaused: boolean, pauseReason?: PauseReason): void {
        this.native.setQueueRepoState(repoId, isPaused, pauseReason);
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
        this.native.setQueueControlState(repoId, state);
    }

    /** Persist or clear the active implement-plan chain gate for a repository. */
    setRepoGateState(repoId: string, gate?: RepoGateState): void {
        this.native.setRepoGateState(repoId, gate);
    }

    /** DELETE a repo's queue state. No-op if not found. */
    removeQueueRepoState(repoId: string): void {
        this.native.removeQueueRepoState(repoId);
    }

    /** Every repo's queue state, keyed by repoId. */
    getAllQueueRepoStates(): Map<string, QueueRepoState> {
        return this.native.getAllQueueRepoStates() as Map<string, QueueRepoState>;
    }
}

/**
 * Replaces the debounce+full-file-rewrite approach of the former JSON-based
 * queue persistence with incremental, synchronous SQLite row upserts via
 * SqliteQueueStore.
 *
 * Key differences from the former JSON persistence:
 * - No debounce — every change event produces an immediate SQLite write.
 * - No full-file rewrite — only the affected row(s) are upserted/deleted.
 * - No image blob externalisation — images stay inline in the payload JSON.
 * - History IS persisted — completed/failed/cancelled tasks are kept in SQLite
 *   and cleaned up on restart, except evidence for pending remote results.
 */

import type { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { SqliteQueueStore, toQueueProcessId, type TaskQueueManager, type QueueChangeEvent, type QueuedTask, type QueueItem, type PauseMarker } from '@plusplusoneplusplus/forge';
import type { MultiRepoQueueRouter } from './multi-repo-queue-router';
import { parseAutoProviderRoutingContext } from '../tasks/auto-provider-routing';

/**
 * What to do with tasks that were running when the server last stopped.
 * - `'fail'`: mark as failed
 * - `'requeue'`: re-enqueue at high priority
 * - `'requeue-if-retriable'`: requeue only when retryCount < retryAttempts; otherwise fail
 */
export type RestartPolicy = 'fail' | 'requeue' | 'requeue-if-retriable';

// ============================================================================
// Types
// ============================================================================

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled']);
function isTerminalStatus(status: string): boolean {
    return TERMINAL_STATUSES.has(status);
}

function isPauseMarker(item: QueueItem | undefined): item is PauseMarker {
    return (item as PauseMarker | undefined)?.kind === 'pause-marker';
}

export interface SqliteQueuePersistenceOptions {
    /** Policy for tasks that were running when the server last stopped (default: 'requeue-if-retriable'). */
    restartPolicy?: RestartPolicy;
    /** Exact destination task IDs (including buffered aliases) still needed for remote results. */
    getRetainedTerminalTaskIds?: (workspaceId: string) => ReadonlySet<string>;
}

/** Shape of the bridge's augmented queueChange event. */
interface BridgeQueueChangeEvent extends QueueChangeEvent {
    repoPath: string;
    repoId: string;
}

// ============================================================================
// SqliteQueuePersistence
// ============================================================================

export class SqliteQueuePersistence {
    private readonly bridge: MultiRepoQueueRouter;
    private readonly store: SqliteQueueStore;
    private readonly db: NativeDatabase;
    private readonly restartPolicy: RestartPolicy;
    private readonly getRetainedTerminalTaskIds?: SqliteQueuePersistenceOptions['getRetainedTerminalTaskIds'];

    /** Maps repoId → rootPath (persisted in queue_repo_paths table). */
    private readonly repoIdToPath = new Map<string, string>();

    private readonly bridgeChangeListener: (event: BridgeQueueChangeEvent) => void;
    private readonly repoPathChangeListener = (repoId: string, rootPath: string): void => {
        this.trackRepoPath(repoId, rootPath);
        this.repoIdToPath.set(repoId, rootPath);
    };

    constructor(
        bridge: MultiRepoQueueRouter,
        db: NativeDatabase,
        options?: SqliteQueuePersistenceOptions,
    ) {
        this.bridge = bridge;
        this.db = db;
        this.store = new SqliteQueueStore(db);
        this.restartPolicy = options?.restartPolicy ?? 'requeue-if-retriable';
        this.getRetainedTerminalTaskIds = options?.getRetainedTerminalTaskIds;

        this.ensureRepoPathsTable();

        this.bridgeChangeListener = (event: BridgeQueueChangeEvent) => {
            const { repoPath, repoId } = event;
            this.db.transaction(() => {
                this.trackRepoPath(repoId, repoPath);
                this.handleChange(repoId, repoPath, event);
            })();
            this.repoIdToPath.set(repoId, repoPath);
        };
        this.bridge.on('queueChange', this.bridgeChangeListener);
        this.bridge.on('repoPathChanged', this.repoPathChangeListener);
    }

    // ========================================================================
    // Public API
    // ========================================================================

    /**
     * Restore persisted queue state from SQLite.
     * Synchronous; retention policy may consult workspace admission files.
     */
    restore(): void {
        // 1. Load repo path mappings
        const pathRows = this.db.prepare('SELECT repo_id, root_path FROM queue_repo_paths').all() as Array<{ repo_id: string; root_path: string }>;
        for (const row of pathRows) {
            this.repoIdToPath.set(row.repo_id, row.root_path);
            this.bridge.registerRepoId(row.repo_id, row.root_path);
        }

        // 2. Restore per-repo pause states
        const repoStates = this.store.getAllQueueRepoStates();
        for (const [repoId, state] of repoStates) {
            const rootPath = this.repoIdToPath.get(repoId);
            if (!rootPath) continue;

            const now = Date.now();
            const queuePauseActive = state.queuePaused === true
                && (state.queuePausedUntil === undefined || state.queuePausedUntil > now);
            const autopilotPauseActive = state.autopilotPaused === true
                && (state.autopilotPausedUntil === undefined || state.autopilotPausedUntil > now);
            const hasTaskDelay = state.taskDelayMinutes !== undefined
                || state.autopilotTaskDelayMinutes !== undefined;

            if (state.isPaused || queuePauseActive || autopilotPauseActive || hasTaskDelay || state.prGate) {
                this.bridge.getOrCreateBridge(rootPath);
                const queueManager = this.bridge.registry.getQueueForRepo(rootPath);
                if (queueManager) {
                    if (state.isPaused) {
                        queueManager.pauseRepo(repoId, state.pauseReason);
                    }
                    if (queuePauseActive) {
                        queueManager.pause(state.queuePausedUntil);
                    }
                    if (autopilotPauseActive) {
                        queueManager.pauseAutopilot(state.autopilotPausedUntil);
                    }
                    if (state.taskDelayMinutes !== undefined) {
                        queueManager.setTaskDelayMinutes('all', state.taskDelayMinutes);
                    }
                    if (state.autopilotTaskDelayMinutes !== undefined) {
                        queueManager.setTaskDelayMinutes('autopilot', state.autopilotTaskDelayMinutes);
                    }
                    if (state.prGate) {
                        queueManager.restoreRepoGate(repoId, state.prGate);
                    }
                }
            }
            if (state.queuePaused && !queuePauseActive || state.autopilotPaused && !autopilotPauseActive) {
                this.store.setQueueControlState(repoId, {
                    queuePaused: queuePauseActive,
                    queuePausedUntil: queuePauseActive ? state.queuePausedUntil : undefined,
                    autopilotPaused: autopilotPauseActive,
                    autopilotPausedUntil: autopilotPauseActive ? state.autopilotPausedUntil : undefined,
                    taskDelayMinutes: state.taskDelayMinutes,
                    autopilotTaskDelayMinutes: state.autopilotTaskDelayMinutes,
                });
            }
        }

        // 3. Restore queued items and running tasks
        const queuedItems = this.store.getQueueItems(undefined, ['queued']);
        const runningTasks = this.store.getQueueTasks(undefined, ['running']);

        let totalRestored = 0;
        const repoItemGroups = new Map<string, QueueItem[]>();
        for (const item of queuedItems) {
            if (!isPauseMarker(item) && item.payload.context !== undefined) {
                item.payload.context = parseAutoProviderRoutingContext(item.payload.context);
            }
            const repoId = item.repoId ?? '';
            if (!repoItemGroups.has(repoId)) {
                repoItemGroups.set(repoId, []);
            }
            repoItemGroups.get(repoId)!.push(item);
        }

        for (const [repoId, repoItems] of repoItemGroups) {
            const rootPath = this.repoIdToPath.get(repoId);
            if (!rootPath) {
                process.stderr.write(
                    `[SqliteQueuePersistence] Warning: ${repoItems.length} queued item(s) with repoId='${repoId}' skipped — no root path mapping found in queue_repo_paths\n`
                );
                continue;
            }

            this.bridge.getOrCreateBridge(rootPath);
            const queueManager = this.bridge.registry.getQueueForRepo(rootPath);
            if (!queueManager) continue;

            for (const item of repoItems) {
                if (isPauseMarker(item) || item.payload.kind !== 'compact') continue;
                const compaction = { state: 'queued', taskId: item.id, priorStatus: 'completed',
                    startedAt: new Date(item.createdAt).toISOString(), customInstructions: item.payload.customInstructions };
                this.db.prepare(`UPDATE processes SET metadata = json_set(COALESCE(metadata, '{}'), '$.compaction', json(?))
                    WHERE id = ? AND workspace_id = ?`)
                    .run(JSON.stringify(compaction), item.processId, repoId);
            }
            queueManager.restoreQueueItems(repoItems);
            totalRestored += repoItems.length;
        }

        const repoRunningTaskGroups = new Map<string, QueuedTask[]>();
        for (const task of runningTasks) {
            if (task.payload.context !== undefined) {
                task.payload.context = parseAutoProviderRoutingContext(task.payload.context);
            }
            const repoId = task.repoId ?? '';
            if (!repoRunningTaskGroups.has(repoId)) {
                repoRunningTaskGroups.set(repoId, []);
            }
            repoRunningTaskGroups.get(repoId)!.push(task);
        }

        for (const [repoId, repoTasks] of repoRunningTaskGroups) {
            const rootPath = this.repoIdToPath.get(repoId);
            if (!rootPath) {
                process.stderr.write(
                    `[SqliteQueuePersistence] Warning: ${repoTasks.length} running task(s) with repoId='${repoId}' skipped — no root path mapping found in queue_repo_paths\n`
                );
                continue;
            }

            this.bridge.getOrCreateBridge(rootPath);
            const queueManager = this.bridge.registry.getQueueForRepo(rootPath);
            if (!queueManager) continue;

            for (const task of repoTasks) {
                totalRestored += this.restoreRunningTask(task, queueManager, repoId);
            }
        }

        if (totalRestored > 0) {
            process.stderr.write(
                `[SqliteQueuePersistence] Restored ${totalRestored} queue item(s) across ${repoItemGroups.size + repoRunningTaskGroups.size} repo group(s)\n`
            );
        }

        // Keep exact remote request evidence on disk, independently of capped history.
        const terminalTasks = this.store.getQueueTasks(undefined, ['completed', 'failed', 'cancelled']);
        const retainedByWorkspace = new Map<string, ReadonlySet<string> | undefined>();
        let cleaned = 0;
        for (const task of terminalTasks) {
            const workspaceId = task.repoId ?? '';
            if (!retainedByWorkspace.has(workspaceId)) {
                try {
                    retainedByWorkspace.set(workspaceId, this.retainedTerminalTaskIds(workspaceId));
                } catch {
                    // An unreadable ledger cannot authorize deleting its execution evidence.
                    retainedByWorkspace.set(workspaceId, undefined);
                    console.error('[SqliteQueuePersistence] Could not read remote terminal retention policy.');
                }
            }
            const retained = retainedByWorkspace.get(workspaceId);
            if (!retained || retained.has(task.id)) continue;
            this.store.removeQueueTask(task.id);
            cleaned++;
        }
        if (cleaned > 0) {
            process.stderr.write(
                `[SqliteQueuePersistence] Cleaned up ${cleaned} terminal task(s) from queue_tasks\n`
            );
        }
    }

    /** Read exact pending remote evidence without rehydrating queue history. */
    getRetainedTerminalTask(workspaceId: string, taskId: string): QueuedTask | undefined {
        if (!this.retainedTerminalTaskIds(workspaceId).has(taskId)) return undefined;
        return this.store.getQueueTasks(workspaceId, ['completed', 'failed', 'cancelled'])
            .find(task => task.id === taskId);
    }

    /**
     * Unsubscribe all change listeners. No flush needed — writes are synchronous.
     */
    dispose(): void {
        this.bridge.removeListener('queueChange', this.bridgeChangeListener);
        this.bridge.removeListener('repoPathChanged', this.repoPathChangeListener);
    }

    // ========================================================================
    // Private — repo path tracking
    // ========================================================================

    private ensureRepoPathsTable(): void {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS queue_repo_paths (
                repo_id   TEXT PRIMARY KEY,
                root_path TEXT NOT NULL
            )
        `);
    }

    private trackRepoPath(repoId: string, rootPath: string): void {
        if (this.repoIdToPath.get(repoId) === rootPath) return;
        this.db.prepare(
            'INSERT OR REPLACE INTO queue_repo_paths (repo_id, root_path) VALUES (?, ?)',
        ).run(repoId, rootPath);
    }

    // ========================================================================
    // Private — incremental change handler (no debounce)
    // ========================================================================

    private handleChange(repoId: string, rootPath: string, event: QueueChangeEvent): void {
        // Safety net: enrich task with repoId if missing (defense-in-depth)
        const task = event.task && !event.task.repoId ? { ...event.task, repoId } : event.task;

        switch (event.type) {
            case 'added':
            case 'updated':
            case 'frozen':
            case 'unfrozen':
            case 'admitted':
            case 'unadmitted':
                if (task) {
                    this.store.upsertQueueTask(task);
                }
                this.persistQueuedItems(repoId, rootPath);
                break;

            case 'pause-marker-added':
                this.persistQueuedItems(repoId, rootPath);
                break;

            case 'pause-marker-removed':
                if (event.taskId) {
                    this.store.removeQueueTask(event.taskId);
                }
                this.persistQueuedItems(repoId, rootPath);
                break;

            case 'removed':
                // Persist the task's final state for terminal result recovery.
                // Only persist terminal statuses — delete non-terminal removals (dequeue, removeTask).
                if (task && isTerminalStatus(task.status)) {
                    this.store.upsertQueueTask(task);
                } else if (event.taskId) {
                    this.store.removeQueueTask(event.taskId);
                }
                this.persistQueuedItems(repoId, rootPath);
                break;

            case 'cleared':
                this.store.clearQueueTasks(repoId);
                break;

            case 'paused':
            case 'resumed':
            case 'autopilot-paused':
            case 'autopilot-resumed':
            case 'task-delay-changed':
                this.persistQueueControlState(repoId, rootPath);
                break;

            case 'task-delay-skipped':
                // Skipping releases only the current wait; the repeating setting remains persisted.
                break;

            case 'repo-gate-activated':
            case 'repo-gate-updated':
            case 'repo-gate-released': {
                const queueManager = this.bridge.registry.getQueueForRepo(rootPath);
                this.store.setRepoGateState(repoId, queueManager?.getRepoGate(repoId));
                break;
            }

            case 'repo-paused':
            case 'repo-resumed': {
                const queueManager = this.bridge.registry.getQueueForRepo(rootPath);
                if (queueManager) {
                    const isPaused = queueManager.isRepoPaused(repoId);
                    const pauseReason = queueManager.getPauseReason(repoId);
                    this.store.setQueueRepoState(repoId, isPaused, pauseReason);
                }
                break;
            }

            case 'reordered': {
                this.persistQueuedItems(repoId, rootPath);
                break;
            }

            case 'drain-started':
            case 'drain-cancelled': {
                // Drain affects execution flow only — persist repo state in case it changed
                const queueManager = this.bridge.registry.getQueueForRepo(rootPath);
                if (queueManager) {
                    const isPaused = queueManager.isRepoPaused(repoId);
                    const pauseReason = queueManager.getPauseReason(repoId);
                    this.store.setQueueRepoState(repoId, isPaused, pauseReason);
                }
                break;
            }
        }
    }

    private persistQueueControlState(repoId: string, rootPath: string): void {
        const queueManager = this.bridge.registry.getQueueForRepo(rootPath);
        if (!queueManager) return;
        const stats = queueManager.getStats();
        this.store.setQueueControlState(repoId, {
            queuePaused: stats.isPaused,
            queuePausedUntil: stats.pausedUntil,
            autopilotPaused: stats.isAutopilotPaused,
            autopilotPausedUntil: stats.autopilotPausedUntil,
            taskDelayMinutes: stats.taskDelayMinutes,
            autopilotTaskDelayMinutes: stats.autopilotTaskDelayMinutes,
        });
    }

    private persistQueuedItems(repoId: string, rootPath: string): void {
        const queueManager = this.bridge.registry.getQueueForRepo(rootPath);
        if (!queueManager) return;

        queueManager.getQueueItems().forEach((item, index) => {
            if (isPauseMarker(item)) {
                this.store.upsertQueueItem({ ...item, repoId }, repoId, index);
                return;
            }
            const queuedTask = item.repoId ? item : { ...item, repoId };
            this.store.upsertQueueTask(queuedTask, index);
        });
    }

    // ========================================================================
    // Private — restore helpers
    // ========================================================================

    private retainedTerminalTaskIds(workspaceId: string): ReadonlySet<string> {
        return this.getRetainedTerminalTaskIds?.(workspaceId) ?? new Set<string>();
    }

    private restoreRunningTask(task: QueuedTask, queueManager: TaskQueueManager, repoId: string): number {
        if (task.payload.kind === 'compact') {
            // Provider mutation may already have succeeded. Never replay an interrupted compaction.
            const error = 'Compaction interrupted by server restart';
            this.db.transaction(() => {
                this.store.upsertQueueTask({ ...task, status: 'failed', error, completedAt: Date.now() });
                this.db.prepare(`UPDATE processes SET
                    status = CASE WHEN json_extract(metadata, '$.compaction.priorStatus') IN ('completed','failed','cancelled')
                        THEN json_extract(metadata, '$.compaction.priorStatus') ELSE 'completed' END,
                    metadata = json_set(metadata, '$.compaction.state', 'failed', '$.compaction.error', ?, '$.compaction.completedAt', ?)
                    WHERE id = ? AND workspace_id = ? AND json_extract(metadata, '$.compaction.taskId') = ?`)
                    .run(error, new Date().toISOString(), task.processId, repoId, task.id);
            })();
            return 0;
        }
        const policy = this.restartPolicy;
        // A chat that never wrote its process row has nothing to resume from and nothing the user can
        // open: dropping it loses the chat, so it always goes back in the queue.
        const neverStarted = task.type === 'chat' && task.payload.kind === 'chat' && !task.payload.processId
            && !this.isRetainedTerminal(task)
            && !this.db.prepare('SELECT 1 FROM processes WHERE id = ?').get(toQueueProcessId(task.id));
        const shouldRequeue = neverStarted ||
            policy === 'requeue' ||
            (policy === 'requeue-if-retriable' && (task.retryCount ?? 0) < (task.config?.retryAttempts ?? 0));

        if (shouldRequeue) {
            const chat = task.type === 'chat' && task.payload.kind === 'chat';
            let payload = task.payload;
            let processId = task.processId;
            if (chat && !payload.processId) {
                processId = toQueueProcessId(task.id);
                if (task.processId && task.processId !== processId) {
                    throw new Error('Restart chat process identity mismatch');
                }
                const existing = this.db.prepare(
                    "SELECT workspace_id, json_extract(metadata, '$.queueTaskId') AS queue_task_id, status FROM processes WHERE id = ?",
                ).get(processId) as { workspace_id: string; queue_task_id: string; status: string } | undefined;
                if (existing) {
                    if (existing.workspace_id !== repoId || payload.workspaceId !== repoId
                        || existing.queue_task_id !== task.id) {
                        throw new Error('Restart chat workspace or admission identity mismatch');
                    }
                    if (['cancelling', 'cancelled'].includes(existing.status)) {
                        this.settleInterruptedTask(task, 'cancelled');
                        return 0;
                    }
                    const firstUser = this.db.prepare(
                        "SELECT turn_index FROM conversation_turns WHERE process_id = ? AND role = 'user' ORDER BY turn_index LIMIT 1",
                    ).get(processId) as { turn_index: number } | undefined;
                    if (!firstUser) throw new Error('Restart chat origin turn is unavailable');
                    // Resume the admitted origin without inserting/replacing its process or user turn.
                    payload = { ...payload, processId, historyCutoffTurnIndex: firstUser.turn_index };
                }
            }
            const restore = () => {
                let restoredId: string;
                try {
                    restoredId = queueManager.enqueue({
                        ...(chat ? { id: task.id, processId } : {}),
                        type: task.type,
                        priority: 'high',
                        payload,
                        config: { ...task.config, processPredecessorId: task.config.processPredecessorId },
                        displayName: task.displayName,
                        repoId: task.repoId,
                        botControl: task.botControl,
                    });
                } catch (error) {
                    const admitted = chat ? queueManager.getTask(task.id) : undefined;
                    if (!admitted || admitted.status !== 'queued' || admitted.repoId !== repoId
                        || admitted.processId !== processId || admitted.payload !== payload
                        || admitted.botControl !== task.botControl) throw error;
                    console.error('[SqliteQueuePersistence] Restored chat observer failed; admission retained');
                    restoredId = task.id;
                }
                // Chat receipts identify a logical request, not an execution attempt.
                if (restoredId !== task.id) this.store.removeQueueTask(task.id);
            };
            if (chat) this.db.transaction(restore)();
            else restore();
            return 1;
        } else {
            // policy === 'fail' or not retriable — remove from queue
            this.settleInterruptedTask(task, 'failed');
            return 0;
        }
    }

    /** Whether a remote request still needs this task's terminal row; true when the policy can't be read. */
    private isRetainedTerminal(task: QueuedTask): boolean {
        try {
            return this.retainedTerminalTaskIds(task.repoId ?? '').has(task.id);
        } catch {
            console.error('[SqliteQueuePersistence] Could not read remote terminal retention policy.');
            return true;
        }
    }

    private settleInterruptedTask(task: QueuedTask, status: 'failed' | 'cancelled'): void {
        if (this.isRetainedTerminal(task)) {
            this.store.upsertQueueTask({
                ...task, status, completedAt: Date.now(),
                error: status === 'cancelled' ? 'Task cancelled before server restart' : 'Task interrupted by server restart',
            });
        } else {
            this.store.removeQueueTask(task.id);
        }
    }
}

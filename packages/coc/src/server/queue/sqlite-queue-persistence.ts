/**
 * Persists the queue in SQLite: every queue change event is written at once
 * (no debounce, only the affected rows), and a restart restores pause
 * states, queued items and interrupted running tasks. History is persisted
 * and cleaned up on restart, except evidence for pending remote results.
 *
 * The decisions and SQL run in Rust (coc-native's `NativeQueuePersistence`);
 * this class subscribes to the router's events, reads the queue managers'
 * state for them and applies the restore plans to the managers.
 *
 * When coc-server owns the queues it writes them (`queue-link.ts`): this class
 * then only restores, and stops writing once it has ({@link SqliteQueuePersistence.dispose}).
 */

import { NativeQueuePersistence, queueChangeKind, type NativeDatabase, type QueueChangeSnapshot } from '@plusplusoneplusplus/coc-native';
import { applyTaskAmendment, SqliteQueueStore, type TaskQueueManager, type QueueChangeEvent, type QueuedTask, type QueueItem, type PauseMarker } from '@plusplusoneplusplus/forge';
import type { MultiRepoQueueRouter } from './multi-repo-queue-router';
import { parseAutoProviderRoutingContext } from '../tasks/auto-provider-routing';

/**
 * What to do with tasks that were running when the server last stopped.
 * - `'fail'`: mark as failed
 * - `'requeue'`: re-enqueue at high priority
 * - `'requeue-if-retriable'`: requeue only when retryCount < retryAttempts; otherwise fail
 */
export type RestartPolicy = 'fail' | 'requeue' | 'requeue-if-retriable';

function isPauseMarker(item: QueueItem | undefined): item is PauseMarker {
    return (item as PauseMarker | undefined)?.kind === 'pause-marker';
}

export interface SqliteQueuePersistenceOptions {
    /** Policy for tasks that were running when the server last stopped (default: 'requeue-if-retriable'). */
    restartPolicy?: RestartPolicy;
    /** Exact destination task IDs (including buffered aliases) still needed for remote results. */
    getRetainedTerminalTaskIds?: (workspaceId: string) => ReadonlySet<string>;
    /** Set when coc-server writes the queues: resolves once it stored every change up to now. */
    stored?: () => Promise<void>;
}

/** Shape of the bridge's augmented queueChange event. */
interface BridgeQueueChangeEvent extends QueueChangeEvent {
    repoPath: string;
    repoId: string;
}

export class SqliteQueuePersistence {
    private readonly bridge: MultiRepoQueueRouter;
    private readonly store: SqliteQueueStore;
    private readonly db: NativeDatabase;
    private readonly native: NativeQueuePersistence;
    private readonly restartPolicy: RestartPolicy;
    private readonly getRetainedTerminalTaskIds?: SqliteQueuePersistenceOptions['getRetainedTerminalTaskIds'];

    /** Resolves once every queue change up to now is in the database. */
    readonly stored: () => Promise<void>;

    private readonly bridgeChangeListener: (event: BridgeQueueChangeEvent) => void;
    private readonly repoPathChangeListener = (repoId: string, rootPath: string): void => {
        this.native.repoPathChanged(repoId, rootPath);
    };

    constructor(
        bridge: MultiRepoQueueRouter,
        db: NativeDatabase,
        options?: SqliteQueuePersistenceOptions,
    ) {
        this.bridge = bridge;
        this.db = db;
        this.store = new SqliteQueueStore(db);
        this.native = new NativeQueuePersistence(db);
        this.restartPolicy = options?.restartPolicy ?? 'requeue-if-retriable';
        this.stored = options?.stored ?? (() => Promise.resolve());
        this.getRetainedTerminalTaskIds = options?.getRetainedTerminalTaskIds;

        this.bridgeChangeListener = (event: BridgeQueueChangeEvent) => {
            const { repoPath, repoId, type, taskId, task } = event;
            this.native.handleChange(repoId, repoPath, { type, taskId, task }, this.snapshot(type, repoId, repoPath));
        };
        this.bridge.on('queueChange', this.bridgeChangeListener);
        this.bridge.on('repoPathChanged', this.repoPathChangeListener);
    }

    /**
     * Restore persisted queue state from SQLite.
     * Synchronous; retention policy may consult workspace admission files.
     */
    restore(): void {
        for (const { repoId, rootPath } of this.native.loadRepoPaths()) {
            this.bridge.registerRepoId(repoId, rootPath);
        }

        for (const plan of this.native.repoControlPlans(Date.now())) {
            if (plan.apply) {
                this.bridge.getOrCreateBridge(plan.rootPath);
                const queueManager = this.bridge.registry.getQueueForRepo(plan.rootPath);
                if (queueManager) {
                    if (plan.pauseRepo) queueManager.pauseRepo(plan.repoId, plan.pauseReason as Parameters<TaskQueueManager['pauseRepo']>[1]);
                    if (plan.queuePauseActive) queueManager.pause(plan.queuePausedUntil);
                    if (plan.autopilotPauseActive) queueManager.pauseAutopilot(plan.autopilotPausedUntil);
                    if (plan.taskDelayMinutes !== undefined) {
                        queueManager.setTaskDelayMinutes('all', plan.taskDelayMinutes as Parameters<TaskQueueManager['setTaskDelayMinutes']>[1]);
                    }
                    if (plan.autopilotTaskDelayMinutes !== undefined) {
                        queueManager.setTaskDelayMinutes('autopilot', plan.autopilotTaskDelayMinutes as Parameters<TaskQueueManager['setTaskDelayMinutes']>[1]);
                    }
                    if (plan.prGate) queueManager.restoreRepoGate(plan.repoId, plan.prGate as Parameters<TaskQueueManager['restoreRepoGate']>[1]);
                }
            }
            if (plan.expiredFix) this.store.setQueueControlState(plan.repoId, plan.expiredFix);
        }

        const queuedGroups = this.native.queuedGroups<QueueItem>();
        const runningGroups = this.native.runningGroups<QueuedTask>();
        let totalRestored = 0;
        for (const group of queuedGroups) {
            for (const item of group.items) {
                if (!isPauseMarker(item) && item.payload.context !== undefined) {
                    applyTaskAmendment(item, { payload: { context: parseAutoProviderRoutingContext(item.payload.context) } });
                }
            }
            if (!group.rootPath) {
                process.stderr.write(
                    `[SqliteQueuePersistence] Warning: ${group.count} queued item(s) with repoId='${group.repoId}' skipped — no root path mapping found in queue_repo_paths\n`
                );
                continue;
            }
            this.bridge.getOrCreateBridge(group.rootPath);
            const queueManager = this.bridge.registry.getQueueForRepo(group.rootPath);
            if (!queueManager) continue;
            queueManager.restoreQueueItems(group.items);
            totalRestored += group.count;
        }

        for (const group of runningGroups) {
            for (const task of group.items) {
                if (task.payload.context !== undefined) {
                    applyTaskAmendment(task, { payload: { context: parseAutoProviderRoutingContext(task.payload.context) } });
                }
            }
            if (!group.rootPath) {
                process.stderr.write(
                    `[SqliteQueuePersistence] Warning: ${group.count} running task(s) with repoId='${group.repoId}' skipped — no root path mapping found in queue_repo_paths\n`
                );
                continue;
            }
            this.bridge.getOrCreateBridge(group.rootPath);
            const queueManager = this.bridge.registry.getQueueForRepo(group.rootPath);
            if (!queueManager) continue;
            for (const task of group.items) {
                totalRestored += this.restoreRunningTask(task, queueManager, group.repoId);
            }
        }

        if (totalRestored > 0) {
            process.stderr.write(
                `[SqliteQueuePersistence] Restored ${totalRestored} queue item(s) across ${queuedGroups.length + runningGroups.length} repo group(s)\n`
            );
        }

        // Keep exact remote request evidence on disk, independently of capped history.
        const retained = new Map<string, ReadonlySet<string>>();
        for (const workspaceId of this.native.terminalWorkspaces()) {
            try {
                retained.set(workspaceId, this.retainedTerminalTaskIds(workspaceId));
            } catch {
                // An unreadable ledger cannot authorize deleting its execution evidence.
                console.error('[SqliteQueuePersistence] Could not read remote terminal retention policy.');
            }
        }
        const cleaned = this.native.cleanTerminalTasks(retained);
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

    /** The queue manager state the event's kind persists. */
    private snapshot(type: string, repoId: string, rootPath: string): QueueChangeSnapshot {
        const kind = queueChangeKind(type);
        if (kind === 'none') return { hasManager: false };
        const queueManager = this.bridge.registry.getQueueForRepo(rootPath);
        if (!queueManager) return { hasManager: false };
        switch (kind) {
            case 'items':
                return { hasManager: true, items: queueManager.getQueueItems() };
            case 'control': {
                const stats = queueManager.getStats();
                return {
                    hasManager: true,
                    control: {
                        queuePaused: stats.isPaused,
                        queuePausedUntil: stats.pausedUntil,
                        autopilotPaused: stats.isAutopilotPaused,
                        autopilotPausedUntil: stats.autopilotPausedUntil,
                        taskDelayMinutes: stats.taskDelayMinutes,
                        autopilotTaskDelayMinutes: stats.autopilotTaskDelayMinutes,
                    },
                };
            }
            case 'gate':
                return { hasManager: true, gate: queueManager.getRepoGate(repoId) };
            case 'repo':
                return { hasManager: true, repoPaused: queueManager.isRepoPaused(repoId), pauseReason: queueManager.getPauseReason(repoId) };
        }
    }

    private retainedTerminalTaskIds(workspaceId: string): ReadonlySet<string> {
        return this.getRetainedTerminalTaskIds?.(workspaceId) ?? new Set<string>();
    }

    private restoreRunningTask(task: QueuedTask, queueManager: TaskQueueManager, repoId: string): number {
        const now = Date.now();
        let plan = this.native.planRunningRestore(task, repoId, this.restartPolicy, undefined, now);
        if (plan.action === 'need-retention') {
            plan = this.native.planRunningRestore(task, repoId, this.restartPolicy, this.isRetainedTerminal(task), now);
        }
        if (plan.action !== 'requeue') return 0;

        const chat = plan.chat;
        const processId = chat ? plan.processId : task.processId;
        const payload = plan.historyCutoffTurnIndex !== undefined
            // Resume the admitted origin without inserting/replacing its process or user turn.
            ? { ...task.payload, processId, historyCutoffTurnIndex: plan.historyCutoffTurnIndex }
            : task.payload;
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
}

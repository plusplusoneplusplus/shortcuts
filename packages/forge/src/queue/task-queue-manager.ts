/**
 * Manages a queue of tasks with priority-based ordering.
 *
 * In-memory storage only - queue resets when process restarts.
 *
 * The scheduling decisions (insertion position, which item runs next,
 * same-conversation dependency links, cooldown deadlines, gate promotion and
 * expiry sweeps) run in Rust, in a `NativeTaskQueueState` from coc-native,
 * which also holds the state they read: pauses and their deadlines,
 * cooldowns, drain mode, paused repositories, busy conversations, repository
 * gates, and the queue order and running set as each task's scheduling
 * fields and status. This class owns the task objects, which callers hold and
 * mutate by reference, keyed by the key each queued item got in the native
 * order; it re-syncs an item there whenever it changes a field the scheduler
 * reads. It also keeps history, pause reasons, events and rollback.
 *
 * Fields callers change directly on a task object are not seen until the
 * manager syncs that task again. The executor binds a running task to its
 * process that way (`processId`), so the running set is re-read when an
 * admission plans its dependency links, the one decision that reads it.
 */

import { EventEmitter } from 'events';
import {
    NativeTaskQueueState,
    type NativeQueueHistoryStatus,
    type NativeQueueItemKind,
    type NativeQueueSchedulerEntry,
} from '@plusplusoneplusplus/coc-native';
import type { BotControlMetadata } from '../ai/process-interfaces';
import {
    QueuedTask,
    PauseMarker,
    QueueItem,
    CreateTaskInput,
    TaskUpdate,
    QueueChangeEvent,
    QueueChangeType,
    QueueStats,
    PauseReason,
    PauseDurationHours,
    PauseScope,
    RepoGateState,
    TaskQueueManagerOptions,
    DEFAULT_QUEUE_MANAGER_OPTIONS,
    MAX_PAUSE_DURATION_HOURS,
    MAX_TASK_DELAY_MINUTES,
    generateTaskId,
    isValidPauseDurationHours,
    isValidTaskDelayMinutes,
} from './types';

// ============================================================================
// Helpers
// ============================================================================

/** Type guard: true when the queue item is a PauseMarker. */
function isPauseMarker(item: QueueItem): item is PauseMarker {
    return (item as PauseMarker).kind === 'pause-marker';
}

/** A task's status as the native order stores it. */
function statusOf(item: QueueItem): string | undefined {
    if (isPauseMarker(item)) return undefined;
    return typeof item.status === 'string' ? item.status : undefined;
}

/** A position as `Array.prototype.splice` reads it, for a value already clamped to the queue. */
function spliceIndex(index: number): number {
    return Math.trunc(index) || 0;
}

export class TaskQueueManager extends EventEmitter {
    /**
     * Queued tasks and pause markers, by the key the native order gave them.
     * The order itself (priority order for tasks, markers at absolute
     * positions) lives in `state`.
     */
    private items = new Map<number, QueueItem>();
    /** Each queued object's key; valid while `items` maps the key back to it. */
    private keys = new WeakMap<QueueItem, number>();
    /** Currently running tasks; `state` holds their fields in the same order. */
    private running: Map<string, QueuedTask> = new Map();
    /** History of completed/failed/cancelled tasks */
    private history: QueuedTask[] = [];
    /** The history statuses last handed to `state`, as JSON. */
    private historyStatusesJson = '[]';
    /**
     * Scheduling state, in Rust: the queue and autopilot pauses and their
     * deadlines, cooldowns between tasks (setting and the last task end per
     * scope), drain mode, paused repositories, the conversations running
     * tasks and unsettled executions own, the active implement-plan chain
     * gate (with its PR progress) for each repository, and the queue order,
     * running set and reachable history statuses. Mutators answer whether
     * anything changed; events are emitted here only then.
     */
    private readonly state = new NativeTaskQueueState();
    /** Callbacks waiting for the queue to become idle */
    private idleResolvers: Array<() => void> = [];
    /** Configuration options */
    private readonly options: Required<Omit<TaskQueueManagerOptions, 'getTaskRepoId' | 'isExclusive'>>;
    /** Per-repo pause reason (present when paused due to task failure). */
    private pauseReasons = new Map<string, PauseReason>();
    /** Function to extract repo ID from a task (injected) */
    private readonly getTaskRepoId?: (task: QueuedTask) => string | undefined;
    /** Optional function to classify a task as exclusive (for non-exclusive fast-path insertion) */
    private readonly isExclusiveFn?: (task: QueuedTask) => boolean;

    constructor(options: TaskQueueManagerOptions = {}) {
        super();
        const { getTaskRepoId, isExclusive, ...rest } = options;
        this.options = { ...DEFAULT_QUEUE_MANAGER_OPTIONS, ...rest };
        this.getTaskRepoId = getTaskRepoId;
        this.isExclusiveFn = isExclusive;
    }

    // ========================================================================
    // Core Operations
    // ========================================================================

    /**
     * Add a task to the queue
     * @param input Task input (without auto-generated fields)
     * @param options Insert a process boundary before queued successors, retaining
     * running ownership and publishing all dependency changes in one admission.
     * @returns The ID of the queued task
     */
    enqueue(input: CreateTaskInput, options?: { beforeQueuedProcessTasks?: boolean }): string {
        // Reject new tasks when in drain mode
        if (this.state.isDraining()) {
            throw new Error('Queue is draining — no new tasks accepted');
        }

        if (this.options.maxQueueSize > 0 && this.size() >= this.options.maxQueueSize) {
            throw new Error(`Queue is full (max size: ${this.options.maxQueueSize})`);
        }

        const task: QueuedTask = {
            ...input,
            config: input.config ?? {},
            id: input.id || generateTaskId(),
            status: 'queued',
            createdAt: Date.now(),
            retryCount: 0,
        };

        const repoId = this.resolveTaskRepoId(task);
        const successors = new Map<QueuedTask, QueuedTask['config']>();
        const beforeQueued = !!options?.beforeQueuedProcessTasks;
        const hasPredecessorKey = 'processPredecessorId' in task.config;
        if (task.processId && (beforeQueued || !hasPredecessorKey)) {
            // Dependencies retain admission order even when priority or UI reordering changes queue position.
            this.sweepExpiries();
            // The executor rebinds running tasks' processId in place.
            this.syncRunningTasks();
            const plan = this.state.planQueuedAdmission(task.processId, hasPredecessorKey, beforeQueued);
            if (plan.setPredecessor) {
                task.config = { ...task.config, processPredecessorId: plan.predecessorId ?? undefined };
            }
            for (const key of plan.heads) {
                const head = this.items.get(key) as QueuedTask;
                successors.set(head, head.config);
                head.config = { ...head.config, processPredecessorId: task.id };
                this.syncQueued(head);
            }
        }
        const hadGate = repoId !== undefined && this.state.hasRepoGate(repoId);
        this.insertTask(task);
        try {
            this.activateGateFromTask(task);
            this.emitChange('added', task);
        } catch (admissionError) {
            // Reject persistence before publishing successful admission.
            this.unqueue(task);
            for (const [successor, config] of successors) {
                successor.config = config;
                this.syncTask(successor);
            }
            const releasedGate = repoId !== undefined && !hadGate
                && this.state.repoGate(repoId)?.implementTaskId === task.id;
            if (releasedGate) this.state.releaseRepoGate(repoId);
            const errors: unknown[] = [admissionError];
            const rollbackEvents: QueueChangeType[] = ['removed'];
            if (releasedGate) rollbackEvents.push('repo-gate-released');
            for (const type of rollbackEvents) {
                try {
                    this.emitChange(type, type === 'removed' ? task : undefined);
                } catch (rollbackError) {
                    errors.push(rollbackError);
                }
            }
            if (errors.length > 1) {
                throw Object.assign(new Error('Queue admission failed and could not be fully rolled back'), { errors });
            }
            throw admissionError;
        }
        this.emit('taskAdded', task);

        return task.id;
    }

    /**
     * Remove and return the next eligible item from the queue.
     * Pause markers are returned (and consumed) when encountered in order.
     * Frozen tasks and tasks from paused repos are skipped.
     * @returns The next item, or undefined if queue is empty
     */
    dequeue(): QueueItem | undefined {
        this.sweepExpiries();
        const slot = this.state.pickQueued('dequeue', Date.now());
        if (slot === undefined) {
            return undefined;
        }
        const item = this.takeQueued(slot.key);
        if (isPauseMarker(item)) {
            // Markers are always eligible — return and consume
            this.emitChange('pause-marker-removed', undefined, item);
            this.emit('pause-marker-removed', item.id);
        }
        return item;
    }

    /**
     * Get the next eligible item without removing it.
     * Pause markers are returned when encountered in order.
     * Skips frozen tasks, tasks from paused repos, and non-admitted
     * exclusive tasks when autopilot is paused. Returns nothing while a
     * cooldown between tasks is still deferring the next start.
     * @returns The next eligible item, or undefined if none available
     */
    peek(): QueueItem | undefined {
        this.sweepExpiries();
        // A queue-wide cooldown holds everything back, like a pause; an
        // autopilot cooldown holds only autopilot/ralph work, so ask and
        // script tasks queued behind it keep flowing.
        const slot = this.state.pickQueued('peek', Date.now());
        return slot === undefined ? undefined : this.items.get(slot.key);
    }

    // ========================================================================
    // Queue Access
    // ========================================================================

    /** Keep conversation ownership until executor cleanup settles, including after cancellation. */
    beginExecution(task: QueuedTask): void {
        const processId = task.processId ?? task.payload.processId
            ?? (task.type === 'chat' ? `queue_${task.id}` : undefined);
        if (typeof processId === 'string') this.state.beginExecution(task.id, processId);
    }

    endExecution(taskId: string): void {
        this.state.endExecution(taskId);
    }

    /**
     * Get all tasks (queued + running + history)
     */
    getAll(): QueuedTask[] {
        this.sweepExpiries();
        return [
            ...this.queuedTasks(),
            ...Array.from(this.running.values()),
            ...this.history,
        ];
    }

    /**
     * Get all queue items in order, including pause markers.
     */
    getQueueItems(): Array<QueueItem> {
        this.sweepExpiries();
        return this.queueItems();
    }

    /**
     * Restore queued items from durable storage while preserving their stored
     * ids, timestamps, and order. Intended for startup hydration before work
     * resumes, so it does not emit queue mutation events.
     */
    restoreQueueItems(items: Array<QueueItem>): void {
        for (const item of items) {
            const copy: QueueItem = isPauseMarker(item) ? { ...item } : { ...item, status: 'queued' };
            this.place(this.state.pushQueued(this.project(copy), statusOf(copy)), copy);
        }
    }

    /**
     * Get all queued tasks (waiting for execution, excluding pause markers)
     */
    getQueued(): QueuedTask[] {
        this.sweepExpiries();
        return this.queuedTasks();
    }

    /**
     * Get all running tasks
     */
    getRunning(): QueuedTask[] {
        return Array.from(this.running.values());
    }

    /**
     * Get completed tasks from history
     */
    getCompleted(): QueuedTask[] {
        return this.history.filter(t => t.status === 'completed');
    }

    /**
     * Get failed tasks from history
     */
    getFailed(): QueuedTask[] {
        return this.history.filter(t => t.status === 'failed');
    }

    /**
     * Get cancelled tasks from history
     */
    getCancelled(): QueuedTask[] {
        return this.history.filter(t => t.status === 'cancelled');
    }

    /**
     * Get history (completed + failed + cancelled)
     */
    getHistory(): QueuedTask[] {
        return [...this.history];
    }

    /**
     * Get the number of queued tasks (excludes pause markers)
     */
    size(): number {
        return this.state.queuedTaskCount();
    }

    /**
     * Get queue statistics
     */
    getStats(): QueueStats {
        this.sweepExpiries();
        const state = this.state.snapshot();
        const taskCount = this.state.queuedTaskCount();
        const stats: QueueStats = {
            queued: taskCount,
            running: this.running.size,
            completed: this.history.filter(t => t.status === 'completed').length,
            failed: this.history.filter(t => t.status === 'failed').length,
            cancelled: this.history.filter(t => t.status === 'cancelled').length,
            total: taskCount + this.running.size + this.history.length,
            isPaused: state.paused,
            pausedUntil: state.pausedUntil,
            isDraining: state.draining,
            pausedRepos: state.pausedRepos,
            isAutopilotPaused: state.autopilotPaused,
            autopilotPausedUntil: state.autopilotPausedUntil,
        };
        const taskDelay = state.allDelayMinutes;
        if (taskDelay !== undefined) {
            stats.taskDelayMinutes = taskDelay;
            stats.taskDelayUntil = this.getTaskDelayUntil('all');
        }
        const autopilotTaskDelay = state.autopilotDelayMinutes;
        if (autopilotTaskDelay !== undefined) {
            stats.autopilotTaskDelayMinutes = autopilotTaskDelay;
            stats.autopilotTaskDelayUntil = this.getTaskDelayUntil('autopilot');
        }
        // Attach the first available pause reason (single-repo manager → at most one).
        if (this.pauseReasons.size > 0) {
            stats.pauseReason = this.pauseReasons.values().next().value;
        }
        return stats;
    }

    // ========================================================================
    // Task Operations
    // ========================================================================

    /**
     * Get a task by ID (searches all: queued, running, history)
     */
    getTask(id: string): QueuedTask | undefined {
        // Check queue (exclude pause markers)
        const queued = this.findQueued(id);
        if (queued) return queued.item as QueuedTask;

        const running = this.running.get(id);
        if (running) return running;

        return this.history.find(t => t.id === id);
    }

    /**
     * Update a task's properties
     * @param id Task ID
     * @param updates Partial updates to apply
     * @returns true if task was found and updated
     */
    updateTask(id: string, updates: TaskUpdate): boolean {
        const queued = this.findQueued(id);
        if (queued) {
            const task = queued.item as QueuedTask;
            Object.assign(task, updates);

            // Re-sort if priority changed
            if (updates.priority !== undefined) {
                this.takeQueued(queued.key);
                this.insertByPriority(task);
            } else {
                this.syncQueued(task);
            }

            this.emitChange('updated', task);
            this.emit('taskUpdated', task, updates);
            return true;
        }

        // Try to find in running
        const running = this.running.get(id);
        if (running) {
            Object.assign(running, updates);
            this.syncRunning(running);
            this.emitChange('updated', running);
            this.emit('taskUpdated', running, updates);
            return true;
        }

        const historyIndex = this.history.findIndex(t => t.id === id);
        if (historyIndex !== -1) {
            const task = this.history[historyIndex];
            Object.assign(task, updates);
            this.syncHistory();
            this.emitChange('updated', task);
            this.emit('taskUpdated', task, updates);
            return true;
        }

        return false;
    }

    /** Trusted lifecycle compare-and-set; public task updates cannot change control. */
    replaceBotControl(
        id: string,
        expected: BotControlMetadata | undefined,
        replacement: BotControlMetadata | undefined,
    ): void {
        const task = this.getTask(id);
        if (!task) throw new Error('Bot control queue task is unavailable');
        if (task.botControl !== expected) throw new Error('Bot control queue authority changed');
        if (expected === replacement) return;
        const apply = (control: BotControlMetadata | undefined) => {
            if (control === undefined) delete task.botControl;
            else task.botControl = control;
        };
        apply(replacement);
        try {
            this.emitChange('updated', task);
            this.emit('taskUpdated', task, {});
        } catch (error) {
            apply(expected);
            try {
                this.emitChange('updated', task);
            } catch (rollbackError) {
                throw Object.assign(new Error('Bot control queue update could not be rolled back'), {
                    errors: [error, rollbackError],
                });
            }
            throw error;
        }
    }

    /**
     * Remove a task from the queue (only works for queued tasks)
     * @param id Task ID
     * @returns true if task was found and removed
     */
    removeTask(id: string): boolean {
        const queued = this.findQueued(id);
        if (!queued) {
            return false;
        }

        const task = this.takeQueued(queued.key);
        this.emitChange('removed', task as QueuedTask);
        this.emit('taskRemoved', task);
        return true;
    }

    /**
     * Cancel a task (works for queued or running tasks)
     * @param id Task ID
     * @returns true if task was found and cancelled
     */
    cancelTask(id: string): boolean {
        // Try to cancel from queue
        const queued = this.findQueued(id);
        if (queued) {
            const task = this.takeQueued(queued.key) as QueuedTask;
            for (const successor of this.getQueued()) {
                if (successor.config.processPredecessorId === task.id) {
                    successor.config = { ...successor.config, processPredecessorId: task.config.processPredecessorId };
                    this.syncQueued(successor);
                    this.emitChange('updated', successor);
                }
            }
            task.status = 'cancelled';
            task.completedAt = Date.now();
            this.addToHistory(task);
            this.emitChange('removed', task);
            this.emit('taskCancelled', task);
            return true;
        }

        // Try to cancel running task
        const running = this.running.get(id);
        if (running) {
            if (running.config?.cancelRunning === false) return false;
            running.status = 'cancelled';
            running.completedAt = Date.now();
            this.running.delete(id);
            this.state.deleteRunning(id);
            if (running.processId) this.state.taskEnded(running.processId);
            this.addToHistory(running);
            this.recordTaskEnd(running);
            this.emitChange('updated', running);
            this.emit('taskCancelled', running);
            this.checkIdle();
            return true;
        }

        return false;
    }

    // ========================================================================
    // Task State Transitions (used by executor)
    // ========================================================================

    /**
     * Mark a task as started (moves from queue to running)
     * @param id Task ID
     * @returns The task if found and started
     */
    markStarted(id: string): QueuedTask | undefined {
        const queued = this.findQueued(id);
        if (!queued) {
            return undefined;
        }

        const task = this.takeQueued(queued.key) as QueuedTask;
        task.status = 'running';
        task.startedAt = Date.now();
        this.running.set(id, task);
        this.syncRunning(task);
        if (task.processId) this.state.taskStarted(task.processId);

        this.emitChange('updated', task);
        this.emit('taskStarted', task);
        return task;
    }

    /**
     * Mark a task as completed (moves from running to history)
     * @param id Task ID
     * @param result The result of execution
     * @returns The task if found and completed
     */
    markCompleted(id: string, result?: unknown): QueuedTask | undefined {
        const task = this.running.get(id);
        if (!task) {
            return undefined;
        }

        task.status = 'completed';
        task.completedAt = Date.now();
        task.result = result;
        this.running.delete(id);
        this.state.deleteRunning(id);
        if (task.processId) this.state.taskEnded(task.processId);
        this.addToHistory(task);

        this.recordTaskEnd(task);
        this.emitChange('updated', task);
        this.emit('taskCompleted', task, result);
        this.checkIdle();
        return task;
    }

    /**
     * Mark a task as failed (moves from running to history)
     * @param id Task ID
     * @param error The error that occurred
     * @returns The task if found and marked as failed
     */
    markFailed(id: string, error: Error | string): QueuedTask | undefined {
        const task = this.running.get(id);
        if (!task) {
            return undefined;
        }

        task.status = 'failed';
        task.completedAt = Date.now();
        task.error = typeof error === 'string' ? error : error.message;
        this.running.delete(id);
        this.state.deleteRunning(id);
        if (task.processId) this.state.taskEnded(task.processId);
        this.addToHistory(task);

        this.recordTaskEnd(task);
        this.emitChange('updated', task);
        this.emit('taskFailed', task, typeof error === 'string' ? new Error(error) : error);
        this.checkIdle();
        return task;
    }

    /**
     * Increment retry count and optionally re-queue the task
     * @param id Task ID
     * @param requeue Whether to re-queue the task
     * @returns The task if found
     */
    markRetry(id: string, requeue: boolean = true): QueuedTask | undefined {
        const task = this.running.get(id);
        if (!task) {
            return undefined;
        }

        task.retryCount = (task.retryCount || 0) + 1;

        if (requeue) {
            task.status = 'queued';
            task.startedAt = undefined;
            this.running.delete(id);
            this.state.deleteRunning(id);
            if (task.processId) this.state.taskEnded(task.processId);
            this.insertByPriority(task);
            this.emitChange('reordered', task);
        }

        return task;
    }

    /**
     * Move a completed/failed task from history back to the queue.
     * Used when a follow-up is enqueued for a completed chat task so the
     * parent task appears under "Queued" while the follow-up waits.
     *
     * @param id Task ID to requeue
     * @returns true if the task was found in history and moved to the queue
     */
    requeueFromHistory(id: string): boolean {
        const index = this.history.findIndex(t => t.id === id);
        if (index === -1) {
            return false;
        }

        const [task] = this.history.splice(index, 1);
        task.status = 'queued';
        task.startedAt = undefined;
        task.completedAt = undefined;
        task.result = undefined;
        task.error = undefined;
        this.syncHistory();
        this.insertTask(task);

        this.emitChange('updated', task);
        this.emit('taskUpdated', task, { status: 'queued' });
        return true;
    }

    /**
     * Move a queued task back to history as completed.
     * Reverses requeueFromHistory— used when a follow-up is cancelled
     * so the parent task returns to the completed section.
     *
     * @param id Task ID to return to history
     * @returns true if the task was found in the queue and moved to history
     */
    returnToHistory(id: string): boolean {
        const queued = this.findQueued(id);
        if (!queued) {
            return false;
        }

        const task = this.takeQueued(queued.key) as QueuedTask;
        task.status = 'completed';
        task.completedAt = Date.now();
        this.addToHistory(task);

        this.emitChange('updated', task);
        this.emit('taskUpdated', task, { status: 'completed' });
        return true;
    }

    /**
     * Re-activate a task from history (or queue) back to running state.
     * Used to reuse a completed task (e.g. a chat session receiving follow-ups)
     * instead of creating a separate task for each interaction.
     *
     * @param id Task ID to re-activate
     * @returns true if the task was found in history/queue and moved to running
     */
    reActivate(id: string): boolean {
        // Try history first (original path)
        const histIndex = this.history.findIndex(t => t.id === id);
        if (histIndex !== -1) {
            const [task] = this.history.splice(histIndex, 1);
            task.status = 'running';
            task.startedAt = Date.now();
            task.completedAt = undefined;
            task.result = undefined;
            task.error = undefined;
            this.running.set(id, task);
            this.syncRunning(task);
            this.syncHistory();
            if (task.processId) this.state.taskStarted(task.processId);

            this.emitChange('updated', task);
            this.emit('taskUpdated', task, { status: 'running', startedAt: task.startedAt });
            return true;
        }

        // Fallback: task may have been requeued via requeueFromHistory
        const queued = this.findQueued(id);
        if (queued) {
            const task = this.takeQueued(queued.key) as QueuedTask;
            task.status = 'running';
            task.startedAt = Date.now();
            this.running.set(id, task);
            this.syncRunning(task);
            if (task.processId) this.state.taskStarted(task.processId);

            this.emitChange('updated', task);
            this.emit('taskUpdated', task, { status: 'running', startedAt: task.startedAt });
            return true;
        }

        return false;
    }

    // ========================================================================
    // Freeze / Unfreeze
    // ========================================================================

    /**
     * Freeze a queued task so the executor skips it.
     * The task remains in its queue position with status 'queued'.
     *
     * With no duration the freeze is indefinite. With a duration the freeze
     * expires on its own — no timer is set, expiry is swept lazily on the next
     * `peek()` / `dequeue()` / `isPaused()`.
     *
     * @param id Task ID
     * @param durationHours Optional freeze length in hours, within (0, 24]
     * @returns true if the task was found in the queue and frozen
     * @throws RangeError if `durationHours` is outside (0, 24]
     */
    freezeTask(id: string, durationHours?: PauseDurationHours): boolean {
        if (durationHours !== undefined && !isValidPauseDurationHours(durationHours)) {
            throw new RangeError(
                `durationHours must be a number greater than 0 and at most ${MAX_PAUSE_DURATION_HOURS}`
            );
        }
        const task = this.findQueued(id)?.item as QueuedTask | undefined;
        if (!task) return false;
        task.frozen = true;
        task.frozenUntil = durationHours === undefined
            ? undefined
            : Date.now() + durationHours * 60 * 60 * 1000;
        this.syncQueued(task);
        this.emitChange('frozen', task);
        return true;
    }

    /**
     * Unfreeze a previously frozen task, making it eligible for execution again.
     * Clears both the flag and any timed-freeze expiry.
     * @param id Task ID
     * @returns true if the task was found in the queue and unfrozen
     */
    unfreezeTask(id: string): boolean {
        const task = this.findQueued(id)?.item as QueuedTask | undefined;
        if (!task || !task.frozen) return false;
        task.frozen = false;
        task.frozenUntil = undefined;
        this.syncQueued(task);
        this.emitChange('unfrozen', task);
        return true;
    }

    // ========================================================================
    // Admit / Unadmit (autopilot override)
    // ========================================================================

    /**
     * Admit a held autopilot task so it runs despite autopilot being paused.
     * @param id Task ID
     * @returns true if the task was found in the queue and admitted
     */
    admitTask(id: string): boolean {
        const task = this.findQueued(id)?.item as QueuedTask | undefined;
        if (!task) return false;
        task.admitted = true;
        this.syncQueued(task);
        this.emitChange('admitted', task);
        return true;
    }

    /**
     * Unadmit a previously admitted task, reverting it to held state.
     * @param id Task ID
     * @returns true if the task was found in the queue and unadmitted
     */
    unadmitTask(id: string): boolean {
        const task = this.findQueued(id)?.item as QueuedTask | undefined;
        if (!task || !task.admitted) return false;
        task.admitted = false;
        this.syncQueued(task);
        this.emitChange('unadmitted', task);
        return true;
    }

    // ========================================================================
    // Pause Markers
    // ========================================================================

    /**
     * Insert a pause marker at the given position in the queue.
     * When the executor reaches the marker, it pauses and discards it.
     *
     * @param afterIndex 0-based index of the item after which the marker is inserted.
     *   Pass -1 to insert at the very beginning.
     *   Values >= queue.length insert at the end.
     * @param durationHours Optional timed pause length; omitted means "until resumed".
     * @param scope What the marker pauses — `'all'` (default) or `'autopilot'`.
     * @returns The id of the newly created marker.
     */
    insertPauseMarker(
        afterIndex: number,
        durationHours?: PauseMarker['durationHours'],
        scope?: PauseMarker['scope'],
    ): string {
        const marker: PauseMarker = {
            kind: 'pause-marker',
            id: generateTaskId(),
            createdAt: Date.now(),
            ...(durationHours !== undefined ? { durationHours } : {}),
            ...(scope !== undefined ? { scope } : {}),
        };

        // Clamp insertion index
        const insertAt = Math.max(0, Math.min(afterIndex + 1, this.state.queuedLength()));
        this.place(this.state.insertQueuedAt(spliceIndex(insertAt), this.project(marker), undefined), marker);

        this.emitChange('pause-marker-added', undefined, marker);
        this.emit('pause-marker-added', marker);
        return marker.id;
    }

    /**
     * Remove a pause marker by id.
     * @returns true if the marker was found and removed
     */
    removePauseMarker(markerId: string): boolean {
        const found = this.findQueued(markerId, 'marker');
        if (!found) return false;

        const marker = this.takeQueued(found.key) as PauseMarker;
        this.emitChange('pause-marker-removed', undefined, marker);
        this.emit('pause-marker-removed', markerId);
        return true;
    }

    // ========================================================================
    // Reordering
    // ========================================================================

    /**
     * Move a task to the top of the queue (highest priority position)
     * @param id Task ID
     * @returns true if task was found and moved
     */
    moveToTop(id: string): boolean {
        const queued = this.findQueued(id);
        if (!queued || queued.index === 0) {
            return !!queued; // Already at top
        }

        const task = queued.item as QueuedTask;
        // The head once the task is out of the way (it sits further down).
        const head = this.items.get(this.state.queuedKeys()[0]) as QueuedTask;
        // Set to high priority and earliest timestamp to ensure it's first
        task.priority = 'high';
        task.createdAt = head.createdAt - 1;
        this.state.moveQueued(queued.index, 0);
        this.syncQueued(task);

        this.emitChange('reordered', task);
        return true;
    }

    /**
     * Move a task up one position in the queue
     * @param id Task ID
     * @returns true if task was found and moved
     */
    moveUp(id: string): boolean {
        const queued = this.findQueued(id);
        if (!queued || queued.index === 0) {
            return false;
        }

        // Swap with previous item
        this.state.moveQueued(queued.index, queued.index - 1);

        this.emitChange('reordered', queued.item as QueuedTask);
        return true;
    }

    /**
     * Move a task down one position in the queue
     * @param id Task ID
     * @returns true if task was found and moved
     */
    moveDown(id: string): boolean {
        const queued = this.findQueued(id);
        if (!queued || queued.index >= this.state.queuedLength() - 1) {
            return false;
        }

        // Swap with next item
        this.state.moveQueued(queued.index, queued.index + 1);

        this.emitChange('reordered', queued.item as QueuedTask);
        return true;
    }

    /**
     * Move a task to an arbitrary position in the queue (0-based index).
     * Does not mutate priority (unlike moveToTop).
     * @param id Task ID
     * @param targetIndex Desired 0-based index (clamped to valid range)
     * @returns true if the task was found (even if already at target), false if not found
     */
    moveToPosition(id: string, targetIndex: number): boolean {
        const queued = this.findQueued(id);
        if (!queued) return false;
        const clamped = Math.max(0, Math.min(targetIndex, this.state.queuedLength() - 1));
        if (queued.index === clamped) return true;
        this.state.moveQueued(queued.index, spliceIndex(clamped));
        this.emitChange('reordered', queued.item as QueuedTask);
        return true;
    }

    /**
     * Get the position of a task in the queue (1-based)
     * @param id Task ID
     * @returns Position (1-based) or -1 if not found
     */
    getPosition(id: string): number {
        const found = this.findQueued(id, 'any');
        return found ? found.index + 1 : -1;
    }

    // ========================================================================
    // Queue Control
    // ========================================================================

    /**
     * Pause queue processing
     * Running tasks continue, but no new tasks will be started
     */
    pause(until?: number): void {
        if (this.state.pause(this.normalizePauseUntil(until))) {
            this.emitChange('paused');
            this.emit('paused');
        }
    }

    /**
     * Resume queue processing
     */
    resume(): void {
        if (this.state.resume()) {
            this.emitChange('resumed');
            this.emit('resumed');
        }
    }

    /**
     * Check if queue is paused
     */
    isPaused(): boolean {
        this.sweepExpiries();
        return this.state.isPaused();
    }

    // ========================================================================
    // Autopilot Pause Control
    // ========================================================================

    /**
     * Pause autopilot — prevents new tasks from being enqueued automatically.
     * Running and already-queued tasks are unaffected.
     */
    pauseAutopilot(until?: number): void {
        if (this.state.pauseAutopilot(this.normalizePauseUntil(until))) {
            this.emitChange('autopilot-paused');
            this.emit('autopilot-paused');
        }
    }

    /**
     * Resume autopilot — allows automatic enqueuing to proceed again.
     * Clears any stale admitted flags on queued tasks.
     */
    resumeAutopilot(): void {
        if (this.state.resumeAutopilot()) {
            for (const item of this.items.values()) {
                if (!isPauseMarker(item)) {
                    (item as QueuedTask).admitted = false;
                }
            }
            this.state.clearQueuedAdmissions();
            this.emitChange('autopilot-resumed');
            this.emit('autopilot-resumed');
        }
    }

    /**
     * Check if autopilot is paused.
     */
    isAutopilotPaused(): boolean {
        this.sweepExpiries();
        return this.state.isAutopilotPaused();
    }

    // ========================================================================
    // Delay Between Tasks (repeating cooldown)
    // ========================================================================

    /**
     * Set the repeating cooldown between tasks for a scope.
     * `null` turns it off and releases any wait that is currently pending.
     *
     * @param scope `'all'` holds the whole queue; `'autopilot'` holds only
     *              autopilot/ralph work, mirroring the autopilot pause.
     * @param minutes Whole minutes in [1, 1440], or `null` for off.
     * @throws RangeError when `minutes` is outside that range.
     */
    setTaskDelayMinutes(scope: PauseScope, minutes: number | null): void {
        if (minutes !== null && !isValidTaskDelayMinutes(minutes)) {
            throw new RangeError(
                `Task delay must be an integer between 1 and ${MAX_TASK_DELAY_MINUTES} minutes, or null`
            );
        }
        if (this.state.setTaskDelayMinutes(scope, minutes)) {
            this.emitChange('task-delay-changed');
            this.emit('task-delay-changed', scope);
        }
    }

    /** Configured cooldown for a scope in minutes, or undefined when off. */
    getTaskDelayMinutes(scope: PauseScope): number | undefined {
        return this.state.taskDelayMinutes(scope);
    }

    /**
     * Epoch milliseconds when the scope's cooldown elapses, or undefined when
     * nothing is being held back — no matching task is queued, no cooldown is
     * configured, no task has ended yet, or the deadline already passed.
     *
     * The deadline is measured from the last task end, not from the moment the
     * next task is considered, so idle time counts toward the wait.
     */
    getTaskDelayUntil(scope: PauseScope, now = Date.now()): number | undefined {
        return this.state.queuedTaskDelayUntil(scope, now);
    }

    /**
     * Release a pending cooldown so the next task starts right away. The
     * configured delay is untouched and applies again after the next task ends.
     * No-op when nothing is pending.
     */
    skipTaskDelay(scope: PauseScope): void {
        if (!this.state.skipQueuedTaskDelay(scope, Date.now())) {
            return;
        }
        this.emitChange('task-delay-skipped');
        this.emit('task-delay-skipped', scope);
    }

    /**
     * Start the cooldown clock for a task that just ended, whether it
     * succeeded, failed, or was cancelled. The autopilot clock only moves for
     * autopilot/ralph work, matching which tasks an autopilot cooldown holds.
     */
    private recordTaskEnd(task: QueuedTask): void {
        this.state.recordTaskEnd(Date.now(), !!this.isExclusiveFn?.(task));
    }

    // ========================================================================
    // Per-Repo Pause Control
    // ========================================================================

    /**
     * Pause queue processing for a specific repository.
     * Tasks from this repo will remain in queue but won't be dequeued.
     */
    pauseRepo(repoId: string, reason?: PauseReason): void {
        if (this.state.pauseRepo(repoId)) {
            if (reason) {
                this.pauseReasons.set(repoId, reason);
            }
            this.emitChange('repo-paused');
            this.emit('repo-paused', repoId);
        }
    }

    /**
     * Resume queue processing for a specific repository.
     */
    resumeRepo(repoId: string): void {
        if (this.state.resumeRepo(repoId)) {
            this.pauseReasons.delete(repoId);
            this.emitChange('repo-resumed');
            this.emit('repo-resumed', repoId);
        }
    }

    /**
     * Check if a specific repository is paused.
     */
    isRepoPaused(repoId: string): boolean {
        return this.state.isRepoPaused(repoId);
    }

    /**
     * Get all paused repository IDs.
     */
    getPausedRepos(): string[] {
        return this.state.pausedRepos();
    }

    /**
     * Get the pause reason for a specific repository (if any).
     */
    getPauseReason(repoId: string): PauseReason | undefined {
        return this.pauseReasons.get(repoId);
    }

    // ========================================================================
    // Per-Repo Implement-Plan Gate
    // ========================================================================

    /** Return the active implement-plan chain gate for a repository. */
    getRepoGate(repoId: string): RepoGateState | undefined {
        return this.state.repoGate(repoId);
    }

    /** Return all active repository gates. */
    getRepoGates(): Map<string, RepoGateState> {
        return this.state.repoGates();
    }

    /**
     * Restore an active gate during startup hydration without emitting a
     * persistence event.
     */
    restoreRepoGate(repoId: string, gate: RepoGateState): void {
        this.state.restoreRepoGate(repoId, gate);
    }

    /** Record the checkout HEAD observed immediately before the implement task. */
    recordRepoGateBaseline(repoId: string, chainId: string, implementTaskId: string, baselineSha: string): boolean {
        return this.updateRepoGate(repoId, chainId, implementTaskId, { baselineSha });
    }

    /** Record the exact commit range observed immediately after the implement task. */
    recordRepoGateCompletion(
        repoId: string,
        chainId: string,
        implementTaskId: string,
        completion: Pick<RepoGateState, 'endSha' | 'commitShas' | 'implementProcessId' | 'outcome' | 'reason'>,
    ): boolean {
        return this.updateRepoGate(repoId, chainId, implementTaskId, completion);
    }

    /** Record PR-submit progress while retaining the gate for the merge watcher. */
    recordRepoGateSubmission(
        repoId: string,
        chainId: string,
        submission: Pick<RepoGateState, 'submissionStatus' | 'prUrl' | 'prNumber' | 'reason'>,
    ): boolean {
        return this.updateRepoGate(repoId, chainId, undefined, submission);
    }

    /**
     * Release a repository gate. When another gated launch is already queued,
     * promote its chain so gated launches in one repository stay serialized.
     * Supplying chainId prevents a stale watcher from releasing a newer gate.
     */
    releaseRepoGate(repoId: string, chainId?: string): boolean {
        const active = this.state.releaseRepoGate(repoId, chainId);
        if (!active) {
            return false;
        }

        this.emitChange('repo-gate-released');
        this.emit('repo-gate-released', repoId, active);

        const next = this.state.queuedGateSuccessor(repoId, active.chainId);
        if (next !== undefined) {
            this.activateGateFromTask(this.items.get(next) as QueuedTask);
        }
        return true;
    }

    // ========================================================================
    // Drain Mode
    // ========================================================================

    /**
     * Enter drain mode: stop accepting new tasks.
     * Existing queued and running tasks continue to completion.
     */
    enterDrainMode(): void {
        if (this.state.enterDrainMode()) {
            this.emitChange('drain-started');
            this.emit('drain-started');
            this.checkIdle();
        }
    }

    /**
     * Exit drain mode: re-enable normal task acceptance.
     */
    exitDrainMode(): void {
        if (this.state.exitDrainMode()) {
            this.idleResolvers = [];
            this.emitChange('drain-cancelled');
            this.emit('drain-cancelled');
        }
    }

    /**
     * Check if the queue is in drain mode.
     */
    isDraining(): boolean {
        return this.state.isDraining();
    }

    /**
     * Wait until the queue is idle (queued=0 and running=0).
     * Resolves immediately if already idle.
     */
    waitUntilIdle(): Promise<void> {
        const taskCount = this.state.queuedTaskCount();
        if (taskCount === 0 && this.running.size === 0) {
            return Promise.resolve();
        }
        return new Promise<void>((resolve) => {
            this.idleResolvers.push(resolve);
        });
    }

    /**
     * Get counts of queued and running tasks.
     */
    getTaskCounts(): { queued: number; running: number; total: number } {
        const taskCount = this.state.queuedTaskCount();
        return {
            queued: taskCount,
            running: this.running.size,
            total: taskCount + this.running.size,
        };
    }

    /**
     * Clear all queued tasks and markers (does not affect running or history)
     */
    clear(): void {
        const clearedItems = this.state.clearQueued().map(key => this.items.get(key) as QueueItem);
        this.items.clear();

        // Move tasks to history as cancelled; discard markers
        for (const item of clearedItems) {
            if (isPauseMarker(item)) continue;
            const task = item as QueuedTask;
            task.status = 'cancelled';
            task.completedAt = Date.now();
            this.addToHistory(task);
            this.emitChange('removed', task);
        }

        this.emitChange('cleared');
    }

    /**
     * Clear history
     */
    clearHistory(): void {
        this.history = [];
        this.syncHistory();
        this.emitChange('cleared');
    }

    /**
     * Remove a single entry from history by task ID.
     * @returns true if the entry was found and removed, false otherwise.
     */
    removeHistoryEntry(taskId: string): boolean {
        const index = this.history.findIndex(t => t.id === taskId);
        if (index === -1) { return false; }
        const [task] = this.history.splice(index, 1);
        this.syncHistory();
        this.emitChange('removed', task);
        return true;
    }

    /**
     * Force-fail all running tasks (e.g., stale processes killed externally).
     * Moves all running tasks to history with a failed status.
     * @param error Error message to set on the failed tasks
     * @returns The number of tasks force-failed
     */
    forceFailRunning(error: string = 'Task was force-failed (assumed stale)'): number {
        const runningTasks = Array.from(this.running.values());
        if (runningTasks.length === 0) {
            return 0;
        }

        for (const task of runningTasks) {
            task.status = 'failed';
            task.completedAt = Date.now();
            task.error = error;
            this.running.delete(task.id);
            this.state.deleteRunning(task.id);
            if (task.processId) this.state.taskEnded(task.processId);
            this.addToHistory(task);
            this.recordTaskEnd(task);
            this.emitChange('updated', task);
            this.emit('taskFailed', task, new Error(error));
        }

        this.checkIdle();
        return runningTasks.length;
    }

    /**
     * Force-fail a single running task by ID.
     * @param id Task ID
     * @param error Error message
     * @returns true if task was found and force-failed
     */
    forceFailTask(id: string, error: string = 'Task was force-failed (assumed stale)'): boolean {
        const task = this.running.get(id);
        if (!task) {
            return false;
        }

        task.status = 'failed';
        task.completedAt = Date.now();
        task.error = error;
        this.running.delete(id);
        this.state.deleteRunning(id);
        if (task.processId) this.state.taskEnded(task.processId);
        this.addToHistory(task);
        this.recordTaskEnd(task);
        this.emitChange('updated', task);
        this.emit('taskFailed', task, new Error(error));
        this.checkIdle();
        return true;
    }

    /**
     * Reset the queue manager (clears everything)
     */
    reset(): void {
        this.items.clear();
        this.running.clear();
        this.history = [];
        this.historyStatusesJson = '[]';
        // Pause reasons are left as they were, as before the state moved; the
        // state's reset clears the repository gates and the native order.
        this.state.reset();
        // Resolve any pending idle waiters since there's nothing left
        const resolvers = this.idleResolvers;
        this.idleResolvers = [];
        for (const resolve of resolvers) {
            resolve();
        }
        this.emitChange('cleared');
    }

    // ========================================================================
    // Private Helpers
    // ========================================================================

    /**
     * Check if queue is idle and resolve pending waiters
     */
    private checkIdle(): void {
        const taskCount = this.state.queuedTaskCount();
        if (taskCount === 0 && this.running.size === 0 && this.idleResolvers.length > 0) {
            const resolvers = this.idleResolvers;
            this.idleResolvers = [];
            for (const resolve of resolvers) {
                resolve();
            }
        }
    }

    private resolveTaskRepoId(task: QueuedTask): string | undefined {
        return this.getTaskRepoId?.(task) ?? task.repoId;
    }

    private activateGateFromTask(task: QueuedTask): void {
        const chainId = task.config?.prGate?.chainId;
        const repoId = this.resolveTaskRepoId(task);
        if (typeof chainId !== 'string' || typeof repoId !== 'string') {
            return;
        }
        const gate = this.state.activateRepoGate(repoId, chainId, task.id);
        if (!gate) {
            return;
        }
        this.emitChange('repo-gate-activated');
        this.emit('repo-gate-activated', repoId, gate);
    }

    /**
     * Merge `updates` (like `Object.assign`) into the gate when it is
     * `chainId`'s and, given `implementTaskId`, that task's.
     */
    private updateRepoGate(
        repoId: string,
        chainId: string,
        implementTaskId: string | undefined,
        updates: Partial<Omit<RepoGateState, 'chainId' | 'implementTaskId'>>,
    ): boolean {
        const gate = this.state.updateRepoGate(repoId, chainId, implementTaskId, updates);
        if (!gate) {
            return false;
        }
        this.emitChange('repo-gate-updated');
        this.emit('repo-gate-updated', repoId, gate);
        return true;
    }

    /**
     * Route a newly admitted (or requeued-from-history) task to its position:
     * queue barriers, then session continuations ahead of unrelated exclusive
     * work, then non-exclusive tasks ahead of the exclusive backlog, then
     * priority order.
     */
    private insertTask(task: QueuedTask): void {
        this.place(this.state.insertQueued(this.project(task), statusOf(task), true), task);
    }

    /**
     * Insert a task by priority (FIFO within a priority). Markers are
     * transparent, except that a task with respectQueueBarriers never goes
     * ahead of the last pause marker.
     */
    private insertByPriority(task: QueuedTask): void {
        this.place(this.state.insertQueued(this.project(task), statusOf(task), false), task);
    }

    /** Record `item` as the object queued under `key`. */
    private place(key: number, item: QueueItem): void {
        this.items.set(key, item);
        this.keys.set(item, key);
    }

    /** Remove and return the queued item with `key`. */
    private takeQueued(key: number): QueueItem {
        const item = this.items.get(key) as QueueItem;
        this.state.removeQueued(key);
        this.items.delete(key);
        return item;
    }

    /** The queued key of `item`, while it is queued. */
    private keyOf(item: QueueItem): number | undefined {
        const key = this.keys.get(item);
        return key !== undefined && this.items.get(key) === item ? key : undefined;
    }

    /** Remove `item` from the queue if it is still there. */
    private unqueue(item: QueueItem): void {
        const key = this.keyOf(item);
        if (key !== undefined) this.takeQueued(key);
    }

    /** The first queued item of `kind` with `id`, its key and its index. */
    private findQueued(
        id: string,
        kind: NativeQueueItemKind = 'task',
    ): { key: number; index: number; item: QueueItem } | undefined {
        const slot = this.state.findQueued(id, kind);
        return slot && { ...slot, item: this.items.get(slot.key) as QueueItem };
    }

    /** Queued tasks and pause markers, in order. */
    private queueItems(): QueueItem[] {
        return this.state.queuedKeys().map(key => this.items.get(key) as QueueItem);
    }

    private queuedTasks(): QueuedTask[] {
        return this.queueItems().filter((item): item is QueuedTask => !isPauseMarker(item));
    }

    /** Re-read a queued item's scheduling fields into the native order. */
    private syncQueued(item: QueueItem): void {
        const key = this.keyOf(item);
        if (key !== undefined) this.state.syncQueued(key, this.project(item), statusOf(item));
    }

    /** Re-read a running task's scheduling fields into the native running set. */
    private syncRunning(task: QueuedTask): void {
        this.state.setRunning(this.project(task), statusOf(task));
    }

    private syncRunningTasks(): void {
        for (const task of this.running.values()) this.syncRunning(task);
    }

    /** Re-read a task wherever it is: queued, running or in history. */
    private syncTask(task: QueuedTask): void {
        if (this.keyOf(task) !== undefined) this.syncQueued(task);
        else if (this.running.get(task.id) === task) this.syncRunning(task);
        else if (this.history.includes(task)) this.syncHistory();
    }

    /**
     * Hand the native order the history statuses a predecessor lookup can
     * reach that hold a successor back: per id, the newest entry's status
     * when it is `queued` or `running`. Pushed only when they change.
     */
    private syncHistory(): void {
        const seen = new Set<string>();
        const statuses: NativeQueueHistoryStatus[] = [];
        for (const task of this.history) {
            if (seen.has(task.id)) continue;
            seen.add(task.id);
            if (task.status === 'queued' || task.status === 'running') {
                statuses.push({ id: task.id, status: task.status });
            }
        }
        const json = JSON.stringify(statuses);
        if (json === this.historyStatusesJson) return;
        this.historyStatusesJson = json;
        this.state.setHistoryStatuses(statuses);
    }

    /**
     * The fields the Rust scheduler reads from one queue item. The status of
     * a task's predecessor is derived from the native order.
     */
    private project(item: QueueItem): NativeQueueSchedulerEntry {
        if (isPauseMarker(item)) {
            return { marker: true, id: item.id };
        }
        const task = item as QueuedTask;
        const config = task.config as QueuedTask['config'] | undefined;
        const entry: NativeQueueSchedulerEntry = {
            id: task.id,
            frozen: !!task.frozen,
            admitted: !!task.admitted,
            respectBarriers: !!config?.respectQueueBarriers,
        };
        if (typeof task.priority === 'string') entry.priority = task.priority;
        if (typeof task.createdAt === 'number') entry.createdAt = task.createdAt;
        if (typeof task.processId === 'string' && task.processId) entry.processId = task.processId;
        const owner = task.processId ?? task.payload?.processId
            ?? (task.type === 'chat' ? `queue_${task.id}` : undefined);
        if (typeof owner === 'string') entry.ownerProcessId = owner;
        const predecessorId = config?.processPredecessorId;
        if (typeof predecessorId === 'string') entry.predecessorId = predecessorId;
        if (typeof task.frozenUntil === 'number') entry.frozenUntil = task.frozenUntil;
        if (this.isExclusiveFn) entry.exclusive = !!this.isExclusiveFn(task);
        const injectedRepoId = this.getTaskRepoId?.(task);
        const repoId = injectedRepoId ?? task.repoId;
        if (typeof repoId === 'string' && repoId) entry.repoId = repoId;
        if (typeof injectedRepoId === 'string' && injectedRepoId) {
            entry.pausedRepoId = injectedRepoId;
        }
        const chainId = config?.prGate?.chainId;
        if (typeof chainId === 'string') entry.chainId = chainId;
        if (typeof task.continuationOfSessionId === 'string' && task.continuationOfSessionId) {
            entry.continuationOf = task.continuationOfSessionId;
        }
        return entry;
    }

    /**
     * Add a task to history, respecting max history size
     */
    private addToHistory(task: QueuedTask): void {
        if (!this.options.keepHistory) {
            return;
        }

        this.history.unshift(task);

        // Trim history if needed
        if (this.history.length > this.options.maxHistorySize) {
            this.history = this.history.slice(0, this.options.maxHistorySize);
        }
        this.syncHistory();
    }

    private normalizePauseUntil(until: number | undefined): number | undefined {
        return typeof until === 'number' && Number.isFinite(until) ? until : undefined;
    }

    /**
     * Lazy sweep of everything that expires on a wall-clock deadline: timed
     * queue/autopilot pauses, then timed per-task freezes (unfrozen in place,
     * keeping their position). No timers are involved — this runs from the
     * read paths.
     */
    private sweepExpiries(now = Date.now()): void {
        const sweep = this.state.sweepQueued(now);
        const thawed = sweep.unfreeze.map(key => this.items.get(key) as QueuedTask);
        if (sweep.resume) this.resume();
        if (sweep.resumeAutopilot) this.resumeAutopilot();
        for (const task of thawed) {
            task.frozen = false;
            task.frozenUntil = undefined;
            this.syncQueued(task);
            this.emitChange('unfrozen', task);
        }
    }

    /**
     * Emit a queue change event
     */
    private emitChange(type: QueueChangeType, task?: QueuedTask, item?: QueueItem): void {
        const event: QueueChangeEvent = {
            type,
            taskId: task?.id ?? item?.id,
            task,
            item,
            timestamp: Date.now(),
        };
        this.emit('change', event);
    }
}

export function createTaskQueueManager(
    options?: TaskQueueManagerOptions
): TaskQueueManager {
    return new TaskQueueManager(options);
}

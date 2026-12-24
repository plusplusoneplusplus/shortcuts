/**
 * Executes tasks from the queue with configurable concurrency.
 *
 * The bookkeeping runs in Rust, in a `NativeQueueExecutorState` from
 * coc-native: the shared and exclusive concurrency slots and the options
 * that size them (a given `maxConcurrency` sizes whichever of the other two
 * is not given), and the cancel marks cancelled tasks leave. So do the rules
 * for when a failed task is retried, how long a task may run, and when a
 * pause marker's pause ends. This class keeps the async dispatch loop, the
 * timers and the events.
 *
 * With a `dispatcher` there is no loop, no slots and no retries here: it picks
 * each task and pause marker, has it started with {@link QueueExecutor.startItem}
 * and run with {@link QueueExecutor.runTask}, and ends it in the queue itself.
 */

import { EventEmitter } from 'events';
import {
    NativeQueueExecutorState,
    forgeQueueFailurePlan,
    forgeQueueMarkerPauseUntil,
    forgeQueueTaskTimeout,
} from '@plusplusoneplusplus/coc-native';
import { CancellationError } from '@plusplusoneplusplus/coc-core/runtime/cancellation';
import { TaskQueueManager } from './task-queue-manager';
import {
    QueuedTask,
    PauseMarker,
    TaskExecutor,
    TaskExecutionResult,
    QueueDispatcher,
    QueueExecutorOptions,
} from './types';

/** Defaults for the options the loop reads; the concurrency defaults live in Rust. */
const DEFAULT_LOOP_OPTIONS = {
    autoStart: true,
    isExclusive: (() => true) as (task: QueuedTask) => boolean,
    initialDelayMs: 0,
};

export class QueueExecutor extends EventEmitter {
    /** The queue manager to pull tasks from */
    private readonly queueManager: TaskQueueManager;
    /** The task executor implementation */
    private readonly taskExecutor: TaskExecutor;
    /** Concurrency slots, their options and the cancel marks, in Rust */
    private readonly state: NativeQueueExecutorState;
    /** Policy callback to classify tasks */
    private readonly isExclusive: (task: QueuedTask) => boolean;
    /** Whether the executor is running */
    private running = false;
    /** Whether stop was requested */
    private stopRequested = false;
    /** Loop configuration */
    private readonly options: typeof DEFAULT_LOOP_OPTIONS;
    /** Processing loop promise */
    private processingPromise: Promise<void> | null = null;
    /** Picks what starts, in place of the loop */
    private readonly dispatcher?: QueueDispatcher;
    /** The work that goes on for each task, also once the task has ended or timed out. */
    private readonly work = new Map<string, Promise<void>>();

    constructor(
        queueManager: TaskQueueManager,
        taskExecutor: TaskExecutor,
        options: QueueExecutorOptions = {}
    ) {
        super();
        this.queueManager = queueManager;
        this.taskExecutor = taskExecutor;
        this.state = new NativeQueueExecutorState(options);
        this.options = { ...DEFAULT_LOOP_OPTIONS, ...options } as typeof DEFAULT_LOOP_OPTIONS;
        this.isExclusive = this.options.isExclusive;
        this.dispatcher = options.dispatcher;

        // Listen to queue events
        this.setupQueueListeners();

        if (this.options.autoStart) {
            this.start();
        }
    }

    // ========================================================================
    // Lifecycle
    // ========================================================================

    /**
     * Start processing tasks from the queue
     */
    start(): void {
        if (this.running) {
            return;
        }

        this.running = true;
        this.stopRequested = false;
        this.emit('started');

        if (this.dispatcher) {
            this.dispatcher.started(this.options.initialDelayMs, this.getSharedConcurrency(), this.getExclusiveConcurrency());
            return;
        }
        this.processingPromise = this.processLoop();
    }

    /**
     * Stop processing tasks (running tasks will complete)
     */
    stop(): void {
        if (!this.running) {
            return;
        }

        this.stopRequested = true;
        this.running = false;
        this.dispatcher?.stopped();
        this.emit('stopped');
    }

    /**
     * Check if the executor is running
     */
    isRunning(): boolean {
        return this.running;
    }

    /**
     * Wait for all currently running tasks to complete
     */
    async waitForCompletion(): Promise<void> {
        if (this.processingPromise) {
            await this.processingPromise;
        }
    }

    // ========================================================================
    // Graceful Drain
    // ========================================================================

    /**
     * Drain all queued and running tasks, then dispose.
     *
     * 1. Enters drain mode on the queue manager (rejects new tasks).
     * 2. Waits for all queued + running tasks to finish (or timeout).
     * 3. Calls dispose().
     *
     * @param timeoutMs Optional maximum wait time in ms. undefined = wait forever.
     * @returns Object with drain outcome: 'completed' | 'timeout'
     */
    async drainAndDispose(timeoutMs?: number): Promise<{ outcome: 'completed' | 'timeout' }> {
        const counts = this.queueManager.getTaskCounts();
        this.emit('drain-start', { queued: counts.queued, running: counts.running });

        // Enter drain mode to stop accepting new tasks
        this.queueManager.enterDrainMode();

        // If already idle, finish immediately
        if (counts.queued === 0 && counts.running === 0) {
            this.emit('drain-complete', { outcome: 'completed', queued: 0, running: 0 });
            this.dispose();
            return { outcome: 'completed' };
        }

        const pollInterval = setInterval(() => {
            const current = this.queueManager.getTaskCounts();
            this.emit('drain-progress', { queued: current.queued, running: current.running });
        }, 1000);
        let timeout: ReturnType<typeof setTimeout> | undefined;

        try {
            const idlePromise = this.queueManager.waitUntilIdle();

            let outcome: 'completed' | 'timeout';

            if (timeoutMs !== undefined && timeoutMs > 0) {
                // Race between idle and timeout
                const timeoutPromise = new Promise<'timeout'>((resolve) => {
                    timeout = setTimeout(() => resolve('timeout'), timeoutMs);
                });

                const result = await Promise.race([
                    idlePromise.then(() => 'completed' as const),
                    timeoutPromise,
                ]);
                outcome = result;
            } else {
                // Wait forever
                await idlePromise;
                outcome = 'completed';
            }

            const finalCounts = this.queueManager.getTaskCounts();

            if (outcome === 'timeout') {
                this.emit('drain-timeout', { queued: finalCounts.queued, running: finalCounts.running, timeoutMs });
            } else {
                this.emit('drain-complete', { outcome: 'completed', queued: 0, running: 0 });
            }

            return { outcome };
        } finally {
            clearInterval(pollInterval);
            clearTimeout(timeout);
            this.dispose();
        }
    }

    // ========================================================================
    // Configuration
    // ========================================================================

    /**
     * Set the maximum concurrency
     * @param n New concurrency limit
     */
    setMaxConcurrency(n: number): void {
        this.state.setMaxConcurrency(n);
    }

    /**
     * Get the current maximum concurrency
     */
    getMaxConcurrency(): number {
        return this.state.maxConcurrency() as number;
    }

    /**
     * Set the concurrency limit for shared (read-only) tasks
     */
    setSharedConcurrency(n: number): void {
        this.state.setSharedConcurrency(n);
    }

    /**
     * Set the concurrency limit for exclusive (write) tasks
     */
    setExclusiveConcurrency(n: number): void {
        this.state.setExclusiveConcurrency(n);
    }

    /**
     * Get the current shared concurrency limit
     */
    getSharedConcurrency(): number {
        return this.state.sharedConcurrency() as number;
    }

    /**
     * Get the current exclusive concurrency limit
     */
    getExclusiveConcurrency(): number {
        return this.state.exclusiveConcurrency() as number;
    }

    // ========================================================================
    // Task Cancellation
    // ========================================================================

    /**
     * Request cancellation of a specific task
     * @param taskId ID of the task to cancel
     */
    cancelTask(taskId: string): void {
        const task = this.queueManager.getTask(taskId);
        // Only a queued or running task can be cancelled. A mark left for any
        // other id would cancel the next task that reuses it (a chat's next
        // follow-up does), before it ever runs.
        if (!this.state.requestCancel(taskId, task?.status, task?.config?.cancelRunning === false)) return;

        // Also cancel in queue manager
        this.queueManager.cancelTask(taskId);
        // The mark is for this class's own loop, which reads it when the task ends.
        if (this.dispatcher) this.state.forgetCancelled(taskId);

        // Notify executor if it has cancel support
        if (this.taskExecutor.cancel) {
            this.taskExecutor.cancel(taskId);
        }
    }

    /**
     * Ask the work of a task to stop without cancelling the task: its end is
     * already recorded. Resolves when the work has ended, which is also when
     * its slot is free. Undefined when nothing runs for the task.
     */
    stopWork(taskId: string): Promise<void> | undefined {
        const work = this.work.get(taskId);
        if (work) {this.taskExecutor.cancel?.(taskId);}
        return work;
    }

    /** When the work of a task ends; undefined when nothing runs for it. */
    workOf(taskId: string): Promise<void> | undefined {
        return this.work.get(taskId);
    }

    /**
     * Check if a task has been cancelled
     */
    isTaskCancelled(taskId: string): boolean {
        return this.state.isCancelled(taskId);
    }

    // ========================================================================
    // Processing Loop
    // ========================================================================

    /**
     * Main processing loop
     */
    private async processLoop(): Promise<void> {
        // Apply initial startup delay (e.g. after server restart)
        const delayMs = this.options.initialDelayMs;
        if (delayMs > 0) {
            this.emit('startup-delay-start', delayMs);
            await this.delay(delayMs);
            this.emit('startup-delay-end');
        }

        while (this.running && !this.stopRequested) {
            if (this.queueManager.isPaused()) {
                await this.delay(100);
                continue;
            }

            // Try to get next item
            const item = this.queueManager.peek();
            if (!item) {
                // No items, wait a bit
                await this.delay(100);
                continue;
            }

            // Handle pause marker — consume it and pause the queue
            if ((item as PauseMarker).kind === 'pause-marker') {
                this.reachPauseMarker(item as PauseMarker);
                continue;
            }

            const task = item as import('./types').QueuedTask;

            // Atomically reserve a slot of the right kind BEFORE marking the
            // task as started. This guarantees the queue manager's running
            // map only contains tasks that have actually acquired a slot, so the
            // UI/API never reports a task as "running" while it's actually
            // blocked behind another exclusive task. See `executeTask` for the
            // matching `release()` call.
            const slot = this.state.tryAcquire(this.isExclusive(task));
            if (slot === undefined) {
                await this.delay(50);
                continue;
            }

            // Slot reserved — start executing the task (don't await - let it run in parallel).
            // executeTask is responsible for releasing the slot when done.
            this.executeTask(task, () => this.state.release(slot)).catch(error => {
                // Log error but don't crash the loop
                this.emit('error', error);
            });

            // Small delay to prevent tight loop
            await this.delay(10);
        }
    }

    /**
     * Mark the queued task as started, or act on the pause marker, with this
     * id: the dispatcher's decision. The item, or nothing when it is not queued any more.
     */
    startItem(itemId: string): QueuedTask | PauseMarker | undefined {
        const item = this.running ? this.queueManager.getQueueItems().find(({ id }) => id === itemId) : undefined;
        if (!item) return undefined;
        if ((item as PauseMarker).kind === 'pause-marker') {
            this.reachPauseMarker(item as PauseMarker);
            return item;
        }
        return this.queueManager.markStarted(itemId);
    }

    /** Do the work of a task {@link startItem} started, within its time limit. Changes nothing in the queue. */
    async runTask(task: QueuedTask): Promise<TaskExecutionResult> {
        return this.executeWithTimeout(task);
    }

    /** Consume the marker and pause what it says. */
    private reachPauseMarker(marker: PauseMarker): void {
        this.queueManager.removePauseMarker(marker.id);
        const pauseUntil = forgeQueueMarkerPauseUntil(marker.durationHours, Date.now());
        if (marker.scope === 'autopilot') {
            // Autopilot-scoped: hold autopilot/ralph tasks only. Ask and
            // script tasks queued behind the marker keep flowing via the
            // existing `isExclusiveFn(task) && !task.admitted` filter in peek().
            this.queueManager.pauseAutopilot(pauseUntil);
        } else {
            this.queueManager.pause(pauseUntil); // same as clicking ⏸, optionally timed
        }
        this.emit('pause-marker-reached', marker);
    }

    /**
     * Execute a single task. The caller must have already reserved a slot;
     * this method calls `release` exactly once when execution completes
     * (success, failure, or cancellation).
     */
    private async executeTask(task: QueuedTask, release: () => void): Promise<void> {
        const taskId = task.id;
        let startedTask: QueuedTask | undefined;

        try {
            // Check if already cancelled (after slot was reserved but before markStarted)
            if (this.state.isCancelled(taskId)) {
                this.state.forgetCancelled(taskId);
                // Task may still be in queue — cancel it through the queue manager
                this.queueManager.cancelTask(taskId);
                return;
            }

            // Mark as started in queue manager. Now (and only now) does the task
            // appear in `getRunning()` — by this point we already hold a limiter
            // slot, so the running map and the limiter's `runningCount` agree.
            startedTask = this.queueManager.markStarted(taskId);
            if (!startedTask) {
                // Task was removed from queue (e.g., cancelled in another path)
                return;
            }

            this.emit('taskStarted', startedTask);

            const result = await this.executeWithTimeout(startedTask);

            // Check if cancelled during execution
            if (this.state.isCancelled(taskId)) {
                // Already marked as cancelled by cancelTask()
                this.state.forgetCancelled(taskId);
                return;
            }
            // Force-failed during execution: its end is recorded.
            if (startedTask.status === 'failed') {return;}

            if (result.success) {
                this.queueManager.markCompleted(taskId, result.result);
                this.emit('taskCompleted', startedTask, result.result);
            } else {
                await this.handleTaskFailure(startedTask, result.error || new Error('Unknown error'));
            }
        } catch (error) {
            if (error instanceof CancellationError) {
                this.state.forgetCancelled(taskId);
                if (startedTask) {
                    this.emit('taskCancelled', startedTask);
                }
            } else if (startedTask) {
                await this.handleTaskFailure(startedTask, error as Error);
            } else {
                this.emit('error', error);
            }
        } finally {
            // Always release the slot reserved for this task.
            release();
        }
    }

    /**
     * Execute a task with timeout
     */
    private async executeWithTimeout(task: QueuedTask): Promise<TaskExecutionResult> {
        const timeoutMs = this.taskExecutor.handlesTimeout?.(task)
            ? undefined
            : forgeQueueTaskTimeout(task.config.timeoutMs);

        const startTime = Date.now();
        this.queueManager.beginExecution(task);
        const execution = Promise.resolve().then(() => this.taskExecutor.execute(task))
            .finally(() => this.queueManager.endExecution(task.id));
        const work = execution.then(() => undefined, () => undefined).then(() => {
            if (this.work.get(task.id) === work) {this.work.delete(task.id);}
        });
        this.work.set(task.id, work);
        if (timeoutMs === undefined) return execution;

        let timeout: ReturnType<typeof setTimeout> | undefined;
        const timeoutPromise = new Promise<TaskExecutionResult>((_, reject) => {
            timeout = setTimeout(() => {
                reject(new Error(`Task timed out after ${timeoutMs}ms`));
            }, timeoutMs);
        });

        // Race between execution and timeout
        try {
            const result = await Promise.race([
                execution,
                timeoutPromise,
            ]);

            return {
                ...result,
                durationMs: Date.now() - startTime,
            };
        } catch (error) {
            return {
                success: false,
                error: error as Error,
                durationMs: Date.now() - startTime,
            };
        } finally {
            clearTimeout(timeout);
        }
    }

    /**
     * Handle task failure with retry logic
     */
    private async handleTaskFailure(task: QueuedTask, error: Error): Promise<void> {
        const config = task.config;
        const plan = forgeQueueFailurePlan({
            retryOnFailure: config.retryOnFailure,
            retryCount: task.retryCount,
            retryAttempts: config.retryAttempts,
            retryDelayMs: config.retryDelayMs,
        });

        if (plan.retry) {
            await this.delay(plan.delayMs as number);
            if (task.status === 'failed') {return;}

            this.queueManager.markRetry(task.id, true);
            this.emit('taskRetry', task, plan.attempt);
        } else {
            this.queueManager.markFailed(task.id, error);
            this.emit('taskFailed', task, error);

            if (config.pauseOnFailure && task.repoId) {
                this.queueManager.pauseRepo(task.repoId, {
                    taskId: task.id,
                    displayName: task.displayName ?? task.id,
                    failedAt: new Date().toISOString(),
                });
            }
        }
    }

    // ========================================================================
    // Event Listeners
    // ========================================================================

    /**
     * Set up listeners for queue events
     */
    private setupQueueListeners(): void {
        // When queue is resumed, make sure we're processing
        this.queueManager.on('resumed', () => {
            if (this.running && !this.processingPromise && !this.dispatcher) {
                this.processingPromise = this.processLoop();
            }
        });
        // A cancel mark belongs to the task that was cancelled. A task admitted
        // (or requeued) under the same id is new work: drop any mark still left,
        // so it runs instead of being cancelled before it starts.
        this.queueManager.on('taskAdded', (task: QueuedTask) => this.forgetCancelled(task.id));
        this.queueManager.on('taskUpdated', (task: QueuedTask, updates: Partial<QueuedTask>) => {
            if (updates?.status === 'queued') this.forgetCancelled(task.id);
        });
    }

    private forgetCancelled(taskId: string): void {
        this.state.forgetCancelled(taskId);
        this.taskExecutor.forgetCancelled?.(taskId);
    }

    // ========================================================================
    // Utilities
    // ========================================================================

    /**
     * Delay helper
     */
    private delay(ms: number): Promise<void> {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    /**
     * Dispose of the executor
     */
    dispose(): void {
        this.stop();
        this.state.clearCancelled();
        this.removeAllListeners();
    }
}

export function createQueueExecutor(
    queueManager: TaskQueueManager,
    taskExecutor: TaskExecutor,
    options?: QueueExecutorOptions
): QueueExecutor {
    return new QueueExecutor(queueManager, taskExecutor, options);
}

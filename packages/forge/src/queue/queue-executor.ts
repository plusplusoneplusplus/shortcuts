/**
 * Executes tasks from the queue with configurable concurrency.
 */

import { EventEmitter } from 'events';
import { CancellationError } from '@plusplusoneplusplus/coc-core/runtime/cancellation';
import { TaskQueueManager } from './task-queue-manager';
import {
    QueuedTask,
    PauseMarker,
    TaskExecutor,
    TaskExecutionResult,
    QueueExecutorOptions,
    DEFAULT_EXECUTOR_OPTIONS,
    DEFAULT_TASK_CONFIG,
} from './types';

/**
 * Execution slots for one task class. The dispatch loop reserves a slot
 * before marking a task started and the task releases it when it ends; a
 * replaced instance (after a limit change) still takes its own releases.
 */
class ConcurrencyLimiter {
    private running = 0;

    constructor(private readonly maxConcurrency: number) {
        if (maxConcurrency < 1) {
            throw new Error('maxConcurrency must be at least 1');
        }
    }

    tryAcquire(): boolean {
        if (this.running < this.maxConcurrency) {
            this.running++;
            return true;
        }
        return false;
    }

    releaseSlot(): void {
        this.running--;
    }
}

export class QueueExecutor extends EventEmitter {
    /** The queue manager to pull tasks from */
    private readonly queueManager: TaskQueueManager;
    /** The task executor implementation */
    private readonly taskExecutor: TaskExecutor;
    /** Concurrency limiter for shared (read-only) tasks */
    private sharedLimiter: ConcurrencyLimiter;
    /** Concurrency limiter for exclusive (write) tasks */
    private exclusiveLimiter: ConcurrencyLimiter;
    /** Policy callback to classify tasks */
    private readonly isExclusive: (task: QueuedTask) => boolean;
    /** Whether the executor is running */
    private running = false;
    /** Whether stop was requested */
    private stopRequested = false;
    /** Set of task IDs that have been requested to cancel */
    private cancelledTasks: Set<string> = new Set();
    /** Current configuration */
    private options: Required<QueueExecutorOptions>;
    /** Processing loop promise */
    private processingPromise: Promise<void> | null = null;

    constructor(
        queueManager: TaskQueueManager,
        taskExecutor: TaskExecutor,
        options: QueueExecutorOptions = {}
    ) {
        super();
        this.queueManager = queueManager;
        this.taskExecutor = taskExecutor;
        const opts = { ...DEFAULT_EXECUTOR_OPTIONS, ...options };
        // Backward compat: if only maxConcurrency was provided, use it for both limiters
        if (options.maxConcurrency !== undefined && options.exclusiveConcurrency === undefined) {
            opts.exclusiveConcurrency = options.maxConcurrency;
        }
        if (options.maxConcurrency !== undefined && options.sharedConcurrency === undefined) {
            opts.sharedConcurrency = options.maxConcurrency;
        }
        this.options = opts;
        this.sharedLimiter = new ConcurrencyLimiter(this.options.sharedConcurrency);
        this.exclusiveLimiter = new ConcurrencyLimiter(this.options.exclusiveConcurrency);
        this.isExclusive = this.options.isExclusive;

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
        if (n < 1) {
            throw new Error('maxConcurrency must be at least 1');
        }
        this.options.maxConcurrency = n;
        this.options.sharedConcurrency = n;
        this.options.exclusiveConcurrency = n;
        this.sharedLimiter = new ConcurrencyLimiter(n);
        this.exclusiveLimiter = new ConcurrencyLimiter(n);
    }

    /**
     * Get the current maximum concurrency
     */
    getMaxConcurrency(): number {
        return this.options.maxConcurrency;
    }

    /**
     * Set the concurrency limit for shared (read-only) tasks
     */
    setSharedConcurrency(n: number): void {
        if (n < 1) {
            throw new Error('sharedConcurrency must be at least 1');
        }
        this.options.sharedConcurrency = n;
        this.sharedLimiter = new ConcurrencyLimiter(n);
    }

    /**
     * Set the concurrency limit for exclusive (write) tasks
     */
    setExclusiveConcurrency(n: number): void {
        if (n < 1) {
            throw new Error('exclusiveConcurrency must be at least 1');
        }
        this.options.exclusiveConcurrency = n;
        this.exclusiveLimiter = new ConcurrencyLimiter(n);
    }

    /**
     * Get the current shared concurrency limit
     */
    getSharedConcurrency(): number {
        return this.options.sharedConcurrency;
    }

    /**
     * Get the current exclusive concurrency limit
     */
    getExclusiveConcurrency(): number {
        return this.options.exclusiveConcurrency;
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
        if (task?.status !== 'queued' && task?.status !== 'running') return;
        if (task.status === 'running' && task.config?.cancelRunning === false) return;
        this.cancelledTasks.add(taskId);

        // Also cancel in queue manager
        this.queueManager.cancelTask(taskId);

        // Notify executor if it has cancel support
        if (this.taskExecutor.cancel) {
            this.taskExecutor.cancel(taskId);
        }
    }

    /**
     * Check if a task has been cancelled
     */
    isTaskCancelled(taskId: string): boolean {
        return this.cancelledTasks.has(taskId);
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
                const marker = item as PauseMarker;
                this.queueManager.dequeue();   // consume the marker
                const pauseUntil = marker.durationHours !== undefined
                    ? Date.now() + marker.durationHours * 60 * 60 * 1000
                    : undefined;
                if (marker.scope === 'autopilot') {
                    // Autopilot-scoped: hold autopilot/ralph tasks only. Ask and
                    // script tasks queued behind the marker keep flowing via the
                    // existing `isExclusiveFn(task) && !task.admitted` filter in peek().
                    this.queueManager.pauseAutopilot(pauseUntil);
                } else {
                    this.queueManager.pause(pauseUntil); // same as clicking ⏸, optionally timed
                }
                this.emit('pause-marker-reached', item);
                continue;
            }

            const task = item as import('./types').QueuedTask;

            // Atomically reserve a slot on the correct limiter BEFORE marking
            // the task as started. This guarantees the queue manager's running
            // map only contains tasks that have actually acquired a slot, so the
            // UI/API never reports a task as "running" while it's actually
            // blocked behind another exclusive task. See `executeTask` for the
            // matching `releaseSlot()` call.
            const limiter = this.isExclusive(task) ? this.exclusiveLimiter : this.sharedLimiter;
            if (!limiter.tryAcquire()) {
                await this.delay(50);
                continue;
            }

            // Slot reserved — start executing the task (don't await - let it run in parallel).
            // executeTask is responsible for calling limiter.releaseSlot() when done.
            this.executeTask(task, limiter).catch(error => {
                // Log error but don't crash the loop
                this.emit('error', error);
            });

            // Small delay to prevent tight loop
            await this.delay(10);
        }
    }

    /**
     * Execute a single task. The caller (dispatch loop) must have already
     * reserved a slot via `limiter.tryAcquire()` and pass that limiter in;
     * this method is responsible for calling `limiter.releaseSlot()` exactly
     * once when execution completes (success, failure, or cancellation).
     */
    private async executeTask(task: QueuedTask, limiter: ConcurrencyLimiter): Promise<void> {
        const taskId = task.id;
        let startedTask: QueuedTask | undefined;

        try {
            // Check if already cancelled (after slot was reserved but before markStarted)
            if (this.cancelledTasks.has(taskId)) {
                this.cancelledTasks.delete(taskId);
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

            const isCancelled = () => this.cancelledTasks.has(taskId);
            const result = await this.executeWithTimeout(startedTask);

            // Check if cancelled during execution
            if (isCancelled()) {
                // Already marked as cancelled by cancelTask()
                this.cancelledTasks.delete(taskId);
                return;
            }

            if (result.success) {
                this.queueManager.markCompleted(taskId, result.result);
                this.emit('taskCompleted', startedTask, result.result);
            } else {
                await this.handleTaskFailure(startedTask, result.error || new Error('Unknown error'));
            }
        } catch (error) {
            if (error instanceof CancellationError) {
                this.cancelledTasks.delete(taskId);
                if (startedTask) {
                    this.emit('taskCancelled', startedTask);
                }
            } else if (startedTask) {
                await this.handleTaskFailure(startedTask, error as Error);
            } else {
                this.emit('error', error);
            }
        } finally {
            // Always release the slot the dispatch loop reserved for this task.
            limiter.releaseSlot();
        }
    }

    /**
     * Execute a task with timeout
     */
    private async executeWithTimeout(task: QueuedTask): Promise<TaskExecutionResult> {
        const timeoutMs = task.config.timeoutMs ?? DEFAULT_TASK_CONFIG.timeoutMs!;

        const startTime = Date.now();
        this.queueManager.beginExecution(task);
        const execution = Promise.resolve().then(() => this.taskExecutor.execute(task))
            .finally(() => this.queueManager.endExecution(task.id));
        if (timeoutMs === 0) return execution;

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
        const retryCount = task.retryCount || 0;
        const maxRetries = config.retryAttempts ?? DEFAULT_TASK_CONFIG.retryAttempts!;

        if (config.retryOnFailure && retryCount < maxRetries) {
            const retryDelay = config.retryDelayMs ?? DEFAULT_TASK_CONFIG.retryDelayMs!;
            await this.delay(retryDelay);

            this.queueManager.markRetry(task.id, true);
            this.emit('taskRetry', task, retryCount + 1);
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
            if (this.running && !this.processingPromise) {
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
        this.cancelledTasks.delete(taskId);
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
        this.cancelledTasks.clear();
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

/**
 * A simple pass-through executor for testing.
 */
export class SimpleTaskExecutor implements TaskExecutor {
    private readonly executeFn: (task: QueuedTask) => Promise<unknown>;
    private readonly cancelledTasks: Set<string> = new Set();

    constructor(executeFn: (task: QueuedTask) => Promise<unknown>) {
        this.executeFn = executeFn;
    }

    async execute(task: QueuedTask): Promise<TaskExecutionResult> {
        if (this.cancelledTasks.has(task.id)) {
            return {
                success: false,
                error: new CancellationError(),
                durationMs: 0,
            };
        }

        const startTime = Date.now();

        try {
            const result = await this.executeFn(task);
            return {
                success: true,
                result,
                durationMs: Date.now() - startTime,
            };
        } catch (error) {
            return {
                success: false,
                error: error as Error,
                durationMs: Date.now() - startTime,
            };
        }
    }

    cancel(taskId: string): void {
        this.cancelledTasks.add(taskId);
    }

    forgetCancelled(taskId: string): void {
        this.cancelledTasks.delete(taskId);
    }
}

export function createSimpleTaskExecutor(
    executeFn: (task: QueuedTask) => Promise<unknown>
): SimpleTaskExecutor {
    return new SimpleTaskExecutor(executeFn);
}

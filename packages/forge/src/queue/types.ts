import type { BotControlMetadata } from '../ai/process-interfaces';

// ============================================================================
// Core Types
// ============================================================================

/**
 * Duration in hours for timed queue pauses.
 * Any finite number in (0, 24]; validated at the API boundary.
 */
export type PauseDurationHours = number;

/** Largest freeze/pause duration we accept, in hours. */
export const MAX_PAUSE_DURATION_HOURS = 24;

/** True when `value` is a finite number in (0, 24]. */
export function isValidPauseDurationHours(value: unknown): value is PauseDurationHours {
    return typeof value === 'number'
        && Number.isFinite(value)
        && value > 0
        && value <= MAX_PAUSE_DURATION_HOURS;
}

/**
 * Cooldown between task starts ("delay between tasks"), in whole minutes.
 * Any integer in [1, 1440]; validated at the API boundary.
 */
export type TaskDelayMinutes = number;

/** Largest cooldown between tasks we accept, in minutes (24 hours). */
export const MAX_TASK_DELAY_MINUTES = 1440;

/** True when `value` is an integer number of minutes in [1, 1440]. */
export function isValidTaskDelayMinutes(value: unknown): value is TaskDelayMinutes {
    return typeof value === 'number'
        && Number.isInteger(value)
        && value >= 1
        && value <= MAX_TASK_DELAY_MINUTES;
}

/**
 * What a pause marker holds back. Absent means `'all'`.
 */
export type PauseScope = 'all' | 'autopilot';

/**
 * A pause marker inserted into the queue.
 * When the executor dequeues this item, it pauses the queue
 * (same as clicking ⏸ manually) and discards the marker.
 */
export interface PauseMarker {
    kind: 'pause-marker';
    id: string;
    /** Repository identifier for persisted multi-repo queue markers. */
    repoId?: string;
    createdAt: number;
    /** Omitted for an indefinite pause; otherwise a duration in hours within (0, 24]. */
    durationHours?: PauseDurationHours;
    /**
     * What the marker pauses when it is reached.
     * `'all'` (the default when omitted) stops the whole queue; `'autopilot'`
     * stops only autopilot/ralph work so ask and script tasks keep flowing.
     */
    scope?: PauseScope;
}

/**
 * An item in the task queue — either a regular task or a pause marker.
 */
export type QueueItem = QueuedTask | PauseMarker;

/**
 * Higher priority tasks are executed first.
 */
export type TaskPriority = 'high' | 'normal' | 'low';

export type QueueStatus =
    | 'queued'      // Waiting in queue
    | 'running'     // Currently executing
    | 'completed'   // Finished successfully
    | 'failed'      // Finished with error
    | 'cancelled';  // Cancelled by user

// ============================================================================
// Task Configuration
// ============================================================================

export interface PrGateChainMetadata {
    /** Opaque chain identifier assigned by the server accepting the task. */
    chainId: string;
    /** Process created for the original implement task, persisted for PR record updates. */
    implementProcessId?: string;
    /** Identifies the server-created PR-submit task within the chain. */
    taskKind?: 'pr-submit';
    baselineSha?: string;
    endSha?: string;
    commitShas?: string[];
    outcome?: 'commits-recorded' | 'no-commits';
    submissionStatus?: 'pending' | 'submitted' | 'failed';
    prUrl?: string;
    prNumber?: number;
    reason?: string;
}

export interface TaskExecutionConfig {
    /** Limit priority insertion to waiting work after existing pause markers. */
    respectQueueBarriers?: boolean;
    /** Durable admission dependency for tasks targeting the same conversation. */
    processPredecessorId?: string;
    /** AI model to use */
    model?: string;
    /** Whether an already running task can be cancelled; queued tasks remain cancellable. */
    cancelRunning?: boolean;
    /** Timeout in milliseconds; 0 waits for executor settlement. */
    timeoutMs?: number;
    /** Whether to retry on failure */
    retryOnFailure?: boolean;
    /** Number of retry attempts */
    retryAttempts?: number;
    /** Delay between retries in milliseconds */
    retryDelayMs?: number;
    /** Reasoning effort level for models that support it. */
    reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh';
    /** When true, the repo queue is paused automatically if this task fails. */
    pauseOnFailure?: boolean;
    /** Metadata for an implement-plan chain that holds its repository queue. */
    prGate?: PrGateChainMetadata & {
        autoMerge: true;
    };
}

/** The active implement-plan chain allowed through a repository queue gate. */
export interface RepoGateState extends PrGateChainMetadata {
    /** The first task in the chain, whose execution defines the PR commit range. */
    implementTaskId: string;
}

/**
 * Default task execution configuration
 */
import { DEFAULT_AI_TIMEOUT_MS } from '@plusplusoneplusplus/coc-agent-sdk';

const DEFAULT_RETRY_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 1000;

export const DEFAULT_TASK_CONFIG: TaskExecutionConfig = {
    timeoutMs: DEFAULT_AI_TIMEOUT_MS,
    retryOnFailure: false,
    retryAttempts: DEFAULT_RETRY_ATTEMPTS,
    retryDelayMs: DEFAULT_RETRY_DELAY_MS,
};

// ============================================================================
// Queued Task
// ============================================================================

export interface QueuedTask {
    /** Unique identifier for the task */
    id: string;
    /** Repository identifier (for multi-repo workspaces) */
    repoId?: string;
    /** Folder path associated with this task (for folder-scoped queue badges) */
    folderPath?: string;
    /** Type of task */
    type: string;
    /** Priority level */
    priority: TaskPriority;
    /** Current status */
    status: QueueStatus;
    /** Timestamp when task was created */
    createdAt: number;
    /** Timestamp when execution started */
    startedAt?: number;
    /** Timestamp when execution completed */
    completedAt?: number;

    /** Task-specific payload */
    payload: Record<string, unknown>;

    /** Trusted bridge control for initial process creation; never sourced from a public payload. */
    botControl?: BotControlMetadata;

    /** Execution configuration */
    config: TaskExecutionConfig;

    /** Display name for the task (shown in UI) */
    displayName?: string;

    /** Links to AIProcess when running */
    processId?: string;

    /** Result of execution (when completed) */
    result?: unknown;

    /** Error message (when failed) */
    error?: string;

    /** Number of retry attempts made */
    retryCount?: number;

    /** Concurrency mode: 'shared' tasks run in the shared pool, 'exclusive' tasks in the exclusive pool */
    concurrencyMode?: 'shared' | 'exclusive';

    /** Whether this task is frozen (skipped by the executor but stays in queue) */
    frozen?: boolean;

    /**
     * Epoch milliseconds when a timed freeze expires. Omitted for an indefinite
     * freeze. Expiry is swept lazily — a frozen task whose `frozenUntil` has
     * passed is cleared in place and keeps its queue position.
     */
    frozenUntil?: number;

    /** Whether this task has been admitted to run despite autopilot being paused */
    admitted?: boolean;

    /**
     * When set, this task is a continuation of the named Ralph session.
     * The queue manager will admit it ahead of unrelated exclusive tasks in
     * the same workspace so the session chain is not interrupted.
     */
    continuationOfSessionId?: string;
}

export type CreateTaskInput = Omit<
    QueuedTask,
    'id' | 'createdAt' | 'status' | 'startedAt' | 'completedAt' | 'result' | 'error' | 'retryCount'
> & { id?: string };

export type TaskUpdate = Partial<
    Pick<
        QueuedTask,
        'status' | 'startedAt' | 'completedAt' | 'processId' | 'result' | 'error' | 'retryCount' | 'priority' | 'displayName' | 'payload'
    >
>;

// ============================================================================
// Queue Events
// ============================================================================

export type QueueChangeType =
    | 'added'
    | 'removed'
    | 'updated'
    | 'reordered'
    | 'cleared'
    | 'paused'
    | 'resumed'
    | 'repo-paused'
    | 'repo-resumed'
    | 'drain-started'
    | 'drain-cancelled'
    | 'frozen'
    | 'unfrozen'
    | 'pause-marker-added'
    | 'pause-marker-removed'
    | 'autopilot-paused'
    | 'autopilot-resumed'
    | 'admitted'
    | 'unadmitted'
    | 'task-delay-changed'
    | 'task-delay-skipped'
    | 'repo-gate-activated'
    | 'repo-gate-updated'
    | 'repo-gate-released';

export interface QueueChangeEvent {
    /** Type of change */
    type: QueueChangeType;
    /** ID of the affected task or queue item (if applicable) */
    taskId?: string;
    /** The affected task (if applicable) */
    task?: QueuedTask;
    /** The affected queue item, including pause markers (if applicable) */
    item?: QueueItem;
    /** Timestamp of the event */
    timestamp: number;
}

export interface QueueEvents {
    change: (event: QueueChangeEvent) => void;
    taskAdded: (task: QueuedTask) => void;
    taskRemoved: (task: QueuedTask) => void;
    taskUpdated: (task: QueuedTask, updates: TaskUpdate) => void;
    taskStarted: (task: QueuedTask) => void;
    taskCompleted: (task: QueuedTask, result: unknown) => void;
    taskFailed: (task: QueuedTask, error: Error) => void;
    taskCancelled: (task: QueuedTask) => void;
    paused: () => void;
    resumed: () => void;
    'drain-started': () => void;
    'drain-cancelled': () => void;
}

/**
 * Event types for the queue executor drain lifecycle
 */
export interface DrainEvent {
    queued: number;
    running: number;
}

export interface DrainCompleteEvent extends DrainEvent {
    outcome: 'completed';
}

export interface DrainTimeoutEvent extends DrainEvent {
    timeoutMs?: number;
}

export interface QueueExecutorDrainEvents {
    'drain-start': (event: DrainEvent) => void;
    'drain-progress': (event: DrainEvent) => void;
    'drain-complete': (event: DrainCompleteEvent) => void;
    'drain-timeout': (event: DrainTimeoutEvent) => void;
}

// ============================================================================
// Executor Types
// ============================================================================

export interface TaskExecutionResult<TResult = unknown> {
    /** Whether execution was successful */
    success: boolean;
    /** Result data (if successful) */
    result?: TResult;
    /** Error (if failed) */
    error?: Error;
    /** Duration of execution in milliseconds */
    durationMs: number;
}

/**
 * Implement this for different backends (AI service, mock, etc.)
 */
export interface TaskExecutor<TResult = unknown> {
    /**
     * Execute a queued task
     * @param task The task to execute
     * @returns Promise resolving to the execution result
     */
    execute(task: QueuedTask): Promise<TaskExecutionResult<TResult>>;

    /**
     * Cancel a running task (optional)
     * @param taskId ID of the task to cancel
     */
    cancel?(taskId: string): void;

    /**
     * Drop a cancel mark left for a task id that is admitted again (optional).
     * The new task under that id must run.
     * @param taskId ID of the newly admitted task
     */
    forgetCancelled?(taskId: string): void;
}

export interface QueueExecutorOptions {
    /** Maximum concurrent task executions (default: 1) */
    maxConcurrency?: number;
    /** Whether to auto-start processing (default: true) */
    autoStart?: boolean;
    /** Concurrency limit for shared (read-only) tasks (default: 5) */
    sharedConcurrency?: number;
    /** Concurrency limit for exclusive (write) tasks (default: 1) */
    exclusiveConcurrency?: number;
    /**
     * Policy callback to classify a task as exclusive.
     * Returns true for exclusive tasks, false for shared.
     * Default: () => true (all exclusive — preserves current serial behavior).
     */
    isExclusive?: (task: QueuedTask) => boolean;
    /** Delay in ms before the executor starts processing after start(). Used to give
     *  dependencies (e.g. AI service) time to stabilize after a server restart.
     *  Default: 0 (no delay). */
    initialDelayMs?: number;
}

export const DEFAULT_EXECUTOR_OPTIONS: Required<QueueExecutorOptions> = {
    maxConcurrency: 1,
    autoStart: true,
    sharedConcurrency: 5,
    exclusiveConcurrency: 1,
    isExclusive: () => true,
    initialDelayMs: 0,
};

// ============================================================================
// Queue Manager Types
// ============================================================================

export interface TaskQueueManagerOptions {
    /** Maximum queue size (0 = unlimited, default: 0) */
    maxQueueSize?: number;
    /** Whether to keep completed tasks in history (default: true) */
    keepHistory?: boolean;
    /** Maximum history size (default: 100) */
    maxHistorySize?: number;
    /**
     * Optional callback to extract repository ID from a task.
     * Required for per-repository pause/resume functionality.
     * If not provided, queue operates in global pause mode (all tasks paused/resumed together).
     * 
     * @param task - The queued task to extract repo ID from
     * @returns Repository identifier string, or undefined if task has no repo association
     * 
     * @example
     * ```typescript
     * getTaskRepoId: (task) => task.payload.repoId || task.repoId
     * ```
     */
    getTaskRepoId?: (task: QueuedTask) => string | undefined;
    /**
     * Optional callback to classify a task as exclusive.
     * When provided, non-exclusive tasks (those returning false) are inserted
     * immediately before the first exclusive task in the queue, so they are
     * not blocked behind an exclusive-limiter backlog.
     * Falls back to standard priority insertion when no exclusive tasks are queued.
     * If not provided, all tasks use standard priority insertion.
     */
    isExclusive?: (task: QueuedTask) => boolean;
}

export const DEFAULT_QUEUE_MANAGER_OPTIONS: Required<Omit<TaskQueueManagerOptions, 'getTaskRepoId' | 'isExclusive'>> = {
    maxQueueSize: 0,
    keepHistory: true,
    maxHistorySize: 100,
};

/**
 * Reason why a repo queue was paused (e.g., a task with pauseOnFailure failed).
 */
export interface PauseReason {
    taskId: string;
    displayName: string;
    failedAt: string;
}

export interface QueueStats {
    /** Number of tasks waiting in queue */
    queued: number;
    /** Number of tasks currently running */
    running: number;
    /** Number of completed tasks (in history) */
    completed: number;
    /** Number of failed tasks (in history) */
    failed: number;
    /** Number of cancelled tasks (in history) */
    cancelled: number;
    /** Total tasks processed */
    total: number;
    /** Whether the queue is paused */
    isPaused: boolean;
    /** Epoch milliseconds when the queue pause expires. Omitted for indefinite pauses. */
    pausedUntil?: number;
    /** Whether the queue is in drain mode */
    isDraining: boolean;
    /** List of repository IDs that are currently paused (optional, for per-repo pause) */
    pausedRepos?: string[];
    /** Whether autopilot is paused (new work will not be enqueued automatically) */
    isAutopilotPaused: boolean;
    /** Epoch milliseconds when the autopilot pause expires. Omitted for indefinite pauses. */
    autopilotPausedUntil?: number;
    /** Why the queue was paused (present only when auto-paused due to task failure). */
    pauseReason?: PauseReason;
    /** Who initiated the current All-queues pause: 'manual' (HTTP caller) or 'quota' (watcher). */
    pauseSource?: 'manual' | 'quota';
    /** Who initiated the current Autopilot pause: 'manual' (HTTP caller) or 'quota' (watcher). */
    autopilotPauseSource?: 'manual' | 'quota';
    /** Configured cooldown between tasks for the whole queue, in minutes. Omitted when off. */
    taskDelayMinutes?: number;
    /** Epoch milliseconds when the queue-wide cooldown elapses. Present only while it defers a start. */
    taskDelayUntil?: number;
    /** Configured cooldown between autopilot tasks, in minutes. Omitted when off. */
    autopilotTaskDelayMinutes?: number;
    /** Epoch milliseconds when the autopilot cooldown elapses. Present only while it defers a start. */
    autopilotTaskDelayUntil?: number;
    /** Active implement-plan gate when stats are scoped to one repository. */
    repoGate?: RepoGateState;
}

// ============================================================================
// Registry Types
// ============================================================================

/**
 * Statistics for the registry (aggregated across all repos)
 */
export interface RegistryStats {
    /** Number of repositories with queues */
    repoCount: number;

    /** Aggregated totals across all repositories */
    totals: {
        queued: number;
        running: number;
        completed: number;
        failed: number;
        cancelled: number;
        total: number;
    };

    /** Per-repository statistics */
    byRepo: Record<string, QueueStats>;
}

// ============================================================================
// Priority Helpers
// ============================================================================

/**
 * Higher value = higher priority.
 */
export const PRIORITY_VALUES: Record<TaskPriority, number> = {
    high: 3,
    normal: 2,
    low: 1,
};

/**
 * Returns negative if a should come before b.
 */
export function comparePriority(a: QueuedTask, b: QueuedTask): number {
    const priorityDiff = PRIORITY_VALUES[b.priority] - PRIORITY_VALUES[a.priority];
    if (priorityDiff !== 0) {
        return priorityDiff;
    }
    // Same priority: earlier created task comes first (FIFO within priority)
    return a.createdAt - b.createdAt;
}

/**
 * Generate a unique task ID.
 * Format: `<timestamp>-<random>` (e.g., `1771242852770-g94u3ig`).
 * The queue executor bridge prefixes this with `queue_`
 * to form the process ID (e.g., `queue_1771242852770-g94u3ig`).
 */
export function generateTaskId(): string {
    return `${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
}

// ============================================================================
// Queue Process ID Helpers
// ============================================================================

/** Prefix used to derive a process ID from a queue task ID. */
export const QUEUE_PROCESS_PREFIX = 'queue_';

/** Build a process ID from a task ID: `queue_${taskId}`. */
export function toQueueProcessId(taskId: string): string {
    return `${QUEUE_PROCESS_PREFIX}${taskId}`;
}

/** Strip the `queue_` prefix and return the task ID. Throws if the prefix is missing. */
export function toTaskId(processId: string): string {
    if (!processId.startsWith(QUEUE_PROCESS_PREFIX)) {
        throw new Error(`Expected process ID to start with "${QUEUE_PROCESS_PREFIX}", got "${processId}"`);
    }
    return processId.slice(QUEUE_PROCESS_PREFIX.length);
}

/** Check whether an ID is a queue-derived process ID. */
export function isQueueProcessId(id: string): boolean {
    return id.startsWith(QUEUE_PROCESS_PREFIX);
}

/** Return a queue process ID, adding the prefix only if it is missing. */
export function ensureQueueProcessId(id: string): string {
    return id.startsWith(QUEUE_PROCESS_PREFIX) ? id : `${QUEUE_PROCESS_PREFIX}${id}`;
}

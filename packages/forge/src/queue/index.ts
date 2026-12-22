/**
 * Queue Module
 *
 * AI task queue system for managing and executing tasks with priority-based ordering.
 *
 * Key Features:
 * - Priority-based task ordering (high > normal > low)
 * - Configurable concurrency control (slots and cancel marks in Rust)
 * - Pause/resume queue processing
 * - Task cancellation support
 * - Event-driven architecture (Node.js EventEmitter)
 * - In-memory storage (no persistence)
 *
 * Cross-platform compatible (Linux/Mac/Windows).
 *
 * @example
 * ```typescript
 * import { createTaskQueueManager, createQueueExecutor } from '@plusplusoneplusplus/forge';
 *
 * const queueManager = createTaskQueueManager();
 * const executor = createQueueExecutor(queueManager, {
 *     execute: async (task) => ({ success: true, result: 'done', durationMs: 0 }),
 * }, { maxConcurrency: 1 });
 *
 * const taskId = queueManager.enqueue({
 *     type: 'follow-prompt',
 *     priority: 'normal',
 *     payload: { promptFilePath: '/path/to/prompt.md' },
 *     config: { timeoutMs: 60000 }
 * });
 *
 * executor.on('taskCompleted', (task, result) => {
 *     console.log(`Task ${task.id} completed:`, result);
 * });
 * ```
 */

// ============================================================================
// Types
// ============================================================================

export {
    // Core types
    TaskPriority,
    QueueStatus,

    // Pause marker
    PauseDurationHours,
    PauseScope,
    TaskDelayMinutes,
    PauseMarker,
    QueueItem,

    // Task configuration
    TaskExecutionConfig,
    RepoGateState,
    DEFAULT_TASK_CONFIG,

    // Queued task
    QueuedTask,
    CreateTaskInput,
    TaskUpdate,

    // Events
    QueueChangeType,
    QueueChangeEvent,
    QueueEvents,
    DrainEvent,
    DrainCompleteEvent,
    DrainTimeoutEvent,
    QueueExecutorDrainEvents,

    // Executor types
    TaskExecutionResult,
    TaskExecutor,
    QueueExecutorOptions,

    // Queue manager types
    TaskQueueManagerOptions,
    QueueStats,
    PauseReason,

    // Registry types
    RegistryStats,

    // Utilities
    generateTaskId,
    isValidTaskDelayMinutes,

    // Queue process ID helpers
    QUEUE_PROCESS_PREFIX,
    toQueueProcessId,
    toTaskId,
    isQueueProcessId,
    ensureQueueProcessId,
} from './types';

// ============================================================================
// Follow-Prompt Utilities
// ============================================================================

export {
    FollowPromptPayload,
    buildFollowPromptText,
} from './follow-prompt';

// ============================================================================
// Task Queue Manager
// ============================================================================

export {
    TaskQueueManager,
    createTaskQueueManager,
} from './task-queue-manager';

// ============================================================================
// Queue Executor
// ============================================================================

export {
    QueueExecutor,
    createQueueExecutor,
} from './queue-executor';

// ============================================================================
// Repo Queue Registry
// ============================================================================

export {
    RepoQueueRegistry,
} from './repo-queue-registry';

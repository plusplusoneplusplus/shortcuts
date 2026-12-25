/** The queue manager's events, typed: its own surface is an untyped Node `EventEmitter`. */

import type { QueuedTask } from '@plusplusoneplusplus/forge';
import type { RalphSessionCompleteEvent } from './queue-executor-bridge';

export interface QueueEvents {
    taskAdded: (task: QueuedTask) => void;
    taskStarted: (task: QueuedTask) => void;
    taskCompleted: (task: QueuedTask, result?: unknown) => void;
    taskFailed: (task: QueuedTask, error: Error) => void;
    taskCancelled: (task: QueuedTask) => void;
    ralphSessionComplete: (event: RalphSessionCompleteEvent) => void;
}

export interface QueueEventBus {
    on<K extends keyof QueueEvents>(event: K, listener: QueueEvents[K]): void;
    off<K extends keyof QueueEvents>(event: K, listener: QueueEvents[K]): void;
    getTask(taskId: string): QueuedTask | undefined;
}

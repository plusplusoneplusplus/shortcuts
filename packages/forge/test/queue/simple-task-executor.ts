/**
 * Test helper: a task executor that runs a function and reports its result,
 * with cancel support. Kept with the tests; forge does not export it.
 */

import { CancellationError } from '@plusplusoneplusplus/coc-core/runtime/cancellation';
import type { QueuedTask, TaskExecutionResult, TaskExecutor } from '../../src/queue';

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

import type { QueuedTask } from '@plusplusoneplusplus/forge';
import type { SandboxInfo } from '@plusplusoneplusplus/coc-shared/coc';

/** Normalized executor interface for all task execution strategies. */
export interface ITaskExecutor {
    execute(task: QueuedTask, prompt: string, preparedSandbox?: SandboxInfo): Promise<unknown>;
}

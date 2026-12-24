import type { QueuedTask } from '@plusplusoneplusplus/forge';
import type { DreamRunExecutor, DreamRunRequestOptions } from '../dreams/dream-runner';
import type { DreamRunPayload, ReasoningEffort } from '../tasks/task-types';
import { isDreamRunPayload } from '../tasks/task-types';
import { serverTurns } from './server-turns';

export interface DreamTaskExecutorOptions {
    getRunner: () => DreamRunExecutor | undefined;
    cancelledTasks: Set<string>;
}

export class DreamTaskExecutor {
    private readonly getRunner: () => DreamRunExecutor | undefined;
    private readonly cancelledTasks: Set<string>;

    constructor(options: DreamTaskExecutorOptions) {
        this.getRunner = options.getRunner;
        this.cancelledTasks = options.cancelledTasks;
    }

    async execute(task: QueuedTask): Promise<Record<string, unknown>> {
        if (!isDreamRunPayload(task.payload)) {
            throw new Error('Dream task executor received a non-dream task payload');
        }
        const runner = this.getRunner();
        if (!runner) {
            throw new Error('Dream run executor is not configured');
        }

        const payload = task.payload as unknown as DreamRunPayload;
        const turns = serverTurns();
        if (payload.provider && turns.takes(task, payload.provider)) {
            return { ...await runner.runQueued(payload.workspaceId, payload.trigger, {
                ...dreamOptionsFromPayload(payload, task),
                ...(task.processId ? { parentProcessId: task.processId } : {}),
            }, job => turns.dream(task, job)) };
        }
        const abortController = new AbortController();
        if (this.cancelledTasks.has(task.id)) {
            abortController.abort();
        }
        const cancelPoll = setInterval(() => {
            if (this.cancelledTasks.has(task.id)) {
                abortController.abort();
            }
        }, 250);
        cancelPoll.unref?.();

        try {
            return { ...await runner.runQueued(payload.workspaceId, payload.trigger, {
                ...dreamOptionsFromPayload(payload, task),
                ...(task.processId ? { parentProcessId: task.processId } : {}),
                signal: abortController.signal,
            }) };
        } finally {
            clearInterval(cancelPoll);
        }
    }
}

function dreamOptionsFromPayload(payload: DreamRunPayload, task: QueuedTask): DreamRunRequestOptions {
    const reasoningEffort = typeof task.config.reasoningEffort === 'string'
        ? task.config.reasoningEffort as ReasoningEffort
        : payload.reasoningEffort;
    return {
        ...(payload.provider ? { provider: payload.provider } : {}),
        ...(typeof task.config.model === 'string' ? { model: task.config.model } : payload.model ? { model: payload.model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(typeof payload.timeoutMs === 'number' ? { timeoutMs: payload.timeoutMs } : typeof task.config.timeoutMs === 'number' ? { timeoutMs: task.config.timeoutMs } : {}),
        ...(typeof payload.confidenceThreshold === 'number' ? { confidenceThreshold: payload.confidenceThreshold } : {}),
        ...(typeof payload.maxCandidates === 'number' ? { maxCandidates: payload.maxCandidates } : {}),
        ...(typeof payload.conversationLimit === 'number' ? { conversationLimit: payload.conversationLimit } : {}),
        ...(typeof payload.minIdleMs === 'number' ? { minIdleMs: payload.minIdleMs } : {}),
    };
}

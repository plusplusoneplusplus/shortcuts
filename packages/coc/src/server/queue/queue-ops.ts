/**
 * What this process still asks of its queues: pausing and resuming a repo's,
 * a task's row, cancelling and force-failing. coc-server alone answers
 * GetQueue and UpdateQueue. Failures throw {@link QueueOpError}.
 */

import type { PauseScope, QueuedTask, TaskQueueManager } from '@plusplusoneplusplus/forge';
import { endForceFailed } from '../processes/end-force-failed';
import {
    getAggregateStats,
    getManagerByRepoIdentifier,
    getOrCreateManagerByRepoIdentifier,
    type QueueRouteContext,
} from '../routes/queue-shared';
import { serializeReadTask } from '../routes/queue-stats';
import {
    QueueOpInputError,
    queueOpFailReason,
    queueOpPauseUntil,
} from '@plusplusoneplusplus/coc-native';
import type { QueueEnqueueOps } from '../routes/queue-enqueue';
import type { QueueProviderOps } from '../routes/queue-provider';
import type { FrontQueue } from './front-queue';

export class QueueOpError extends Error {
    constructor(readonly status: 400 | 404 | 409 | 500, message: string) {
        super(message);
        this.name = 'QueueOpError';
    }
}

export type QueueScopeName = PauseScope;

export interface QueueRepoScope {
    repoId?: string;
}

export interface QueuePauseInput {
    durationHours?: number;
    /** Epoch ms or an ISO time. */
    until?: number | string;
}

type Row = Record<string, unknown>;


/** Runs a coc-native request check, turning its refusal into a {@link QueueOpError}. */
function check<T>(fn: () => T): T {
    try {
        return fn();
    } catch (error) {
        if (error instanceof QueueOpInputError) {throw new QueueOpError(error.status, error.message);}
        throw error;
    }
}

const pauseUntil = (input: QueuePauseInput | undefined) => check(() => queueOpPauseUntil(input));

export function createQueueOps(ctx: QueueRouteContext) {
    const { bridge, store, state } = ctx;
    const botControl = () => ctx.botManagedConversationsEnabled?.() === true;
    const managers = () => [...bridge.registry.getAllQueues().values()];

    async function managerFor(repoId: string, createIfMissing = true): Promise<TaskQueueManager> {
        const mgr = createIfMissing
            ? await getOrCreateManagerByRepoIdentifier(repoId, bridge, store, state)
            : await getManagerByRepoIdentifier(repoId, bridge, store);
        if (!mgr) {throw new QueueOpError(404, `No queue found for repoId: ${repoId}`);}
        return mgr;
    }

    function managerOfTask(taskId: string): TaskQueueManager | undefined {
        return bridge.findManagerForTask(taskId);
    }



    const ops = {
        async pause(scope: QueueRepoScope = {}, options?: QueuePauseInput) {
            const until = pauseUntil(options);
            if (scope.repoId) {
                const mgr = await managerFor(scope.repoId);
                mgr.pause(until);
                process.stderr.write(`[Queue] pause repoId=${scope.repoId}\n`);
                const stats = mgr.getStats();
                return { repoId: scope.repoId, paused: true, pausedUntil: stats.pausedUntil, stats };
            }
            state.globalPaused = true;
            state.globalPausedUntil = until;
            state.globalPauseSource = 'manual';
            for (const mgr of managers()) {mgr.pause(until);}
            process.stderr.write('[Queue] pause repoId=global\n');
            const stats = getAggregateStats(bridge, state);
            return { paused: true, pausedUntil: stats.pausedUntil, stats };
        },

        async resume(scope: QueueRepoScope = {}) {
            if (scope.repoId) {
                const mgr = await managerFor(scope.repoId);
                mgr.resume();
                process.stderr.write(`[Queue] resume repoId=${scope.repoId}\n`);
                return { repoId: scope.repoId, paused: false, stats: mgr.getStats() };
            }
            state.globalPaused = false;
            state.globalPausedUntil = undefined;
            state.globalPauseSource = undefined;
            for (const mgr of managers()) {mgr.resume();}
            process.stderr.write('[Queue] resume repoId=global\n');
            return { paused: false, stats: getAggregateStats(bridge, state) };
        },

        async forceFailRunning(error?: string) {
            const reason = queueOpFailReason(error);
            const tasks: QueuedTask[] = [];
            let count = 0;
            for (const mgr of managers()) {
                tasks.push(...mgr.getRunning());
                count += mgr.forceFailRunning(reason);
            }
            process.stderr.write(`[Queue] force-fail-running count=${count}\n`);
            await Promise.all(tasks.map(task => endForceFailed(bridge, store, task, reason)));
            return { forceFailed: count, stats: getAggregateStats(bridge, state) };
        },

        async forceFail(taskId: string, error?: string) {
            const reason = queueOpFailReason(error);
            const mgr = managerOfTask(taskId);
            const task = mgr?.getTask(taskId);
            if (!task || !mgr!.forceFailTask(taskId, reason)) {throw new QueueOpError(404, 'Task not found or not running');}
            process.stderr.write(`[Queue] force-fail task=${taskId}\n`);
            await endForceFailed(bridge, store, task, reason);
            return { forceFailed: true, stats: getAggregateStats(bridge, state) };
        },

        /** A task the queue still tracks (queued, running or in its in-memory history), as list rows show it, plus its 0-based place among the queued items (pause markers included; -1 when not queued). */
        async task(taskId: string): Promise<{ row: Row; position: number } | undefined> {
            const mgr = managerOfTask(taskId);
            const task: QueuedTask | undefined = mgr?.getTask(taskId);
            if (!mgr || !task) {return undefined;}
            const row = await serializeReadTask(ctx, task, botControl());
            const queuedIndex = mgr.getQueueItems().findIndex(item => item.id === taskId && !('kind' in item));
            return { row, position: queuedIndex };
        },

        /** Cancels a queued or running task (the executor releases its slot and aborts the turn). */
        cancel(taskId: string): { cancelled: true } {
            const executor = bridge.findExecutorForTask(taskId);
            if (executor) {
                executor.cancelTask(taskId);
            } else if (!(managerOfTask(taskId)?.cancelTask(taskId) ?? false)) {
                throw new QueueOpError(404, 'Task not found or not cancellable');
            }
            process.stderr.write(`[Queue] cancel task=${taskId}\n`);
            return { cancelled: true };
        },
    };
    return ops;
}

/** Those, adding a task, and a queued chat's provider. */
export type QueueOps = ReturnType<typeof createQueueOps> & QueueEnqueueOps & QueueProviderOps & {
    /** What coc-server's queue calls need here. */
    front?: FrontQueue;
};

/**
 * Queue read helpers queue/queue-ops.ts serializes tasks and lists with (the
 * queue has no REST read routes; ChatService serves them).
 */

import type { QueueStats, ProcessStore, QueuedTask, PauseMarker } from '@plusplusoneplusplus/forge';
import {
    serializeTask,
    serializeTaskSummary,
    serializeQueueItemSummary,
    getManagerByRepoIdentifier,
    type QueueRouteContext,
} from './queue-shared';
import { projectQueueTaskBotControl } from '../processes/bot-control-read-model';
import { projectQueueJobModes } from '../shared/queue-job-mode';

type QueueReadContext = Pick<QueueRouteContext, 'bridge' | 'store' | 'botManagedConversationsEnabled'>;

const EMPTY_REPO_QUEUE_STATS: QueueStats = { queued: 0, running: 0, completed: 0, failed: 0, cancelled: 0, total: 0, isPaused: false, isDraining: false, isAutopilotPaused: false };

export async function serializeReadTask(ctx: QueueReadContext, task: QueuedTask, enabled: boolean, detail = false): Promise<Record<string, unknown>> {
    const serialized = detail ? serializeTask(task) : serializeTaskSummary(task);
    const botControl = await projectQueueTaskBotControl(task, ctx.store, enabled);
    return botControl ? { ...serialized, botControl } : serialized;
}

export function serializeReadItem(ctx: QueueReadContext, item: QueuedTask | PauseMarker, enabled: boolean): Promise<Record<string, unknown>> {
    return 'kind' in item
        ? Promise.resolve(serializeQueueItemSummary(item))
        : serializeReadTask(ctx, item, enabled);
}

/**
 * One workspace's queue as `GET /api/queue?repoId=` serializes it (running
 * tasks enriched with `pendingAskUserCount`). Read-only: shared with the
 * repo-group chat feed so aggregated rows keep the exact per-repo shape.
 */
export async function readRepoQueueSnapshot(
    ctx: QueueReadContext,
    repoId: string,
): Promise<{ queued: Record<string, unknown>[]; running: Record<string, unknown>[]; stats: QueueStats }> {
    const enabled = ctx.botManagedConversationsEnabled?.() === true;
    const mgr = await getManagerByRepoIdentifier(repoId, ctx.bridge, ctx.store);
    if (!mgr) return { queued: [], running: [], stats: EMPTY_REPO_QUEUE_STATS };
    const queueItems = mgr.getQueueItems();
    const runningTasks = mgr.getRunning();
    const queued = await Promise.all(queueItems.map(item => serializeReadItem(ctx, item, enabled)));
    const running = await Promise.all(runningTasks.map(task => serializeReadTask(ctx, task, enabled)));
    const tasks = [...queueItems, ...runningTasks].filter((item): item is QueuedTask => !('kind' in item));
    const modes = projectQueueJobModes(ctx.store, tasks);
    const byId = new Map(tasks.map(task => [task.id, modes.get(task)]));
    for (const row of [...queued, ...running]) {
        if (row.type === 'chat') row.executionMode = byId.get(String(row.id)) ?? null;
    }
    await enrichPendingAskUserCounts(ctx.store, running);
    const repoGate = mgr.getRepoGate(repoId);
    return { queued, running, stats: repoGate ? { ...mgr.getStats(), repoGate } : mgr.getStats() };
}

/**
 * Enrich running tasks with `pendingAskUserCount` so the activity list can
 * immediately surface tasks that are waiting on the user for input (before
 * the WebSocket `process-updated` stream has had a chance to populate the
 * global process index on the client). Use the narrow batch lookup so we
 * don't load full process rows + all conversation turns just to read a
 * single JSON-array length out of `metadata`.
 */
export async function enrichPendingAskUserCounts(store: ProcessStore | undefined, running: Record<string, unknown>[]): Promise<void> {
    if (!store || running.length === 0) return;
    const storeWithCounts = store as unknown as {
        getPendingAskUserCounts?: (ids: readonly string[]) => Map<string, number>;
    };
    const ids: string[] = [];
    for (const task of running) {
        if (typeof task.processId === 'string') ids.push(task.processId);
    }
    if (ids.length > 0 && typeof storeWithCounts.getPendingAskUserCounts === 'function') {
        try {
            const counts = storeWithCounts.getPendingAskUserCounts(ids);
            for (const task of running) {
                const pid = typeof task.processId === 'string' ? task.processId : undefined;
                if (!pid) continue;
                const n = counts.get(pid);
                if (n && n > 0) task.pendingAskUserCount = n;
            }
        } catch {
            // Best-effort enrichment — never fail the list response over it.
        }
    } else if (ids.length > 0) {
        // Fallback path for stores without the batch helper (e.g. file store).
        await Promise.all(running.map(async (task) => {
            const processId = typeof task.processId === 'string' ? task.processId : undefined;
            if (!processId) return;
            try {
                const proc = await store.getProcess(processId);
                const count = Array.isArray(proc?.pendingAskUser) ? proc!.pendingAskUser!.length : 0;
                if (count > 0) task.pendingAskUserCount = count;
            } catch {
                // Best-effort enrichment — never fail the list response over it.
            }
        }));
    }
}

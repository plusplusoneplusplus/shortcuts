/**
 * Queue task read routes, plus the read helpers queue/queue-ops.ts lists with.
 *
 * GET /api/queue/:id       — Get single task
 * GET /api/queue/:id/resolved-prompt — Resolved prompt for a task
 */

import { sendJSON, sendError } from '../core/api-handler';
import { toQueueProcessId } from '@plusplusoneplusplus/forge';
import type { Route } from '../types';
import * as url from 'url';
import * as fs from 'fs';
import type { QueueStats, ProcessFilter, ProcessStore, QueuedTask, PauseMarker } from '@plusplusoneplusplus/forge';
import {
    serializeTask,
    serializeTaskSummary,
    serializeQueueItemSummary,
    getAggregateStats,
    getManagerByRepoIdentifier,
    getRepoIdentifierFromQuery,
    VALID_TASK_TYPES,
    type QueueRouteContext,
} from './queue-shared';
import { processToHistorySummary, processToTaskDetail } from '../shared/process-history-mapper';
import { projectBotControl, projectQueueTaskBotControl } from '../processes/bot-control-read-model';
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

export function registerQueueStatsRoutes(routes: Route[], ctx: QueueRouteContext): void {
    const { bridge, store, state } = ctx;
    const serializeReadTaskFor = (task: QueuedTask, enabled: boolean, detail = false) => serializeReadTask(ctx, task, enabled, detail);
    const serializeReadItemFor = (item: QueuedTask | PauseMarker, enabled: boolean) => serializeReadItem(ctx, item, enabled);

    // ------------------------------------------------------------------
    // GET /api/queue/:id/resolved-prompt — Resolve full prompt with plan file content
    // ------------------------------------------------------------------
    routes.push({
        method: 'GET',
        pattern: /^\/api\/queue\/([^/]+)\/resolved-prompt$/,
        handler: async (_req, res, match) => {
            const id = decodeURIComponent(match![1]);
            const task = bridge.findManagerForTask(id)?.getTask(id);
            if (!task) {
                return sendError(res, 404, 'Task not found');
            }

            const payload = task.payload as any;
            const result: Record<string, unknown> = { taskId: id, type: task.type };

            const planFilePath: string | undefined =
                payload?.planFilePath ??
                (Array.isArray(payload?.context?.files) && typeof payload.context.files[0] === 'string'
                    ? payload.context.files[0]
                    : undefined);
            if (planFilePath) {
                result.planFilePath = planFilePath;
                try {
                    if (fs.existsSync(planFilePath)) {
                        result.planFileContent = fs.readFileSync(planFilePath, 'utf-8');
                    }
                } catch {
                    // Non-fatal: plan file may be inaccessible
                }
            }

            if (payload?.promptFilePath) {
                result.promptFilePath = payload.promptFilePath;
                try {
                    if (fs.existsSync(payload.promptFilePath)) {
                        result.promptFileContent = fs.readFileSync(payload.promptFilePath, 'utf-8');
                    }
                } catch {
                    // Non-fatal
                }
            }

            const parts: string[] = [];
            if (result.planFileContent) {
                parts.push('=== Plan File ===\n' + result.planFileContent);
            }
            if (payload?.additionalContext) {
                parts.push('=== Additional Context ===\n' + payload.additionalContext);
            }
            if (payload?.promptContent) {
                parts.push('=== Prompt Content ===\n' + payload.promptContent);
            } else if (payload?.prompt) {
                parts.push('=== Prompt ===\n' + payload.prompt);
            } else if (payload?.promptTemplate) {
                parts.push('=== Prompt ===\n' + payload.promptTemplate);
            }
            if (parts.length > 0) {
                result.resolvedPrompt = parts.join('\n\n');
            }

            sendJSON(res, 200, result);
        },
    });

    // ------------------------------------------------------------------
    // GET /api/queue/:id — Get a single task by ID
    // ------------------------------------------------------------------
    routes.push({
        method: 'GET',
        pattern: /^\/api\/queue\/([^/]+)$/,
        handler: async (_req, res, match) => {
            const id = decodeURIComponent(match![1]);

            // Skip known sub-routes
            if (['stats', 'history', 'pause', 'resume', 'pause-autopilot', 'resume-autopilot', 'task-delay', 'force-fail-running', 'bulk', 'repos', 'pause-marker', 'summarize'].includes(id)) {
                return sendError(res, 404, 'Task not found');
            }

            const task = bridge.findManagerForTask(id)?.getTask(id);
            const botControlEnabled = ctx.botManagedConversationsEnabled?.() === true;
            if (task) {
                return sendJSON(res, 200, { task: await serializeReadTaskFor(task, botControlEnabled, true) });
            }

            // Fallback: check process store for completed/historical tasks
            if (store) {
                const processId = toQueueProcessId(id);
                const proc = await store.getProcess(processId) ?? await store.getProcess(id);
                if (proc) {
                    const reconstructed = processToTaskDetail(proc);
                    const serialized = serializeTask(reconstructed as QueuedTask);
                    const botControl = projectBotControl(proc.metadata?.botControl, botControlEnabled);
                    return sendJSON(res, 200, { task: botControl ? { ...serialized, botControl } : serialized });
                }
            }

            return sendError(res, 404, 'Task not found');
        },
    });
}

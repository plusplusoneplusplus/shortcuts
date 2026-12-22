/**
 * Queue reads and controls (list, stats, history, pause/resume, task delays,
 * pause markers, the PR gate, clear, and per-task move/freeze/admit/fail),
 * plus one task's detail, images and resolved prompt, and cancel.
 *
 * ChatService's GetQueue, UpdateQueue and the queue.* paths of UpdateChat call
 * these; the old `/api/queue/*` REST routes for them are gone. Answers keep
 * the old REST bodies so the RPC layer and the clients' compat facade share
 * one shape. Failures throw {@link QueueOpError} with the HTTP status the
 * route used to send.
 */

import { isValidTaskDelayMinutes, toQueueProcessId } from '@plusplusoneplusplus/forge';
import type { AIProcessStatus, PauseDurationHours, PauseScope, ProcessFilter, QueueStats, QueuedTask, TaskQueueManager } from '@plusplusoneplusplus/forge';
import { finalizeOrphanedProcess } from '../processes/finalize-orphaned-turn';
import { countRunningWork, readRunningProcessIds } from '../processes/running-work';
import { collectDescendantProcessIds } from '../routes/process-subtree';
import {
    getAggregateStats,
    getManagerByRepoIdentifier,
    getOrCreateManagerByRepoIdentifier,
    VALID_TASK_TYPES,
    type QueueRouteContext,
} from '../routes/queue-shared';
import { enrichPendingAskUserCounts, readRepoQueueSnapshot, serializeReadItem, serializeReadTask } from '../routes/queue-stats';
import * as fs from 'fs';
import { processToHistorySummary, processToTaskDetail } from '../shared/process-history-mapper';
import { projectBotControl } from '../processes/bot-control-read-model';
import { ImageBlobStore } from './image-blob-store';
import { serializeTask } from '../routes/queue-shared';
import type { QueueEnqueueOps } from '../routes/queue-enqueue';
import type { QueueProviderOps } from '../routes/queue-provider';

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

export interface QueueHistoryInput extends QueueRepoScope {
    type?: string;
    limit?: number;
    status?: string[];
}

export interface QueuePauseMarkerInput extends QueueRepoScope {
    afterIndex?: number;
    durationHours?: number;
    scope?: string;
}

type Row = Record<string, unknown>;

const DURATION_HOURS_ERROR = 'durationHours must be a number greater than 0 and at most 24';
const PAUSE_SCOPE_ERROR = "scope must be either 'all' or 'autopilot'";
const TASK_DELAY_MINUTES_ERROR = 'delayMinutes must be an integer between 1 and 1440, or null';
const DEFAULT_FAIL_REASON = 'Task was force-failed (assumed stale)';
const HISTORY_STATUSES: AIProcessStatus[] = ['completed', 'failed', 'cancelled'];
const HISTORY_LIMIT = 200;

function parsePauseScope(value: unknown): PauseScope | undefined {
    if (value === undefined) {return undefined;}
    if (value !== 'all' && value !== 'autopilot') {throw new QueueOpError(400, PAUSE_SCOPE_ERROR);}
    return value;
}

function parseDurationHours(value: unknown): PauseDurationHours | undefined {
    if (value === undefined) {return undefined;}
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 24) {
        throw new QueueOpError(400, DURATION_HOURS_ERROR);
    }
    return value as PauseDurationHours;
}

function pauseUntil(input: QueuePauseInput | undefined): number | undefined {
    const hasDuration = input?.durationHours !== undefined;
    const hasUntil = input?.until !== undefined;
    if (hasDuration && hasUntil) {throw new QueueOpError(400, 'Specify either durationHours or until, not both');}
    if (hasDuration) {return Date.now() + parseDurationHours(input!.durationHours)! * 60 * 60 * 1000;}
    if (!hasUntil) {return undefined;}
    const until = typeof input!.until === 'number' ? input!.until : Date.parse(String(input!.until));
    if (!Number.isFinite(until) || until <= Date.now()) {throw new QueueOpError(400, 'until must be a future timestamp');}
    return until;
}

function failReason(error: unknown): string {
    return typeof error === 'string' && error.trim() ? error.trim() : DEFAULT_FAIL_REASON;
}

function checkType(type: string | undefined): string | undefined {
    if (type && !VALID_TASK_TYPES.has(type)) {
        throw new QueueOpError(400, `Invalid type filter: ${type}. Valid types: ${Array.from(VALID_TASK_TYPES).join(', ')}`);
    }
    return type || undefined;
}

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

    function repoStats(mgr: TaskQueueManager, repoId: string): QueueStats {
        const gate = mgr.getRepoGate(repoId);
        return gate ? { ...mgr.getStats(), repoGate: gate } : mgr.getStats();
    }

    /**
     * `running` counts running work, not just running tasks: processes the
     * store has running (sandbox chats between tasks, dreams, git operations)
     * join the queue's running tasks, each chat once. Busy, drain and update
     * checks read this.
     */
    async function withRunningWork(stats: QueueStats, runningTasks: QueuedTask[], workspaceId?: string): Promise<QueueStats> {
        const running = countRunningWork(runningTasks, await readRunningProcessIds(store, workspaceId));
        if (running <= stats.running) {return stats;}
        return { ...stats, running, total: stats.total + running - stats.running };
    }
    const allRunningTasks = () => managers().flatMap(mgr => mgr.getRunning());

    const ops = {
        async list(q: QueueRepoScope & { type?: string } = {}): Promise<{ queued: Row[]; running: Row[]; stats: QueueStats }> {
            const type = checkType(q.type);
            let queued: Row[];
            let running: Row[];
            let stats: QueueStats;
            if (q.repoId) {
                ({ queued, running, stats } = await readRepoQueueSnapshot(ctx, q.repoId));
                const mgr = await managerFor(q.repoId, false).catch(() => undefined);
                stats = await withRunningWork(stats, mgr?.getRunning() ?? [], q.repoId);
            } else {
                queued = [];
                running = [];
                const enabled = botControl();
                for (const mgr of managers()) {
                    queued.push(...await Promise.all(mgr.getQueueItems().map(item => serializeReadItem(ctx, item, enabled))));
                    running.push(...await Promise.all(mgr.getRunning().map(task => serializeReadTask(ctx, task, enabled))));
                }
                stats = await withRunningWork(getAggregateStats(bridge, state), allRunningTasks());
                await enrichPendingAskUserCounts(store, running);
            }
            if (type) {
                queued = queued.filter(t => t.kind === 'pause-marker' || t.type === type);
                running = running.filter(t => t.type === type);
            }
            return { queued, running, stats };
        },

        async stats(q: QueueRepoScope = {}): Promise<{ stats: QueueStats }> {
            if (!q.repoId) {return { stats: await withRunningWork(getAggregateStats(bridge, state), allRunningTasks()) };}
            const mgr = await managerFor(q.repoId, false);
            return { stats: await withRunningWork(repoStats(mgr, q.repoId), mgr.getRunning(), q.repoId) };
        },

        async history(q: QueueHistoryInput = {}): Promise<{ history: Row[] }> {
            const type = checkType(q.type);
            const enabled = botControl();
            // In-memory history first: it holds tasks cancelled before they ever ran.
            const sources = q.repoId
                ? [await getManagerByRepoIdentifier(q.repoId, bridge, store)].filter((m): m is TaskQueueManager => !!m)
                : managers();
            const history: Row[] = [];
            for (const mgr of sources) {
                history.push(...await Promise.all(mgr.getHistory().map(task => serializeReadTask(ctx, task, enabled))));
            }
            const seen = new Set(history.map(t => t.id as string));
            if (store) {
                const filter: ProcessFilter = { status: HISTORY_STATUSES, exclude: ['conversation', 'toolCalls'], limit: HISTORY_LIMIT };
                if (q.repoId) {filter.workspaceId = q.repoId;}
                if (type) {filter.type = type;}
                for (const proc of await store.getAllProcesses(filter)) {
                    const summary = processToHistorySummary(proc, enabled) as unknown as Row;
                    if (!seen.has(summary.id as string)) {
                        seen.add(summary.id as string);
                        history.push(summary);
                    }
                }
            }
            let rows = type ? history.filter(t => t.type === type) : history;
            if (q.status?.length) {rows = rows.filter(t => q.status!.includes(String(t.status)));}
            const time = (t: Row) => (t.completedAt as number) ?? (t.createdAt as number) ?? 0;
            rows.sort((a, b) => time(b) - time(a));
            const limit = q.limit && q.limit > 0 ? Math.min(q.limit, HISTORY_LIMIT) : undefined;
            return { history: limit ? rows.slice(0, limit) : rows };
        },

        repos() {
            const repos = [...bridge.registry.getAllQueues()].map(([rootPath, mgr]) => {
                const queuedCount = mgr.getQueued().length;
                const runningCount = mgr.getRunning().length;
                return {
                    repoId: bridge.getRepoIdForPath(rootPath),
                    rootPath,
                    isPaused: mgr.isPaused(),
                    taskCount: queuedCount + runningCount,
                    queuedCount,
                    runningCount,
                };
            });
            return { repos };
        },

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

        async releaseRepoGate(scope: QueueRepoScope = {}) {
            if (!scope.repoId) {throw new QueueOpError(400, 'repoId or workspace is required');}
            const mgr = await managerFor(scope.repoId, false);
            const gate = mgr.getRepoGate(scope.repoId);
            if (!gate || !mgr.releaseRepoGate(scope.repoId, gate.chainId)) {
                throw new QueueOpError(409, `No active repo gate for repoId: ${scope.repoId}`);
            }
            mgr.resumeRepo(scope.repoId);
            process.stderr.write(`[Queue] repo-gate released manually repoId=${scope.repoId}\n`);
            return { repoId: scope.repoId, released: true, stats: mgr.getStats() };
        },

        async pauseAutopilot(scope: QueueRepoScope = {}, options?: QueuePauseInput) {
            const until = pauseUntil(options);
            if (scope.repoId) {
                const mgr = await managerFor(scope.repoId);
                mgr.pauseAutopilot(until);
                process.stderr.write(`[Queue] pause-autopilot repoId=${scope.repoId}\n`);
                const stats = mgr.getStats();
                return { repoId: scope.repoId, isAutopilotPaused: true, autopilotPausedUntil: stats.autopilotPausedUntil, stats };
            }
            state.globalAutopilotPaused = true;
            state.globalAutopilotPausedUntil = until;
            state.globalAutopilotPauseSource = 'manual';
            for (const mgr of managers()) {mgr.pauseAutopilot(until);}
            process.stderr.write('[Queue] pause-autopilot repoId=global\n');
            const stats = getAggregateStats(bridge, state);
            return { isAutopilotPaused: true, autopilotPausedUntil: stats.autopilotPausedUntil, stats };
        },

        async resumeAutopilot(scope: QueueRepoScope = {}) {
            if (scope.repoId) {
                const mgr = await managerFor(scope.repoId);
                mgr.resumeAutopilot();
                process.stderr.write(`[Queue] resume-autopilot repoId=${scope.repoId}\n`);
                return { repoId: scope.repoId, isAutopilotPaused: false, stats: mgr.getStats() };
            }
            state.globalAutopilotPaused = false;
            state.globalAutopilotPausedUntil = undefined;
            state.globalAutopilotPauseSource = undefined;
            for (const mgr of managers()) {mgr.resumeAutopilot();}
            process.stderr.write('[Queue] resume-autopilot repoId=global\n');
            return { isAutopilotPaused: false, stats: getAggregateStats(bridge, state) };
        },

        async setTaskDelay(request: { scope?: unknown; delayMinutes?: unknown }, repoScope: QueueRepoScope = {}) {
            const scope = parsePauseScope(request.scope);
            if (scope === undefined) {throw new QueueOpError(400, PAUSE_SCOPE_ERROR);}
            if (request.delayMinutes !== null && !isValidTaskDelayMinutes(request.delayMinutes)) {
                throw new QueueOpError(400, TASK_DELAY_MINUTES_ERROR);
            }
            const delayMinutes = request.delayMinutes as Parameters<TaskQueueManager['setTaskDelayMinutes']>[1];
            if (repoScope.repoId) {
                const mgr = await managerFor(repoScope.repoId);
                mgr.setTaskDelayMinutes(scope, delayMinutes);
                return { repoId: repoScope.repoId, scope, taskDelayMinutes: delayMinutes, stats: mgr.getStats() };
            }
            if (scope === 'all') {state.globalTaskDelayMinutes = delayMinutes ?? undefined;}
            else {state.globalAutopilotTaskDelayMinutes = delayMinutes ?? undefined;}
            for (const mgr of managers()) {mgr.setTaskDelayMinutes(scope, delayMinutes);}
            return { scope, taskDelayMinutes: delayMinutes, stats: getAggregateStats(bridge, state) };
        },

        async skipTaskDelay(scopeName: unknown, repoScope: QueueRepoScope = {}) {
            const scope = parsePauseScope(scopeName);
            if (scope === undefined) {throw new QueueOpError(400, PAUSE_SCOPE_ERROR);}
            if (repoScope.repoId) {
                const mgr = await managerFor(repoScope.repoId);
                mgr.skipTaskDelay(scope);
                return { repoId: repoScope.repoId, scope, stats: mgr.getStats() };
            }
            for (const mgr of managers()) {mgr.skipTaskDelay(scope);}
            return { scope, stats: getAggregateStats(bridge, state) };
        },

        async insertPauseMarker(request: QueuePauseMarkerInput = {}) {
            const afterIndex = typeof request.afterIndex === 'number' ? request.afterIndex : -1;
            const durationHours = parseDurationHours(request.durationHours);
            const scope = parsePauseScope(request.scope);
            let mgr: TaskQueueManager | undefined;
            if (request.repoId) {
                mgr = await managerFor(request.repoId, false);
            } else {
                mgr = managers()[0];
                if (!mgr) {throw new QueueOpError(400, 'No queue available — provide repoId');}
            }
            const markerId = mgr.insertPauseMarker(afterIndex, durationHours, scope);
            process.stderr.write(`[Queue] pause-marker inserted markerId=${markerId} afterIndex=${afterIndex} repoId=${request.repoId || '-'}\n`);
            return {
                markerId,
                afterIndex,
                ...(durationHours !== undefined ? { durationHours } : {}),
                ...(scope !== undefined ? { scope } : {}),
            };
        },

        removePauseMarker(markerId: string) {
            if (!managers().some(mgr => mgr.removePauseMarker(markerId))) {
                throw new QueueOpError(404, 'Pause marker not found');
            }
            process.stderr.write(`[Queue] pause-marker removed markerId=${markerId}\n`);
            return { removed: true, markerId };
        },

        async forceFailRunning(error?: string) {
            const reason = failReason(error);
            const processIds: string[] = [];
            let count = 0;
            for (const mgr of managers()) {
                processIds.push(...mgr.getRunning().map(t => t.processId).filter((pid): pid is string => !!pid));
                count += mgr.forceFailRunning(reason);
            }
            process.stderr.write(`[Queue] force-fail-running count=${count}\n`);
            if (store) {
                for (const pid of processIds) {await finalizeOrphanedProcess(store, pid, reason);}
            }
            return { forceFailed: count, stats: getAggregateStats(bridge, state) };
        },

        async clear(scope: QueueRepoScope = {}) {
            let count = 0;
            const targets = scope.repoId
                ? [await getManagerByRepoIdentifier(scope.repoId, bridge, store)].filter((m): m is TaskQueueManager => !!m)
                : managers();
            for (const mgr of targets) {
                count += mgr.getQueued().length;
                mgr.clear();
            }
            return { cleared: count, stats: getAggregateStats(bridge, state) };
        },

        async clearHistory(scope: QueueRepoScope = {}): Promise<{ cleared: number | boolean }> {
            const targets = scope.repoId
                ? [await getManagerByRepoIdentifier(scope.repoId, bridge, store)].filter((m): m is TaskQueueManager => !!m)
                : managers();
            for (const mgr of targets) {mgr.clearHistory();}
            if (!store) {return { cleared: true };}
            const filter: ProcessFilter = { status: HISTORY_STATUSES };
            if (scope.repoId) {filter.workspaceId = scope.repoId;}
            return { cleared: await store.clearProcesses(filter) };
        },

        async deleteHistoryEntry(taskId: string) {
            const mgr = managerOfTask(taskId);
            const task = mgr?.getTask(taskId);
            if (task) {
                if (!(HISTORY_STATUSES as string[]).includes(task.status)) {
                    throw new QueueOpError(409, 'Task is still running or queued; cannot delete');
                }
                mgr!.removeHistoryEntry(taskId);
            }
            let found = false;
            if (store) {
                for (const pid of [toQueueProcessId(taskId), taskId]) {
                    try {
                        if (!(await store.getProcess(pid))) {continue;}
                        // Remove the whole spawned subtree, then the root, so no child points at a deleted parent.
                        for (const id of await collectDescendantProcessIds(store, pid)) {await store.removeProcess(id);}
                        await store.removeProcess(pid);
                        found = true;
                        break;
                    } catch {
                        // Non-fatal
                    }
                }
            }
            if (!found && !mgr) {throw new QueueOpError(404, 'History entry not found');}
            process.stderr.write(`[Queue] history entry deleted taskId=${taskId}\n`);
            return { deleted: true, taskId };
        },

        async forceFail(taskId: string, error?: string) {
            const reason = failReason(error);
            const mgr = managerOfTask(taskId);
            const processId = mgr?.getTask(taskId)?.processId;
            if (!(mgr?.forceFailTask(taskId, reason) ?? false)) {throw new QueueOpError(404, 'Task not found or not running');}
            process.stderr.write(`[Queue] force-fail task=${taskId}\n`);
            if (store && processId) {await finalizeOrphanedProcess(store, processId, reason);}
            return { forceFailed: true, stats: getAggregateStats(bridge, state) };
        },

        moveToTop(taskId: string) {
            if (!(managerOfTask(taskId)?.moveToTop(taskId) ?? false)) {throw new QueueOpError(404, 'Task not found in queue');}
            process.stderr.write(`[Queue] move-to-top task=${taskId}\n`);
            return { moved: true, position: 1 };
        },

        moveUp(taskId: string) {
            if (!(managerOfTask(taskId)?.moveUp(taskId) ?? false)) {throw new QueueOpError(404, 'Task not found or already at top');}
            process.stderr.write(`[Queue] move-up task=${taskId}\n`);
            return { moved: true, position: managerOfTask(taskId)?.getPosition(taskId) };
        },

        moveDown(taskId: string) {
            if (!(managerOfTask(taskId)?.moveDown(taskId) ?? false)) {throw new QueueOpError(404, 'Task not found or already at bottom');}
            process.stderr.write(`[Queue] move-down task=${taskId}\n`);
            return { moved: true, position: managerOfTask(taskId)?.getPosition(taskId) };
        },

        moveToPosition(taskId: string, position: number) {
            if (!Number.isInteger(position) || position < 0) {throw new QueueOpError(400, 'position must be a whole number, 0 or more');}
            if (!(managerOfTask(taskId)?.moveToPosition(taskId, position) ?? false)) {throw new QueueOpError(404, 'Task not found in queue');}
            process.stderr.write(`[Queue] move-to-position task=${taskId} position=${position}\n`);
            return { moved: true, position: managerOfTask(taskId)?.getPosition(taskId) };
        },

        freeze(taskId: string, options?: { durationHours?: number }) {
            const durationHours = parseDurationHours(options?.durationHours);
            if (!(managerOfTask(taskId)?.freezeTask(taskId, durationHours) ?? false)) {throw new QueueOpError(404, 'Task not found in queue');}
            process.stderr.write(`[Queue] freeze task=${taskId} durationHours=${durationHours ?? '-'}\n`);
            return { frozen: true, task: managerOfTask(taskId)?.getTask(taskId) };
        },

        unfreeze(taskId: string) {
            if (!(managerOfTask(taskId)?.unfreezeTask(taskId) ?? false)) {throw new QueueOpError(404, 'Task not found in queue or not frozen');}
            process.stderr.write(`[Queue] unfreeze task=${taskId}\n`);
            return { unfrozen: true, task: managerOfTask(taskId)?.getTask(taskId) };
        },

        admit(taskId: string) {
            if (!(managerOfTask(taskId)?.admitTask(taskId) ?? false)) {throw new QueueOpError(404, 'Task not found in queue');}
            process.stderr.write(`[Queue] admit task=${taskId}\n`);
            return { admitted: true, task: managerOfTask(taskId)?.getTask(taskId) };
        },

        unadmit(taskId: string) {
            if (!(managerOfTask(taskId)?.unadmitTask(taskId) ?? false)) {throw new QueueOpError(404, 'Task not found in queue or not admitted');}
            process.stderr.write(`[Queue] unadmit task=${taskId}\n`);
            return { unadmitted: true, task: managerOfTask(taskId)?.getTask(taskId) };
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

        /** One task as GET /api/queue/:id answered: the tracked task in detail, else its stored process rebuilt (history). */
        async detail(taskId: string): Promise<{ task: Row }> {
            const task = managerOfTask(taskId)?.getTask(taskId);
            if (task) {return { task: await serializeReadTask(ctx, task, botControl(), true) };}
            if (store) {
                const proc = await store.getProcess(toQueueProcessId(taskId)) ?? await store.getProcess(taskId);
                if (proc) {
                    const serialized = serializeTask(processToTaskDetail(proc) as QueuedTask);
                    const control = projectBotControl(proc.metadata?.botControl, botControl());
                    return { task: control ? { ...serialized, botControl: control } : serialized };
                }
            }
            throw new QueueOpError(404, 'Task not found');
        },

        /** A queued task's externalized image attachments (data URLs); empty when it has none. */
        async images(taskId: string): Promise<{ images: string[] }> {
            const task = managerOfTask(taskId)?.getTask(taskId);
            if (!task) {throw new QueueOpError(404, 'Task not found');}
            const filePath = (task.payload as { imagesFilePath?: unknown })?.imagesFilePath;
            if (typeof filePath !== 'string' || !filePath) {return { images: [] };}
            try {
                return { images: await ImageBlobStore.loadImages(filePath) };
            } catch {
                return { images: [] };
            }
        },

        /** The prompt a tracked task will run with: plan/prompt file contents plus its prompt text. */
        resolvedPrompt(taskId: string): Row {
            const task = managerOfTask(taskId)?.getTask(taskId);
            if (!task) {throw new QueueOpError(404, 'Task not found');}
            return resolveTaskPrompt(taskId, task);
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

function readIfExists(filePath: string): string | undefined {
    try {
        return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf-8') : undefined;
    } catch {
        return undefined;
    }
}

/** The resolved-prompt view of a task: plan and prompt files read, then the parts joined. */
export function resolveTaskPrompt(taskId: string, task: Pick<QueuedTask, 'type' | 'payload'>): Row {
    const payload = (task.payload ?? {}) as Record<string, any>;
    const result: Row = { taskId, type: task.type };
    const planFilePath: string | undefined = payload.planFilePath
        ?? (Array.isArray(payload.context?.files) && typeof payload.context.files[0] === 'string' ? payload.context.files[0] : undefined);
    if (planFilePath) {
        result.planFilePath = planFilePath;
        const content = readIfExists(planFilePath);
        if (content !== undefined) {result.planFileContent = content;}
    }
    if (payload.promptFilePath) {
        result.promptFilePath = payload.promptFilePath;
        const content = readIfExists(payload.promptFilePath);
        if (content !== undefined) {result.promptFileContent = content;}
    }
    const parts: string[] = [];
    if (result.planFileContent) {parts.push('=== Plan File ===\n' + result.planFileContent);}
    if (payload.additionalContext) {parts.push('=== Additional Context ===\n' + payload.additionalContext);}
    if (payload.promptContent) {parts.push('=== Prompt Content ===\n' + payload.promptContent);}
    else if (payload.prompt) {parts.push('=== Prompt ===\n' + payload.prompt);}
    else if (payload.promptTemplate) {parts.push('=== Prompt ===\n' + payload.promptTemplate);}
    if (parts.length > 0) {result.resolvedPrompt = parts.join('\n\n');}
    return result;
}

/** Queue reads and controls, the chat-creating enqueue, retry and summarize, and a queued chat's provider. */
export type QueueOps = ReturnType<typeof createQueueOps> & QueueEnqueueOps & QueueProviderOps;

/**
 * The queue page's old REST client calls (`client.queue.list`, `pause`,
 * `freeze`, ... in coc-client) over ChatService's GetQueue, UpdateQueue,
 * UpdateChat (queue.* paths) and StopChat, answering in the REST shapes
 * (`{ queued, running, stats }`, `{ paused, stats }`, `{ moved, position }`,
 * ...). Also the row <-> message converters the server and the mock share.
 * Browser-safe.
 */
import { create, type JsonObject } from '@bufbuild/protobuf';
import { timestampDate, timestampFromMs, type Timestamp } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type Client } from '@connectrpc/connect';
import { ChatSchema, type ChatService } from './gen/coc/v1/chat_pb';
import {
    PauseMarkerSchema, QueueItemSchema, QueueScope, QueueStatsSchema, QueueTaskSchema, RepoGateSchema, RepoQueueSchema,
    type PauseMarker, type Queue, type QueueItem, type QueueStats, type QueueTask, type RepoQueue,
} from './gen/coc/v1/queue_pb';

type Row = Record<string, unknown>;

/** The chat id of a queue task (queue tasks run in `queue_<task id>` chats). */
export function chatIdOfQueueTask(taskId: string): string {
    return taskId.startsWith('queue_') ? taskId : `queue_${taskId}`;
}

/** The queue task id behind a queue chat id (`queue_<taskId>`); other ids come back unchanged. */
export function taskIdOfChat(chatId: string): string {
    return chatId.startsWith('queue_') ? chatId.slice('queue_'.length) : chatId;
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const tsOf = (ms: unknown): Timestamp | undefined => (num(ms) !== undefined ? timestampFromMs(ms as number) : undefined);
const msOf = (t: Timestamp | undefined) => (t ? timestampDate(t).getTime() : undefined);
const jsonClean = (value: unknown): JsonObject => JSON.parse(JSON.stringify(value ?? {})) as JsonObject;

export const scopeOf = (name: unknown): QueueScope =>
    name === 'autopilot' ? QueueScope.AUTOPILOT : name === 'all' ? QueueScope.ALL : QueueScope.UNSPECIFIED;
export const scopeName = (scope: QueueScope): 'all' | 'autopilot' | undefined =>
    scope === QueueScope.AUTOPILOT ? 'autopilot' : scope === QueueScope.ALL ? 'all' : undefined;

/** A REST task row (list, history or the task itself) as a QueueTask. */
export function queueTaskFromRow(row: Row, position = -1): QueueTask {
    return create(QueueTaskSchema, {
        id: str(row.id),
        chatId: str(row.processId),
        repoId: str(row.repoId),
        type: str(row.type),
        priority: str(row.priority),
        status: str(row.status),
        createdAt: tsOf(row.createdAt),
        displayName: str(row.displayName),
        frozen: row.frozen === true,
        frozenUntil: tsOf(row.frozenUntil),
        admitted: row.admitted === true,
        position,
        details: jsonClean(row),
    });
}

/** A queue task read: a chat the server doesn't know answers as the task routes did ("Task not found"). */
async function taskRead<T>(call: Promise<T>): Promise<T> {
    try {
        return await call;
    } catch (err) {
        if (err instanceof ConnectError && err.code === Code.NotFound) {throw new ConnectError('Task not found', Code.NotFound);}
        throw err;
    }
}

/** The REST row a QueueTask came from. */
export function queueTaskRow(task: QueueTask): Row {
    const details = (task.details ?? {}) as Row;
    return { ...details, id: task.id };
}

function pauseMarkerFromRow(row: Row): PauseMarker {
    return create(PauseMarkerSchema, {
        id: str(row.id),
        createdAt: tsOf(row.createdAt),
        durationHours: num(row.durationHours) ?? 0,
        scope: scopeOf(row.scope),
        afterIndex: -1,
    });
}

function pauseMarkerRow(marker: PauseMarker): Row {
    const scope = scopeName(marker.scope);
    return {
        kind: 'pause-marker',
        id: marker.id,
        createdAt: msOf(marker.createdAt) ?? 0,
        ...(marker.durationHours ? { durationHours: marker.durationHours } : {}),
        ...(scope ? { scope } : {}),
    };
}

export function queueItemFromRow(row: Row, position: number): QueueItem {
    return row.kind === 'pause-marker'
        ? create(QueueItemSchema, { kind: { case: 'pauseMarker', value: pauseMarkerFromRow(row) } })
        : create(QueueItemSchema, { kind: { case: 'task', value: queueTaskFromRow(row, position) } });
}

export function queueItemRow(item: QueueItem): Row | undefined {
    if (item.kind.case === 'task') {return queueTaskRow(item.kind.value);}
    if (item.kind.case === 'pauseMarker') {return pauseMarkerRow(item.kind.value);}
    return undefined;
}

/** The REST stats object as QueueStats. */
export function queueStatsFromRest(stats: Row | undefined): QueueStats {
    const s = stats ?? {};
    const gate = s.repoGate as Row | undefined;
    return create(QueueStatsSchema, {
        queued: num(s.queued) ?? 0,
        running: num(s.running) ?? 0,
        completed: num(s.completed) ?? 0,
        failed: num(s.failed) ?? 0,
        cancelled: num(s.cancelled) ?? 0,
        total: num(s.total) ?? 0,
        paused: s.isPaused === true,
        pausedUntil: tsOf(s.pausedUntil),
        draining: s.isDraining === true,
        pausedRepos: Array.isArray(s.pausedRepos) ? s.pausedRepos.map(String) : [],
        autopilotPaused: s.isAutopilotPaused === true,
        autopilotPausedUntil: tsOf(s.autopilotPausedUntil),
        pauseReason: s.pauseReason && typeof s.pauseReason === 'object' ? jsonClean(s.pauseReason) : undefined,
        pauseSource: str(s.pauseSource),
        autopilotPauseSource: str(s.autopilotPauseSource),
        taskDelayMinutes: num(s.taskDelayMinutes) ?? 0,
        taskDelayUntil: tsOf(s.taskDelayUntil),
        autopilotTaskDelayMinutes: num(s.autopilotTaskDelayMinutes) ?? 0,
        autopilotTaskDelayUntil: tsOf(s.autopilotTaskDelayUntil),
        repoGate: gate ? create(RepoGateSchema, {
            chainId: str(gate.chainId),
            implementTaskId: str(gate.implementTaskId),
            submissionStatus: str(gate.submissionStatus),
            prUrl: str(gate.prUrl),
            prNumber: num(gate.prNumber) ?? 0,
            reason: str(gate.reason),
        }) : undefined,
    });
}

/** QueueStats in the REST shape. */
export function queueStatsRest(stats: QueueStats | undefined): Row {
    if (!stats) {return { queued: 0, running: 0, completed: 0, failed: 0, cancelled: 0, total: 0, isPaused: false, isDraining: false, isAutopilotPaused: false };}
    const opt = (key: string, value: unknown) => (value === undefined || value === '' || value === 0 ? {} : { [key]: value });
    const gate = stats.repoGate;
    return {
        queued: stats.queued,
        running: stats.running,
        completed: stats.completed,
        failed: stats.failed,
        cancelled: stats.cancelled,
        total: stats.total,
        isPaused: stats.paused,
        ...opt('pausedUntil', msOf(stats.pausedUntil)),
        isDraining: stats.draining,
        ...(stats.pausedRepos.length ? { pausedRepos: [...stats.pausedRepos] } : {}),
        isAutopilotPaused: stats.autopilotPaused,
        ...opt('autopilotPausedUntil', msOf(stats.autopilotPausedUntil)),
        ...(stats.pauseReason ? { pauseReason: stats.pauseReason } : {}),
        ...opt('pauseSource', stats.pauseSource),
        ...opt('autopilotPauseSource', stats.autopilotPauseSource),
        ...opt('taskDelayMinutes', stats.taskDelayMinutes),
        ...opt('taskDelayUntil', msOf(stats.taskDelayUntil)),
        ...opt('autopilotTaskDelayMinutes', stats.autopilotTaskDelayMinutes),
        ...opt('autopilotTaskDelayUntil', msOf(stats.autopilotTaskDelayUntil)),
        ...(gate ? {
            repoGate: {
                chainId: gate.chainId,
                implementTaskId: gate.implementTaskId,
                ...opt('submissionStatus', gate.submissionStatus),
                ...opt('prUrl', gate.prUrl),
                ...opt('prNumber', gate.prNumber),
                ...opt('reason', gate.reason),
            },
        } : {}),
    };
}

export function repoQueueFromRow(row: Row): RepoQueue {
    return create(RepoQueueSchema, {
        repoId: str(row.repoId), rootPath: str(row.rootPath), paused: row.isPaused === true,
        queuedCount: num(row.queuedCount) ?? 0, runningCount: num(row.runningCount) ?? 0,
    });
}

/** `{ repoId }` (or a bare workspace id) as the old client took it. */
export type QueueScopeArg = string | { workspace?: string; repoId?: string } | undefined;
const repoOf = (scope: QueueScopeArg) => (typeof scope === 'string' ? scope : scope?.workspace || scope?.repoId || '');
const withRepo = (repoId: string) => (repoId ? { repoId } : {});

export interface QueuePauseOptionsArg {
    durationHours?: number;
    until?: number | string;
}

const DURATION_HOURS_ERROR = 'durationHours must be a number greater than 0 and at most 24';

/** Checks a REST-style durationHours (pause, pause marker, freeze): (0, 24]. */
function durationHoursOf(value: unknown): number {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 24) {
        throw new ConnectError(DURATION_HOURS_ERROR, Code.InvalidArgument);
    }
    return value;
}

function untilOf(options: QueuePauseOptionsArg | undefined): Timestamp | undefined {
    if (options?.durationHours !== undefined && options.until !== undefined) {
        throw new ConnectError('Specify either durationHours or until, not both', Code.InvalidArgument);
    }
    if (options?.durationHours !== undefined) {
        const h = durationHoursOf(options.durationHours);
        return timestampFromMs(Date.now() + h * 3_600_000);
    }
    if (options?.until === undefined) {return undefined;}
    const ms = typeof options.until === 'number' ? options.until : Date.parse(String(options.until));
    if (!Number.isFinite(ms) || ms <= Date.now()) {throw new ConnectError('until must be a future timestamp', Code.InvalidArgument);}
    return timestampFromMs(ms);
}

export function createQueueFacade(rpc: Client<typeof ChatService>) {
    const get = async (req: Parameters<Client<typeof ChatService>['getQueue']>[0]): Promise<Queue> =>
        (await rpc.getQueue(req)).queue!;
    const stats = (queue: Queue | undefined) => queueStatsRest(queue?.stats);
    const update = (req: Parameters<Client<typeof ChatService>['updateQueue']>[0]) => rpc.updateQueue(req);
    const chatQueue = async (taskId: string, paths: string[], queue: { position?: number; priority?: string; frozen?: boolean; frozenUntil?: Timestamp; admitted?: boolean }) => {
        const res = await rpc.updateChat({
            chat: create(ChatSchema, { id: chatIdOfQueueTask(taskId), queue: create(QueueTaskSchema, { position: -1, ...queue }) }),
            updateMask: { paths },
        });
        return res.chat?.queue;
    };
    const position = async (taskId: string): Promise<number> => {
        const chat = (await rpc.getChat({ id: chatIdOfQueueTask(taskId) })).chat;
        const pos = chat?.queue?.position ?? -1;
        if (pos < 0) {throw new ConnectError('Task not found in queue', Code.NotFound);}
        return pos;
    };
    const moved = (task: QueueTask | undefined) => ({ moved: true, position: task && task.position >= 0 ? task.position + 1 : undefined });

    return {
        async list(query: { workspace?: string; repoId?: string; type?: string } = {}) {
            const queue = await get({ repoId: repoOf(query), type: query.type ?? '' });
            return {
                queued: queue.queued.map(queueItemRow).filter((r): r is Row => !!r),
                running: queue.running.map(queueTaskRow),
                stats: stats(queue),
            };
        },

        async stats(query: { workspace?: string; repoId?: string } = {}) {
            return { stats: stats(await get({ repoId: repoOf(query), statsOnly: true })) };
        },

        async history(query: { workspace?: string; repoId?: string; type?: string; limit?: number; status?: string | string[] } = {}) {
            const statuses = query.status === undefined ? [] : Array.isArray(query.status) ? query.status : String(query.status).split(',').filter(Boolean);
            const queue = await get({
                repoId: repoOf(query), type: query.type ?? '', includeHistory: true, historyLimit: query.limit ?? 0, historyStatuses: statuses,
            });
            return { history: queue.history.map(queueTaskRow) };
        },

        async repos() {
            const queue = await get({ includeRepos: true, statsOnly: true });
            return {
                repos: queue.repos.map(r => ({
                    repoId: r.repoId, rootPath: r.rootPath, isPaused: r.paused,
                    taskCount: r.queuedCount + r.runningCount, queuedCount: r.queuedCount, runningCount: r.runningCount,
                })),
            };
        },

        async pause(scope?: QueueScopeArg, options?: QueuePauseOptionsArg) {
            const repoId = repoOf(scope);
            const res = await update({ repoId, controls: { paused: true, pausedUntil: untilOf(options) }, updateMask: { paths: ['paused'] } });
            const s = stats(res.queue);
            return { ...withRepo(repoId), paused: true, pausedUntil: s.pausedUntil as number | undefined, stats: s };
        },

        async resume(scope?: QueueScopeArg) {
            const repoId = repoOf(scope);
            const res = await update({ repoId, controls: { paused: false }, updateMask: { paths: ['paused'] } });
            return { ...withRepo(repoId), paused: false, stats: stats(res.queue) };
        },

        async releaseRepoGate(scope: QueueScopeArg) {
            const repoId = repoOf(scope);
            const res = await update({ repoId, releaseRepoGate: true });
            return { ...withRepo(repoId), released: true, stats: stats(res.queue) };
        },

        async pauseAutopilot(scope?: QueueScopeArg, options?: QueuePauseOptionsArg) {
            const repoId = repoOf(scope);
            const res = await update({ repoId, controls: { autopilotPaused: true, autopilotPausedUntil: untilOf(options) }, updateMask: { paths: ['autopilot_paused'] } });
            const s = stats(res.queue);
            return { ...withRepo(repoId), isAutopilotPaused: true, autopilotPausedUntil: s.autopilotPausedUntil as number | undefined, stats: s };
        },

        async resumeAutopilot(scope?: QueueScopeArg) {
            const repoId = repoOf(scope);
            const res = await update({ repoId, controls: { autopilotPaused: false }, updateMask: { paths: ['autopilot_paused'] } });
            return { ...withRepo(repoId), isAutopilotPaused: false, stats: stats(res.queue) };
        },

        async setTaskDelay(request: { scope: 'all' | 'autopilot' | string; delayMinutes: number | null }, scope?: QueueScopeArg) {
            const repoId = repoOf(scope);
            if (request.scope !== 'all' && request.scope !== 'autopilot') {
                throw new ConnectError("scope must be either 'all' or 'autopilot'", Code.InvalidArgument);
            }
            const d: unknown = request.delayMinutes;
            if (d !== null && (typeof d !== 'number' || !Number.isInteger(d) || d < 1 || d > 1440)) {
                throw new ConnectError('delayMinutes must be an integer between 1 and 1440, or null', Code.InvalidArgument);
            }
            const minutes = request.delayMinutes ?? 0;
            const path = request.scope === 'all' ? 'task_delay_minutes' : 'autopilot_task_delay_minutes';
            const res = await update({
                repoId,
                controls: request.scope === 'all' ? { taskDelayMinutes: minutes } : { autopilotTaskDelayMinutes: minutes },
                updateMask: { paths: [path] },
            });
            return { ...withRepo(repoId), scope: request.scope, taskDelayMinutes: request.delayMinutes, stats: stats(res.queue) };
        },

        async skipTaskDelay(scopeName: 'all' | 'autopilot' | string, scope?: QueueScopeArg) {
            const repoId = repoOf(scope);
            if (scopeName !== 'all' && scopeName !== 'autopilot') {
                throw new ConnectError("scope must be either 'all' or 'autopilot'", Code.InvalidArgument);
            }
            const res = await update({ repoId, skipTaskDelay: scopeOf(scopeName) });
            return { ...withRepo(repoId), scope: scopeName, stats: stats(res.queue) };
        },

        async insertPauseMarker(request: { afterIndex?: number; repoId?: string; durationHours?: number; scope?: 'all' | 'autopilot' | string } = {}) {
            const afterIndex = request.afterIndex ?? -1;
            if (typeof afterIndex !== 'number' || !Number.isInteger(afterIndex)) {
                throw new ConnectError('afterIndex must be an integer', Code.InvalidArgument);
            }
            if (request.scope !== undefined && request.scope !== 'all' && request.scope !== 'autopilot') {
                throw new ConnectError("scope must be either 'all' or 'autopilot'", Code.InvalidArgument);
            }
            if (request.durationHours !== undefined) {durationHoursOf(request.durationHours);}
            const res = await update({
                repoId: request.repoId ?? '',
                addPauseMarker: { afterIndex, durationHours: request.durationHours ?? 0, scope: scopeOf(request.scope) },
            });
            return {
                markerId: res.pauseMarkerId,
                afterIndex,
                ...(request.durationHours !== undefined ? { durationHours: request.durationHours } : {}),
                ...(request.scope !== undefined ? { scope: request.scope } : {}),
            };
        },

        async removePauseMarker(markerId: string) {
            await update({ removePauseMarkerId: markerId });
            return { removed: true, markerId };
        },

        async clear(scope?: QueueScopeArg) {
            const res = await update({ repoId: repoOf(scope), clearQueued: true });
            return { cleared: res.cleared, stats: stats(res.queue) };
        },

        async clearHistory(scope?: QueueScopeArg) {
            const res = await update({ repoId: repoOf(scope), clearHistory: true });
            return { cleared: res.cleared };
        },

        async forceFailRunning(error?: string) {
            const res = await update({ failRunning: true, failReason: error ?? '' });
            return { forceFailed: res.failed, stats: stats(res.queue) };
        },

        async deleteHistoryEntry(taskId: string) {
            await rpc.deleteChat({ id: chatIdOfQueueTask(taskId) });
            return { deleted: true, taskId };
        },

        async forceFail(taskId: string, error?: string) {
            await rpc.stopChat({ id: chatIdOfQueueTask(taskId), forceFail: true, reason: error ?? '' });
            return { forceFailed: true, stats: (await this.stats()).stats };
        },

        /** One task as GET /api/queue/:id answered (`{ task }`); finished chats come from their stored record. */
        async getTask(taskId: string) {
            const chat = (await taskRead(rpc.getChat({ id: chatIdOfQueueTask(taskId), includeQueueTask: true }))).chat;
            if (!chat?.queue) {throw new ConnectError('Task not found', Code.NotFound);}
            return { task: queueTaskRow(chat.queue) };
        },

        /** A queued task's image attachments as data URLs. */
        async images(taskId: string) {
            const chat = (await taskRead(rpc.getChat({ id: chatIdOfQueueTask(taskId), includeQueueImages: true }))).chat;
            if (!chat?.queue) {throw new ConnectError('Task not found', Code.NotFound);}
            return { images: [...chat.queue.images] };
        },

        /** The prompt a queued task runs with (plan and prompt files read). */
        async resolvedPrompt(taskId: string) {
            const chat = (await taskRead(rpc.getChat({ id: chatIdOfQueueTask(taskId), includeResolvedPrompt: true }))).chat;
            if (!chat?.queue?.resolvedPrompt) {throw new ConnectError('Task not found', Code.NotFound);}
            return chat.queue.resolvedPrompt as Row;
        },

        /** Enqueues a task in the old POST /api/queue body shape (`{ task }` = the created task row). */
        async enqueue(request: object) {
            const chat = (await rpc.createChat({ task: jsonClean(request) })).chat;
            return { task: chat?.queue ? queueTaskRow(chat.queue) : { id: taskIdOfChat(chat?.id ?? '') } };
        },

        /** Re-runs a failed or cancelled chat as a new one; `provider` restarts it on another provider. */
        async retry(taskId: string, options: { provider?: string } = {}) {
            const chat = (await rpc.createChat({ retryChatId: chatIdOfQueueTask(taskId), ...(options.provider ? { model: { provider: options.provider } } : {}) })).chat;
            return { task: chat?.queue ? queueTaskRow(chat.queue) : { id: taskIdOfChat(chat?.id ?? '') } };
        },

        /** Starts an Ask chat summarizing up to 20 chats (`{ taskId }` of the new chat). */
        async summarize(request: { processIds: readonly string[]; workspaceId: string; userPrompt?: string; lensChat?: unknown }) {
            const ids: unknown = request.processIds;
            if (!Array.isArray(ids)) {throw new ConnectError('Missing or invalid field: processIds (must be an array)', Code.InvalidArgument);}
            if (ids.length < 1) {throw new ConnectError('processIds must contain at least 1 item', Code.InvalidArgument);}
            if (!ids.every(id => typeof id === 'string')) {throw new ConnectError('Each processId must be a non-empty string', Code.InvalidArgument);}
            if (typeof request.workspaceId !== 'string') {throw new ConnectError('Missing required field: workspaceId', Code.InvalidArgument);}
            const chat = (await rpc.createChat({
                projectId: request.workspaceId, text: request.userPrompt ?? '', summarizeChatIds: [...request.processIds], lensChat: Boolean(request.lensChat),
            })).chat;
            return { taskId: taskIdOfChat(chat?.id ?? '') };
        },

        /** Cancels a queued or running chat. */
        /** The providers a queued chat can switch to ("auto" first when auto routing is on). */
        async providerChoices(taskId: string) {
            const chat = (await taskRead(rpc.getChat({ id: chatIdOfQueueTask(taskId), includeQueueProviders: true }))).chat;
            return { providers: [...(chat?.queue?.providerChoices ?? [])] };
        },

        /** Switch a queued chat to `provider` ("auto" or a provider id); answers the updated task row. */
        async setProvider(taskId: string, provider: string) {
            await rpc.updateChat({ chat: { id: chatIdOfQueueTask(taskId), queue: { provider } }, updateMask: { paths: ['queue.provider'] } });
            return this.getTask(taskId);
        },

        async cancel(taskId: string, options: { reason?: string } = {}) {
            await rpc.stopChat({ id: chatIdOfQueueTask(taskId), reason: options.reason ?? '' });
            return { cancelled: true };
        },

        async moveToTop(taskId: string) {
            await chatQueue(taskId, ['queue.position', 'queue.priority'], { position: 0, priority: 'high' });
            return { moved: true, position: 1 };
        },

        async moveUp(taskId: string) {
            const pos = await position(taskId);
            if (pos === 0) {throw new ConnectError('Task not found or already at top', Code.NotFound);}
            return moved(await chatQueue(taskId, ['queue.position'], { position: pos - 1 }));
        },

        async moveDown(taskId: string) {
            const pos = await position(taskId);
            const task = await chatQueue(taskId, ['queue.position'], { position: pos + 1 });
            if ((task?.position ?? pos) === pos) {throw new ConnectError('Task not found or already at bottom', Code.NotFound);}
            return moved(task);
        },

        async moveToPosition(taskId: string, index: number) {
            return moved(await chatQueue(taskId, ['queue.position'], { position: index }));
        },

        async freeze(taskId: string, options?: { durationHours?: number }) {
            const h = options?.durationHours === undefined ? undefined : durationHoursOf(options.durationHours);
            const task = await chatQueue(taskId, ['queue.frozen'], {
                frozen: true, frozenUntil: h === undefined ? undefined : timestampFromMs(Date.now() + h * 3_600_000),
            });
            return { frozen: true, task: task ? queueTaskRow(task) : undefined };
        },

        async unfreeze(taskId: string) {
            const task = await chatQueue(taskId, ['queue.frozen'], { frozen: false });
            return { unfrozen: true, task: task ? queueTaskRow(task) : undefined };
        },

        async admit(taskId: string) {
            const task = await chatQueue(taskId, ['queue.admitted'], { admitted: true });
            return { admitted: true, task: task ? queueTaskRow(task) : undefined };
        },

        async unadmit(taskId: string) {
            const task = await chatQueue(taskId, ['queue.admitted'], { admitted: false });
            return { unadmitted: true, task: task ? queueTaskRow(task) : undefined };
        },
    };
}

export type QueueFacade = ReturnType<typeof createQueueFacade>;

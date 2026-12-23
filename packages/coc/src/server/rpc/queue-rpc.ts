/**
 * ChatService's queue RPCs (GetQueue, UpdateQueue) and the queue.* paths of
 * UpdateChat, over `queue/queue-ops.ts`. Rows keep the task store's shapes
 * inside QueueTask.details; `queue-messages.ts` converts both ways.
 */

import { create } from '@bufbuild/protobuf';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError } from '@connectrpc/connect';
import {
    QueueSchema, QueueScope, scopeName,
    type Chat, type GetQueueRequest, type Queue, type QueueTask, type UpdateQueueRequest,
} from '@plusplusoneplusplus/coc-api';
import { queueItemFromRow, queueStatsFromRest, queueTaskFromRow, repoQueueFromRow } from './queue-messages';
import { isQueueProcessId, toTaskId } from '@plusplusoneplusplus/forge';
import { QueueOpError, type QueueOps } from '../queue/queue-ops';

const CODES: Record<QueueOpError['status'], Code> = { 400: Code.InvalidArgument, 404: Code.NotFound, 409: Code.FailedPrecondition, 500: Code.Internal };

export async function queueCall<T>(run: () => T | Promise<T>): Promise<T> {
    try {
        return await run();
    } catch (error) {
        if (error instanceof QueueOpError) {throw new ConnectError(error.message, CODES[error.status]);}
        throw error;
    }
}

type Row = Record<string, unknown>;
const CONTROL_PATHS = new Set(['paused', 'autopilot_paused', 'task_delay_minutes', 'autopilot_task_delay_minutes']);
const CHAT_QUEUE_PATHS = ['queue.position', 'queue.priority', 'queue.frozen', 'queue.admitted', 'queue.provider'];

/** The queue task id behind a chat id, or undefined for chats outside the queue. */
export function queueTaskIdOf(chatId: string): string | undefined {
    return isQueueProcessId(chatId) ? toTaskId(chatId) : undefined;
}

async function readQueue(ops: QueueOps, req: Pick<GetQueueRequest, 'repoId' | 'type' | 'includeHistory' | 'historyLimit' | 'historyStatuses' | 'includeRepos' | 'statsOnly'>): Promise<Queue> {
    const scope = req.repoId ? { repoId: req.repoId } : {};
    const queue = create(QueueSchema, { repoId: req.repoId });
    if (req.statsOnly) {
        queue.stats = queueStatsFromRest((await ops.stats(scope)).stats as unknown as Row);
    } else {
        const list = await ops.list({ ...scope, type: req.type || undefined });
        queue.stats = queueStatsFromRest(list.stats as unknown as Row);
        // position = place among the queued items, markers included (what UpdateChat's queue.position takes).
        queue.queued = list.queued.map((row, i) => queueItemFromRow(row, i));
        queue.running = list.running.map(row => queueTaskFromRow(row));
        if (req.includeHistory) {
            const { history } = await ops.history({
                ...scope, type: req.type || undefined, limit: req.historyLimit || undefined,
                status: req.historyStatuses.length ? [...req.historyStatuses] : undefined,
            });
            queue.history = history.map(row => queueTaskFromRow(row));
        }
    }
    if (req.includeRepos) {queue.repos = ops.repos().repos.map(r => repoQueueFromRow(r));}
    return queue;
}

export function getQueue(ops: QueueOps, req: GetQueueRequest): Promise<{ queue: Queue }> {
    return queueCall(async () => ({ queue: await readQueue(ops, req) }));
}

export function updateQueue(ops: QueueOps, req: UpdateQueueRequest): Promise<{ queue: Queue; pauseMarkerId: string; cleared: number; failed: number }> {
    return queueCall(async () => {
        const scope = req.repoId ? { repoId: req.repoId } : {};
        const paths = req.updateMask?.paths ?? [];
        const unknown = paths.filter(p => !CONTROL_PATHS.has(p));
        if (unknown.length > 0) {throw new ConnectError(`can't update ${unknown.join(', ')}`, Code.InvalidArgument);}
        const c = req.controls;
        const until = (t: typeof c extends undefined ? never : NonNullable<typeof c>['pausedUntil']) => (t ? timestampDate(t).getTime() : undefined);
        if (paths.includes('paused')) {
            if (c?.paused) {await ops.pause(scope, { until: until(c.pausedUntil) });}
            else {await ops.resume(scope);}
        }
        if (paths.includes('autopilot_paused')) {
            if (c?.autopilotPaused) {await ops.pauseAutopilot(scope, { until: until(c.autopilotPausedUntil) });}
            else {await ops.resumeAutopilot(scope);}
        }
        if (paths.includes('task_delay_minutes')) {await ops.setTaskDelay({ scope: 'all', delayMinutes: c?.taskDelayMinutes || null }, scope);}
        if (paths.includes('autopilot_task_delay_minutes')) {
            await ops.setTaskDelay({ scope: 'autopilot', delayMinutes: c?.autopilotTaskDelayMinutes || null }, scope);
        }
        if (req.skipTaskDelay !== QueueScope.UNSPECIFIED) {await ops.skipTaskDelay(scopeName(req.skipTaskDelay), scope);}
        if (req.releaseRepoGate) {await ops.releaseRepoGate(scope);}
        let pauseMarkerId = '';
        if (req.addPauseMarker) {
            const m = req.addPauseMarker;
            ({ markerId: pauseMarkerId } = await ops.insertPauseMarker({
                ...scope, afterIndex: m.afterIndex, durationHours: m.durationHours || undefined, scope: scopeName(m.scope),
            }));
        }
        if (req.removePauseMarkerId) {ops.removePauseMarker(req.removePauseMarkerId);}
        let cleared = 0;
        if (req.clearQueued) {cleared += (await ops.clear(scope)).cleared;}
        if (req.clearHistory) {
            const result = (await ops.clearHistory(scope)).cleared;
            cleared += typeof result === 'number' ? result : 0;
        }
        let failed = 0;
        if (req.failRunning) {failed = (await ops.forceFailRunning(req.failReason || undefined)).forceFailed;}
        // What was asked is done, so a repo without a queue is an empty one here, not an error.
        const statsOnly = !req.repoId || await ops.hasQueue(req.repoId);
        const queue = await readQueue(ops, { repoId: req.repoId, type: '', includeHistory: false, historyLimit: 0, historyStatuses: [], includeRepos: false, statsOnly });
        return { queue, pauseMarkerId, cleared, failed };
    });
}

/** The chat's place in its queue, while the queue tracks its task. */
export async function chatQueueOf(ops: QueueOps | undefined, chatId: string): Promise<QueueTask | undefined> {
    const taskId = queueTaskIdOf(chatId);
    if (!ops || !taskId) {return undefined;}
    const found = await ops.task(taskId);
    return found ? queueTaskFromRow(found.row, found.position) : undefined;
}

export function isChatQueuePath(path: string): boolean {
    return CHAT_QUEUE_PATHS.includes(path);
}

/** Applies UpdateChat's queue.* paths to a waiting chat. */
export function updateChatQueue(ops: QueueOps | undefined, chat: Chat, paths: string[]): Promise<void> {
    return queueCall(async () => {
        const taskId = queueTaskIdOf(chat.id);
        if (!ops || !taskId) {throw new ConnectError(`chat ${chat.id} is not in a queue`, Code.FailedPrecondition);}
        const q = chat.queue;
        if (paths.includes('queue.priority')) {
            if (q?.priority !== 'high' || q.position !== 0 || !paths.includes('queue.position')) {
                throw new ConnectError('queue.priority only takes "high" with queue.position 0 (move to top)', Code.InvalidArgument);
            }
            ops.moveToTop(taskId);
        } else if (paths.includes('queue.position')) {
            ops.moveToPosition(taskId, q?.position ?? -1);
        }
        if (paths.includes('queue.frozen')) {
            if (q?.frozen) {
                const hours = q.frozenUntil ? (timestampDate(q.frozenUntil).getTime() - Date.now()) / 3_600_000 : undefined;
                ops.freeze(taskId, { durationHours: hours });
            } else {
                ops.unfreeze(taskId);
            }
        }
        if (paths.includes('queue.admitted')) {
            if (q?.admitted) {ops.admit(taskId);} else {ops.unadmit(taskId);}
        }
        if (paths.includes('queue.provider')) {
            if (!q?.provider) {throw new ConnectError('queue.provider is required', Code.InvalidArgument);}
            await ops.setProvider(taskId, q.provider);
        }
    });
}

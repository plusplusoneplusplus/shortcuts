/**
 * Runs a queue request written against the old `/api/queue/*` read and
 * control routes (list, stats, history, repos, pause/resume, task delays,
 * pause markers, the PR gate, clear, history delete, force-fail, move,
 * freeze, admit, enqueue, one task's detail / images / resolved prompt, retry,
 * summarize and cancel) and answers in that wire's shape: the HTTP status the route
 * used to send and its JSON body.
 *
 * Those routes are gone. Against a running server the request goes through
 * ChatService (GetQueue / UpdateQueue / UpdateChat / StopChat / DeleteChat)
 * via coc-api's queue facade; with a `QueueOps` (suites that mount only the
 * queue routes) it calls the ops directly. Either way the old suites keep
 * running their scenarios end to end.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { ChatService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { createQueueFacade } from './queue-facade';
import { QueueOpError, type QueueOps } from '../../src/server/queue/queue-ops';

export interface QueueWireResponse {
    status: number;
    body: string;
}

const STATUS: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400,
    [Code.NotFound]: 404,
    [Code.FailedPrecondition]: 409,
    [Code.Unimplemented]: 501,
};

const TASK_OPS = /^\/api\/queue\/([^/]+)\/(force-fail|move-to-top|move-up|move-down|move-to\/(\d+)|freeze|unfreeze|admit|unadmit)$/;
const TASK_ID = /^([^/]+)$/;
const TASK_READS = /^([^/]+)(?:\/(images|resolved-prompt))?$/;
const TASK_RETRY = /^([^/]+)\/retry$/;
const RESERVED = new Set(['stats', 'history', 'repos', 'models', 'summarize', 'bulk']);
const CONTROL_POSTS = new Set(['pause', 'resume', 'pause-autopilot', 'resume-autopilot', 'repo-gate/release', 'task-delay', 'task-delay/skip', 'pause-marker', 'force-fail-running']);

/** Whether a request names one of the old queue read/control routes. */
export function isQueueWireRequest(url: string, method = 'GET'): boolean {
    const { pathname } = new URL(url, 'http://x');
    const m = method.toUpperCase();
    if (!pathname.startsWith('/api/queue')) {return false;}
    const rest = pathname.slice('/api/queue'.length).replace(/^\//, '');
    if (m === 'GET') {return rest === '' || rest === 'stats' || rest === 'history' || rest === 'repos' || TASK_READS.test(rest);}
    if (m === 'DELETE') {return rest === '' || rest === 'history' || rest.startsWith('history/') || rest.startsWith('pause-marker/') || TASK_ID.test(rest);}
    if (m === 'POST') {return rest === '' || CONTROL_POSTS.has(rest) || rest === 'summarize' || TASK_OPS.test(pathname) || TASK_RETRY.test(rest);}
    return false;
}

type Api = Pick<QueueOps, 'list' | 'stats' | 'history' | 'repos' | 'pause' | 'resume' | 'releaseRepoGate' | 'pauseAutopilot' | 'resumeAutopilot'
    | 'setTaskDelay' | 'skipTaskDelay' | 'insertPauseMarker' | 'removePauseMarker' | 'forceFailRunning' | 'clear' | 'clearHistory'
    | 'deleteHistoryEntry' | 'forceFail' | 'moveToTop' | 'moveUp' | 'moveDown' | 'moveToPosition' | 'freeze' | 'unfreeze' | 'admit' | 'unadmit'
    | 'images' | 'resolvedPrompt' | 'summarize'> & {
    enqueue(body: object): Promise<unknown>;
    getTask(taskId: string): Promise<unknown>;
    cancel(taskId: string, options?: { reason?: string }): unknown;
    retry(taskId: string, options?: { provider?: string }): Promise<unknown>;
};

/** The ops under the facade's names (the facade reads a task with getTask; the ops call it detail). */
function opsApi(ops: QueueOps): Api {
    return Object.assign(Object.create(ops) as QueueOps, {
        enqueue: (body: object) => ops.create(body),
        getTask: (id: string) => ops.detail(id),
        cancel: (id: string) => ops.cancel(id),
        retry: (id: string, options: { provider?: string } = {}) => ops.retry(id, options.provider ? { provider: options.provider } : {}),
    }) as unknown as Api;
}

const json = (status: number, body?: unknown): QueueWireResponse => ({ status, body: body === undefined ? '' : JSON.stringify(body) });

/**
 * Answers an old queue wire request. `target` is the server's base URL (goes
 * over the RPC) or the server's QueueOps.
 */
export async function queueRequest(
    target: string | QueueOps,
    url: string,
    options: { method?: string; body?: string } = {},
): Promise<QueueWireResponse> {
    const parsed = new URL(url, 'http://x');
    const api: Api = typeof target === 'string'
        ? createQueueFacade(createCocClient(ChatService, createCocTransport({ baseUrl: new URL(target).origin }))) as unknown as Api
        : opsApi(target);
    const method = (options.method ?? 'GET').toUpperCase();
    const q = Object.fromEntries(parsed.searchParams);
    const repoId = q.workspace || q.repoId || undefined;
    const scope = repoId ? { repoId } : {};
    let body: Record<string, unknown> = {};
    if (options.body) {
        try { body = JSON.parse(options.body) as Record<string, unknown>; } catch { return json(400, { error: 'Invalid JSON' }); }
    }
    const rest = parsed.pathname.slice('/api/queue'.length).replace(/^\//, '');
    const pauseOptions = () => {
        const o: { durationHours?: number; until?: number | string } = {};
        if (body.durationHours !== undefined) {o.durationHours = body.durationHours as number;}
        if (body.until !== undefined) {o.until = body.until as number | string;}
        return o;
    };

    try {
        if (method === 'GET') {
            if (rest === '') {return json(200, await api.list({ ...scope, type: q.type || undefined }));}
            if (rest === 'stats') {return json(200, await api.stats(scope));}
            if (rest === 'repos') {return json(200, await api.repos());}
            const read = TASK_READS.exec(rest);
            if (read && !RESERVED.has(read[1])) {
                const id = decodeURIComponent(read[1]);
                if (read[2] === 'images') {return json(200, await api.images(id));}
                if (read[2] === 'resolved-prompt') {return json(200, await api.resolvedPrompt(id));}
                return json(200, await api.getTask(id));
            }
            if (rest === 'history') {
                return json(200, await api.history({
                    ...scope, type: q.type || undefined, limit: q.limit ? Number(q.limit) : undefined,
                    status: q.status ? q.status.split(',').filter(Boolean) : undefined,
                }));
            }
        }
        if (method === 'DELETE') {
            if (rest === '') {return json(200, await api.clear(scope));}
            if (rest === 'history') {return json(200, await api.clearHistory(scope));}
            if (rest.startsWith('history/')) {return json(200, await api.deleteHistoryEntry(decodeURIComponent(rest.slice('history/'.length))));}
            if (rest.startsWith('pause-marker/')) {return json(200, await api.removePauseMarker(decodeURIComponent(rest.slice('pause-marker/'.length))));}
            if (TASK_ID.test(rest)) {
                return json(200, await api.cancel(decodeURIComponent(rest), typeof body.reason === 'string' ? { reason: body.reason } : {}));
            }
        }
        if (method === 'POST') {
            switch (rest) {
                case '': return json(201, await api.enqueue(body));
                case 'pause': return json(200, await api.pause(scope, pauseOptions()));
                case 'resume': return json(200, await api.resume(scope));
                case 'pause-autopilot': return json(200, await api.pauseAutopilot(scope, pauseOptions()));
                case 'resume-autopilot': return json(200, await api.resumeAutopilot(scope));
                case 'repo-gate/release': return json(200, await api.releaseRepoGate(scope));
                case 'task-delay': return json(200, await api.setTaskDelay({ scope: body.scope as never, delayMinutes: body.delayMinutes as never }, scope));
                case 'task-delay/skip': return json(200, await api.skipTaskDelay(body.scope as never, scope));
                case 'pause-marker': return json(201, await api.insertPauseMarker(body as never));
                case 'summarize': return json(201, await api.summarize(body as never));
                case 'force-fail-running': return json(200, await api.forceFailRunning(typeof body.error === 'string' ? body.error : undefined));
            }
            const retry = TASK_RETRY.exec(rest);
            if (retry) {
                return json(201, await api.retry(decodeURIComponent(retry[1]), typeof body.provider === 'string' ? { provider: body.provider } : {}));
            }
            const m = TASK_OPS.exec(parsed.pathname);
            if (m) {
                const id = decodeURIComponent(m[1]);
                const op = m[2];
                if (op === 'force-fail') {return json(200, await api.forceFail(id, typeof body.error === 'string' ? body.error : undefined));}
                if (op === 'move-to-top') {return json(200, await api.moveToTop(id));}
                if (op === 'move-up') {return json(200, await api.moveUp(id));}
                if (op === 'move-down') {return json(200, await api.moveDown(id));}
                if (op.startsWith('move-to/')) {return json(200, await api.moveToPosition(id, Number(m[3])));}
                if (op === 'freeze') {return json(200, await api.freeze(id, body.durationHours === undefined ? undefined : { durationHours: body.durationHours as number }));}
                if (op === 'unfreeze') {return json(200, await api.unfreeze(id));}
                if (op === 'admit') {return json(200, await api.admit(id));}
                if (op === 'unadmit') {return json(200, await api.unadmit(id));}
            }
        }
        return json(404, { error: 'Not found' });
    } catch (err) {
        if (err instanceof QueueOpError) {return json(err.status, { error: err.message });}
        if (err instanceof ConnectError) {return json(STATUS[err.code] ?? 500, { error: err.rawMessage });}
        throw err;
    }
}

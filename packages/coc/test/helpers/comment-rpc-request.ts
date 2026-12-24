/**
 * Runs a comment request written against the old `/api/workspaces/:ws/comments`
 * wire (see comment-urls.ts) through CommentService on the same server, and
 * answers in that wire's shape: the HTTP status the route used to send, and
 * its JSON body (`{ comments }`, `{ comment }`, `{ reply }`, `{ error }`...).
 *
 * The REST comment routes are gone; this keeps the comment suites' scenarios
 * (and their status and shape checks) running end to end over the RPC.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import {
    CommentService, CommentView, commentTarget, commentToRecord, createCocClient, createCocTransport, encodeCommentId, replyToRecord,
} from '@plusplusoneplusplus/coc-api';
import { createCommentOps, type CommentKindHandler } from '../../src/server/comments/comment-ops';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerCommentService } from '../../src/server/rpc/comment-service';
import type { Route } from '../../src/server/types';

export interface CommentWireResponse {
    status: number;
    body: string;
    headers: Record<string, string>;
}

const COMMENTS = /^\/api\/workspaces\/([^/]+)\/comments(?:\/([^/?]+))?(?:\/(replies|ask-ai))?(?:\/([^/?]+))?$/;
const IMMUTABLE = ['id', 'createdAt', 'updatedAt', 'replies'];

/** Whether a URL names the old comment wire. */
export function isCommentUrl(url: string): boolean {
    return COMMENTS.test(new URL(url).pathname);
}

const STATUS: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400,
    [Code.PermissionDenied]: 403,
    [Code.NotFound]: 404,
    [Code.FailedPrecondition]: 409,
    [Code.Unavailable]: 503,
    [Code.Unknown]: 502,
};

const json = (status: number, body?: unknown): CommentWireResponse => ({
    status,
    body: body === undefined ? '' : JSON.stringify(body),
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
});

export async function commentRequest(url: string, options: { method?: string; body?: string } = {}): Promise<CommentWireResponse> {
    const parsed = new URL(url);
    const m = COMMENTS.exec(parsed.pathname);
    if (!m) {throw new Error(`not a comment URL: ${url}`);}
    const [, ws, second, sub, replyId] = m;
    const method = (options.method ?? 'GET').toUpperCase();
    const q = Object.fromEntries(parsed.searchParams);
    const { kind = '', key, ...params } = q;
    let body: Record<string, unknown> = {};
    if (options.body) {
        try { body = JSON.parse(options.body) as Record<string, unknown>; } catch { return json(400, { error: 'Invalid JSON body' }); }
    }
    const rpc = createCocClient(CommentService, createCocTransport({ baseUrl: parsed.origin }));
    const target = commentTarget(decodeURIComponent(ws), kind, key ?? '', params);
    const idOf = (commentId: string, reply?: string) => encodeCommentId({
        workspaceId: decodeURIComponent(ws), kind, key: key ?? '', params: kind === 'diff' ? {} : params, commentId, ...(reply ? { replyId: reply } : {}),
    });

    try {
        if (second === 'counts' || second === 'totals') {
            if (method !== 'GET') {return json(404, { error: 'Not found' });}
            const res = await rpc.listComments({ target, view: second === 'totals' ? CommentView.TOTALS : CommentView.COUNTS });
            return json(200, { [second]: Object.fromEntries(Object.entries(res.counts).map(([k, n]) => [k, Number(n)])) });
        }
        if (second === 'resolve') {
            if (method !== 'POST') {return json(404, { error: 'Not found' });}
            return json(202, (await rpc.resolveComments({ target, data: body as never })).result ?? {});
        }
        if (!second) {
            if (method === 'GET') {return json(200, { comments: (await rpc.listComments({ target })).comments.map(commentToRecord) });}
            if (method === 'POST') {return json(201, { comment: commentToRecord((await rpc.createComment({ target, data: body as never })).comment!) });}
            return json(404, { error: 'Not found' });
        }
        const commentId = decodeURIComponent(second);
        if (sub === 'ask-ai' && method === 'POST') {
            const res = await rpc.createComment({ parentId: idOf(commentId), askAi: true, data: body as never });
            return json(200, { aiResponse: res.answer, reply: res.comment ? replyToRecord(res.comment) : undefined });
        }
        if (sub === 'replies' && !replyId && method === 'POST') {
            return json(201, { reply: replyToRecord((await rpc.createComment({ parentId: idOf(commentId), data: body as never })).comment!) });
        }
        if (sub === 'replies' && replyId) {
            const id = idOf(commentId, decodeURIComponent(replyId));
            if (method === 'PATCH') {
                return json(200, { reply: replyToRecord((await rpc.updateComment({ comment: { id, text: body.text as string }, updateMask: { paths: ['text'] } })).comment!) });
            }
            if (method === 'DELETE') { await rpc.deleteComment({ id }); return json(204); }
            return json(404, { error: 'Not found' });
        }
        if (sub) {return json(404, { error: 'Not found' });}
        if (method === 'GET') {return json(200, { comment: commentToRecord((await rpc.getComment({ id: idOf(commentId) })).comment!) });}
        if (method === 'PATCH') {
            const data = Object.fromEntries(Object.entries(body).filter(([f]) => !IMMUTABLE.includes(f)));
            const res = await rpc.updateComment({ comment: { id: idOf(commentId), data: data as never }, updateMask: { paths: ['data'] } });
            return json(200, { comment: commentToRecord(res.comment!) });
        }
        if (method === 'DELETE') { await rpc.deleteComment({ id: idOf(commentId) }); return json(204); }
        return json(404, { error: 'Not found' });
    } catch (err) {
        // A cause means the call itself failed: the server answered nothing.
        if (err instanceof ConnectError && !err.cause) {return json(STATUS[err.code] ?? 500, { error: err.rawMessage });}
        throw err;
    }
}

/**
 * Serve CommentService for the given kinds from a test's own route table (a
 * catch-all `/rpc/` route), where tests used to register the comment routes.
 */
export function registerCommentRpc(routes: Route[], kinds: Array<CommentKindHandler<any>>): void {
    const handleRpc = createRpcHandler(router => registerCommentService(router, createCommentOps(kinds)));
    routes.push({
        method: 'POST',
        pattern: /^\/rpc\//,
        handler: async (req, res) => {
            if (!handleRpc(req, res)) { res.writeHead(404); res.end(); }
        },
    });
}

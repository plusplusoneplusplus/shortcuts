/**
 * One REST route family for every comment kind.
 *
 *   GET    /api/workspaces/:ws/comments?kind=&key=          comments on one target (no key: whole workspace, where the kind supports it)
 *   POST   /api/workspaces/:ws/comments?kind=&key=          create (diff comments: no key, the target comes from the body)
 *   GET    /api/workspaces/:ws/comments/counts?kind=        comment counts per target
 *   GET    /api/workspaces/:ws/comments/totals?kind=        kind-specific totals (diff: per commit)
 *   POST   /api/workspaces/:ws/comments/resolve?kind=&key=  start a Resolve with AI chat
 *   GET    /api/workspaces/:ws/comments/:id?kind=&key=      one comment
 *   PATCH  /api/workspaces/:ws/comments/:id?kind=&key=      update
 *   DELETE /api/workspaces/:ws/comments/:id?kind=&key=      delete
 *   POST   /api/workspaces/:ws/comments/:id/replies?kind=&key=
 *   PATCH  /api/workspaces/:ws/comments/:id/replies/:replyId?kind=&key=   edit reply text
 *   DELETE /api/workspaces/:ws/comments/:id/replies/:replyId?kind=&key=
 *   POST   /api/workspaces/:ws/comments/:id/ask-ai?kind=&key=
 *
 * A target is `(kind, key)`: `key` is the target's natural id (a task file
 * path, a diff storage key, a note path, ...); extra query parameters (a notes
 * `root`) reach the kind through {@link CommentTarget}. Each kind plugs in a
 * {@link CommentKindHandler} that reads and writes a target's comment list,
 * creates a comment from a request body, prompts Ask AI and starts Resolve
 * with AI. Everything else (validation, CRUD, replies, the Ask AI round trip,
 * change events) lives here once, as operations on that list.
 */

import type * as http from 'http';
import * as crypto from 'crypto';
import { sendJSON, sendError } from '../core/api-handler';
import { parseBodyOrReject } from '../shared/handler-utils';
import { invokeOneShotAI } from '../core/one-shot-ai';
import type { Route } from '../types';
import { isValidWorkspaceId, type BaseComment, type BaseReply } from '../tasks/comments/base-comments-manager';

/** What changed, for a kind's change notification. */
export type CommentChange<C> =
    | { action: 'added' | 'updated'; comment: C }
    | { action: 'deleted'; commentId: string };

/** Result of a kind handler call that can fail with a client error. */
export type CommentResult<T> = T | { error: string; status?: number };

/** One comment target: workspace, key, and the request query (for kind-specific parameters). */
export interface CommentTarget {
    wsId: string;
    key: string;
    query: URLSearchParams;
}

/** Thrown by a kind's `read`/`write` to answer with a client error (e.g. 403 for a note outside the workspace). */
export class CommentRequestError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
    }
}

export interface CommentKindHandler<C extends BaseComment> {
    /** The `kind` query value, e.g. `file`, `diff` or `note`. */
    kind: string;
    /** Whether `key` is a well-formed target key for this kind. */
    isValidKey(key: string): boolean;
    /** Every comment on a target, as stored. */
    read(target: CommentTarget): Promise<C[]>;
    /** Replace every comment on a target. */
    write(target: CommentTarget, comments: C[]): Promise<void>;
    /**
     * Read, change and write a target's comments as one step, for stores that
     * can lock (`change` returns null for "no change"). Without it the routes
     * use `read` then `write`.
     */
    update?(target: CommentTarget, change: (comments: C[]) => C[] | null): Promise<void>;
    /** Comments for GET on one target. Defaults to `read`. */
    list?(target: CommentTarget): Promise<C[]>;
    /** Every comment in the workspace, filtered by the query. Omit when unsupported. */
    listAll?(wsId: string, query: URLSearchParams): Promise<C[]>;
    /** Create a comment from a request body; returns the new comment and its target key. `key` is the query key, if any. */
    create(wsId: string, key: string | undefined, query: URLSearchParams, body: any): Promise<CommentResult<{ comment: C; key: string }>>;
    /** Prompt for an Ask AI request (Clarify, Go Deeper, custom question). */
    askAIPrompt(comment: C, body: any): string;
    /** Start Resolve with AI. `key` is set when the request names one target. */
    resolve(wsId: string, key: string | undefined, query: URLSearchParams, body: any): Promise<CommentResult<Record<string, unknown>>>;
    /** Comment counts for the counts endpoint. Omit when unsupported. */
    counts?(wsId: string, query: URLSearchParams): Promise<Record<string, number>>;
    /** Kind-specific totals for the totals endpoint. Omit when unsupported. */
    totals?(wsId: string, query: URLSearchParams): Promise<Record<string, number>>;
    /** Called after every successful change, e.g. to broadcast it. */
    onChange?(target: CommentTarget, change: CommentChange<C>): void;
}

const ID = '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})';
const WS = '([a-zA-Z0-9_-]+)';
const base = `^\\/api\\/workspaces\\/${WS}\\/comments`;
const collectionPattern = new RegExp(`${base}$`);
const countsPattern = new RegExp(`${base}\\/counts$`);
const totalsPattern = new RegExp(`${base}\\/totals$`);
const resolvePattern = new RegExp(`${base}\\/resolve$`);
const itemPattern = new RegExp(`${base}\\/${ID}$`);
const repliesPattern = new RegExp(`${base}\\/${ID}\\/replies$`);
const replyPattern = new RegExp(`${base}\\/${ID}\\/replies\\/${ID}$`);
const askAiPattern = new RegExp(`${base}\\/${ID}\\/ask-ai$`);

const DEFAULT_QUESTION = 'Please explain this section and suggest improvements.';
/** Fields a PATCH may not change. */
const IMMUTABLE_FIELDS = ['id', 'createdAt', 'replies'];

function isError<T>(result: CommentResult<T>): result is { error: string; status?: number } {
    return !!result && typeof result === 'object' && 'error' in result && typeof (result as any).error === 'string';
}

/** Send a handler failure: a {@link CommentRequestError}'s own status, else 500 with `fallback`. */
function sendFailure(res: http.ServerResponse, err: unknown, fallback: string): void {
    if (err instanceof CommentRequestError) sendError(res, err.status, err.message);
    else sendError(res, 500, fallback);
}

/** Register the shared comment routes for the given kinds. */
export function registerCommentRoutes(routes: Route[], kinds: Array<CommentKindHandler<any>>): void {
    const byKind = new Map(kinds.map(k => [k.kind, k]));

    /** Parse workspace, kind and (optionally required) key; sends the error and returns null when invalid. */
    function parse(req: http.IncomingMessage, res: http.ServerResponse, wsId: string, keyRequired: boolean):
        { handler: CommentKindHandler<any>; key: string | undefined; query: URLSearchParams } | null {
        if (!isValidWorkspaceId(wsId)) {
            sendError(res, 400, 'Invalid workspace ID');
            return null;
        }
        const query = new URL(req.url ?? '', 'http://x').searchParams;
        const handler = byKind.get(query.get('kind') ?? '');
        if (!handler) {
            sendError(res, 400, `Invalid or missing kind (expected ${[...byKind.keys()].join(', ')})`);
            return null;
        }
        const key = query.get('key') ?? undefined;
        if (key === undefined ? keyRequired : !handler.isValidKey(key)) {
            sendError(res, 400, key === undefined ? 'Missing required query parameter: key' : 'Invalid key');
            return null;
        }
        return { handler, key, query };
    }

    /**
     * Read-modify-write one comment of a target. `change` returns the reply
     * body (or a 404 message as a string) after mutating `comments` in place.
     */
    /** Change a target's comments through the kind's `update`, or `read` then `write`. */
    async function apply(handler: CommentKindHandler<any>, target: CommentTarget, change: (comments: BaseComment[]) => BaseComment[] | null): Promise<void> {
        if (handler.update) return handler.update(target, change);
        const next = change(await handler.read(target));
        if (next) await handler.write(target, next);
    }

    /** Change one comment; returns the change's result and the updated comment, or an error message. */
    async function mutate<T>(
        handler: CommentKindHandler<any>,
        target: CommentTarget,
        commentId: string,
        change: (comments: BaseComment[], index: number) => T | string,
    ): Promise<{ result: T; comment?: BaseComment } | string> {
        let out: { result: T; comment?: BaseComment } | string = 'Comment not found';
        await apply(handler, target, current => {
            const comments = [...current];
            const index = comments.findIndex(c => c.id === commentId);
            if (index === -1) return null;
            const result = change(comments, index);
            if (typeof result === 'string') {
                out = result;
                return null;
            }
            out = { result, comment: comments[index] };
            return comments;
        });
        return out;
    }

    function route(method: string, pattern: RegExp, keyRequired: boolean,
        run: (h: CommentKindHandler<any>, t: CommentTarget, req: http.IncomingMessage, res: http.ServerResponse, match: RegExpMatchArray, key: string | undefined) => Promise<void>,
        fallback: string): void {
        routes.push({
            method,
            pattern,
            handler: async (req, res, match) => {
                const wsId = match![1];
                const p = parse(req, res, wsId, keyRequired);
                if (!p) return;
                try {
                    await run(p.handler, { wsId, key: p.key ?? '', query: p.query }, req, res, match!, p.key);
                } catch (err) {
                    sendFailure(res, err, fallback);
                }
            },
        });
    }

    route('GET', countsPattern, false, async (h, t, _req, res) => {
        if (!h.counts) return sendError(res, 400, `Counts are not available for ${h.kind} comments`);
        sendJSON(res, 200, { counts: await h.counts(t.wsId, t.query) });
    }, 'Failed to retrieve comment counts');

    route('GET', totalsPattern, false, async (h, t, _req, res) => {
        if (!h.totals) return sendError(res, 400, `Totals are not available for ${h.kind} comments`);
        sendJSON(res, 200, { totals: await h.totals(t.wsId, t.query) });
    }, 'Failed to retrieve comment totals');

    route('POST', resolvePattern, false, async (h, t, req, res, _m, key) => {
        const body = await parseBodyOrReject(req, res);
        if (body === null) return;
        const result = await h.resolve(t.wsId, key, t.query, body);
        if (isError(result)) return sendError(res, result.status ?? 400, result.error);
        sendJSON(res, 202, result);
    }, 'Failed to start Resolve with AI');

    route('GET', collectionPattern, false, async (h, t, _req, res, _m, key) => {
        if (key !== undefined) return sendJSON(res, 200, { comments: await (h.list ?? h.read).call(h, t) });
        if (!h.listAll) return sendError(res, 400, 'Missing required query parameter: key');
        sendJSON(res, 200, { comments: await h.listAll(t.wsId, t.query) });
    }, 'Failed to retrieve comments');

    route('POST', collectionPattern, false, async (h, t, req, res, _m, key) => {
        const body = await parseBodyOrReject(req, res);
        if (body === null) return;
        const result = await h.create(t.wsId, key, t.query, body);
        if (isError(result)) return sendError(res, result.status ?? 400, result.error);
        h.onChange?.({ ...t, key: result.key }, { action: 'added', comment: result.comment });
        sendJSON(res, 201, { comment: result.comment });
    }, 'Failed to create comment');

    route('GET', itemPattern, true, async (h, t, _req, res, match) => {
        const comment = (await h.read(t)).find((c: BaseComment) => c.id === match[2]);
        if (!comment) return sendError(res, 404, 'Comment not found');
        sendJSON(res, 200, { comment });
    }, 'Failed to retrieve comment');

    route('PATCH', itemPattern, true, async (h, t, req, res, match) => {
        const body = await parseBodyOrReject(req, res);
        if (body === null) return;
        const updates = Object.fromEntries(Object.entries(body ?? {}).filter(([k]) => !IMMUTABLE_FIELDS.includes(k)));
        const out = await mutate(h, t, match[2], (comments, i) => {
            comments[i] = { ...comments[i], ...updates, updatedAt: new Date().toISOString() };
            return true;
        });
        if (typeof out === 'string') return sendError(res, 404, out);
        h.onChange?.(t, { action: 'updated', comment: out.comment });
        sendJSON(res, 200, { comment: out.comment });
    }, 'Failed to update comment');

    route('DELETE', itemPattern, true, async (h, t, _req, res, match) => {
        let found = false;
        await apply(h, t, comments => {
            const remaining = comments.filter(c => c.id !== match[2]);
            found = remaining.length < comments.length;
            return found ? remaining : null;
        });
        if (!found) return sendError(res, 404, 'Comment not found');
        h.onChange?.(t, { action: 'deleted', commentId: match[2] });
        res.writeHead(204);
        res.end();
    }, 'Failed to delete comment');

    route('POST', repliesPattern, true, async (h, t, req, res, match) => {
        const body = await parseBodyOrReject(req, res);
        if (body === null) return;
        if (!body.text || typeof body.text !== 'string' || !body.text.trim()) return sendError(res, 400, 'Missing required field: text');
        const out = await mutate(h, t, match[2], (comments, i) => {
            const now = new Date().toISOString();
            const reply: BaseReply = { id: crypto.randomUUID(), author: body.author || 'Anonymous', text: body.text, createdAt: now, ...(body.isAI ? { isAI: true } : {}) };
            comments[i] = { ...comments[i], replies: [...(comments[i].replies ?? []), reply], updatedAt: now };
            return reply;
        });
        if (typeof out === 'string') return sendError(res, 404, out);
        h.onChange?.(t, { action: 'updated', comment: out.comment });
        sendJSON(res, 201, { reply: out.result });
    }, 'Failed to add reply');

    route('PATCH', replyPattern, true, async (h, t, req, res, match) => {
        const body = await parseBodyOrReject(req, res);
        if (body === null) return;
        if (!body.text || typeof body.text !== 'string' || !body.text.trim()) return sendError(res, 400, 'Missing required field: text');
        const out = await mutate(h, t, match[2], (comments, i) => {
            const replies = comments[i].replies ?? [];
            const r = replies.findIndex(x => x.id === match[3]);
            if (r === -1) return 'Reply not found';
            const now = new Date().toISOString();
            const reply = { ...replies[r], text: body.text, updatedAt: now };
            comments[i] = { ...comments[i], replies: replies.map((x, j) => j === r ? reply : x), updatedAt: now };
            return reply;
        });
        if (typeof out === 'string') return sendError(res, 404, out);
        h.onChange?.(t, { action: 'updated', comment: out.comment });
        sendJSON(res, 200, { reply: out.result });
    }, 'Failed to update reply');

    route('DELETE', replyPattern, true, async (h, t, _req, res, match) => {
        const out = await mutate(h, t, match[2], (comments, i) => {
            const replies = comments[i].replies ?? [];
            if (!replies.some(x => x.id === match[3])) return 'Reply not found';
            comments[i] = { ...comments[i], replies: replies.filter(x => x.id !== match[3]), updatedAt: new Date().toISOString() };
            return true;
        });
        if (typeof out === 'string') return sendError(res, 404, out);
        h.onChange?.(t, { action: 'updated', comment: out.comment });
        res.writeHead(204);
        res.end();
    }, 'Failed to delete reply');

    route('POST', askAiPattern, true, async (h, t, req, res, match) => {
        const body = await parseBodyOrReject(req, res);
        if (body === null) return;
        const comment = (await h.read(t)).find((c: BaseComment) => c.id === match[2]);
        if (!comment) return sendError(res, 404, 'Comment not found');

        const aiResult = await invokeOneShotAI(h.askAIPrompt(comment, { ...body, question: body.question || DEFAULT_QUESTION }));
        if (!aiResult.success) return sendError(res, aiResult.unavailable ? 503 : 502, aiResult.error);
        const aiResponse = aiResult.response;

        const out = await mutate(h, t, match[2], (comments, i) => {
            const now = new Date().toISOString();
            const reply: BaseReply = { id: crypto.randomUUID(), author: 'AI', text: aiResponse, createdAt: now, isAI: true };
            comments[i] = { ...comments[i], aiResponse, replies: [...(comments[i].replies ?? []), reply], updatedAt: now } as BaseComment;
            return reply;
        });
        if (typeof out === 'string') return sendError(res, 404, out);
        h.onChange?.(t, { action: 'updated', comment: out.comment });
        sendJSON(res, 200, { aiResponse, reply: out.result });
    }, 'Failed to process AI request');
}

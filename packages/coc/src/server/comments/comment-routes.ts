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
 *   POST   /api/workspaces/:ws/comments/:id/ask-ai?kind=&key=
 *
 * A target is `(kind, key)`: `key` is the target's natural id (a task file
 * path, a diff storage key, ...). Each kind plugs in a {@link CommentKindHandler}
 * that knows its store, how to create a comment from a request body, how to
 * prompt Ask AI and how to start Resolve with AI. Everything else (validation,
 * CRUD, replies, the Ask AI round trip, change events) lives here once.
 */

import type * as http from 'http';
import { sendJSON, sendError } from '../core/api-handler';
import { parseBodyOrReject } from '../shared/handler-utils';
import { invokeOneShotAI } from '../core/one-shot-ai';
import type { Route } from '../types';
import { isValidWorkspaceId, type BaseComment, type BaseCommentsManager } from '../tasks/comments/base-comments-manager';

/** What changed, for a kind's change notification. */
export type CommentChange<C> =
    | { action: 'added' | 'updated'; comment: C }
    | { action: 'deleted'; commentId: string };

/** Result of a kind handler call that can fail with a client error. */
export type CommentResult<T> = T | { error: string; status?: number };

export interface CommentKindHandler<C extends BaseComment> {
    /** The `kind` query value, e.g. `file` or `diff`. */
    kind: string;
    manager: BaseCommentsManager<C>;
    /** Whether `key` is a well-formed target key for this kind. */
    isValidKey(key: string): boolean;
    /** Comments on one target. Defaults to the store's comments for `key`. */
    list?(wsId: string, key: string): Promise<C[]>;
    /** Every comment in the workspace, filtered by the query. Omit when unsupported. */
    listAll?(wsId: string, query: URLSearchParams): Promise<C[]>;
    /** Create a comment from a request body; returns the new comment and its target key. `key` is the query key, if any. */
    create(wsId: string, key: string | undefined, body: any): Promise<CommentResult<{ comment: C; key: string }>>;
    /** Prompt for an Ask AI request (Clarify, Go Deeper, custom question). */
    askAIPrompt(comment: C, body: any): string;
    /** Start Resolve with AI. `key` is set when the request names one target. */
    resolve(wsId: string, key: string | undefined, body: any): Promise<CommentResult<Record<string, unknown>>>;
    /** Comment counts for the counts endpoint. */
    counts(wsId: string, query: URLSearchParams): Promise<Record<string, number>>;
    /** Kind-specific totals for the totals endpoint. Omit when unsupported. */
    totals?(wsId: string, query: URLSearchParams): Promise<Record<string, number>>;
    /** Called after every successful change, e.g. to broadcast it. */
    onChange?(wsId: string, key: string, change: CommentChange<C>): void;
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
const askAiPattern = new RegExp(`${base}\\/${ID}\\/ask-ai$`);

const DEFAULT_QUESTION = 'Please explain this section and suggest improvements.';

function isError<T>(result: CommentResult<T>): result is { error: string; status?: number } {
    return !!result && typeof result === 'object' && 'error' in result && typeof (result as any).error === 'string';
}

/** Register the shared comment routes for the given kinds. */
export function registerCommentRoutes(routes: Route[], kinds: Array<CommentKindHandler<any>>): void {
    const byKind = new Map(kinds.map(k => [k.kind, k]));

    /** Parse workspace, kind and (optionally required) key; sends the error and returns null when invalid. */
    function target(req: http.IncomingMessage, res: http.ServerResponse, wsId: string, keyRequired: boolean):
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

    routes.push({
        method: 'GET',
        pattern: countsPattern,
        handler: async (req, res, match) => {
            const t = target(req, res, match![1], false);
            if (!t) return;
            try {
                sendJSON(res, 200, { counts: await t.handler.counts(match![1], t.query) });
            } catch {
                sendError(res, 500, 'Failed to retrieve comment counts');
            }
        },
    });

    routes.push({
        method: 'GET',
        pattern: totalsPattern,
        handler: async (req, res, match) => {
            const t = target(req, res, match![1], false);
            if (!t) return;
            if (!t.handler.totals) return sendError(res, 400, `Totals are not available for ${t.handler.kind} comments`);
            try {
                sendJSON(res, 200, { totals: await t.handler.totals(match![1], t.query) });
            } catch {
                sendError(res, 500, 'Failed to retrieve comment totals');
            }
        },
    });

    routes.push({
        method: 'POST',
        pattern: resolvePattern,
        handler: async (req, res, match) => {
            const t = target(req, res, match![1], false);
            if (!t) return;
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;
            try {
                const result = await t.handler.resolve(match![1], t.key, body);
                if (isError(result)) return sendError(res, result.status ?? 400, result.error);
                sendJSON(res, 202, result);
            } catch {
                sendError(res, 500, 'Failed to start Resolve with AI');
            }
        },
    });

    routes.push({
        method: 'GET',
        pattern: collectionPattern,
        handler: async (req, res, match) => {
            const wsId = match![1];
            const t = target(req, res, wsId, false);
            if (!t) return;
            try {
                if (t.key !== undefined) {
                    const comments = t.handler.list ? await t.handler.list(wsId, t.key) : await t.handler.manager.getComments(wsId, t.key);
                    return sendJSON(res, 200, { comments });
                }
                if (!t.handler.listAll) return sendError(res, 400, 'Missing required query parameter: key');
                sendJSON(res, 200, { comments: await t.handler.listAll(wsId, t.query) });
            } catch {
                sendError(res, 500, 'Failed to retrieve comments');
            }
        },
    });

    routes.push({
        method: 'POST',
        pattern: collectionPattern,
        handler: async (req, res, match) => {
            const wsId = match![1];
            const t = target(req, res, wsId, false);
            if (!t) return;
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;
            try {
                const result = await t.handler.create(wsId, t.key, body);
                if (isError(result)) return sendError(res, result.status ?? 400, result.error);
                t.handler.onChange?.(wsId, result.key, { action: 'added', comment: result.comment });
                sendJSON(res, 201, { comment: result.comment });
            } catch {
                sendError(res, 500, 'Failed to create comment');
            }
        },
    });

    routes.push({
        method: 'GET',
        pattern: itemPattern,
        handler: async (req, res, match) => {
            const [, wsId, id] = match!;
            const t = target(req, res, wsId, true);
            if (!t) return;
            try {
                const comment = await t.handler.manager.getComment(wsId, t.key!, id);
                if (!comment) return sendError(res, 404, 'Comment not found');
                sendJSON(res, 200, { comment });
            } catch {
                sendError(res, 500, 'Failed to retrieve comment');
            }
        },
    });

    routes.push({
        method: 'PATCH',
        pattern: itemPattern,
        handler: async (req, res, match) => {
            const [, wsId, id] = match!;
            const t = target(req, res, wsId, true);
            if (!t) return;
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;
            try {
                const comment = await t.handler.manager.updateComment(wsId, t.key!, id, body);
                if (!comment) return sendError(res, 404, 'Comment not found');
                t.handler.onChange?.(wsId, t.key!, { action: 'updated', comment });
                sendJSON(res, 200, { comment });
            } catch {
                sendError(res, 500, 'Failed to update comment');
            }
        },
    });

    routes.push({
        method: 'DELETE',
        pattern: itemPattern,
        handler: async (req, res, match) => {
            const [, wsId, id] = match!;
            const t = target(req, res, wsId, true);
            if (!t) return;
            try {
                if (!await t.handler.manager.deleteComment(wsId, t.key!, id)) return sendError(res, 404, 'Comment not found');
                t.handler.onChange?.(wsId, t.key!, { action: 'deleted', commentId: id });
                res.writeHead(204);
                res.end();
            } catch {
                sendError(res, 500, 'Failed to delete comment');
            }
        },
    });

    routes.push({
        method: 'POST',
        pattern: repliesPattern,
        handler: async (req, res, match) => {
            const [, wsId, id] = match!;
            const t = target(req, res, wsId, true);
            if (!t) return;
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;
            if (!body.text || typeof body.text !== 'string') return sendError(res, 400, 'Missing required field: text');
            try {
                const reply = await t.handler.manager.addReply(wsId, t.key!, id, {
                    author: body.author || 'Anonymous',
                    text: body.text,
                    isAI: body.isAI,
                });
                if (!reply) return sendError(res, 404, 'Comment not found');
                const comment = await t.handler.manager.getComment(wsId, t.key!, id);
                if (comment) t.handler.onChange?.(wsId, t.key!, { action: 'updated', comment });
                sendJSON(res, 201, { reply });
            } catch {
                sendError(res, 500, 'Failed to add reply');
            }
        },
    });

    routes.push({
        method: 'POST',
        pattern: askAiPattern,
        handler: async (req, res, match) => {
            const [, wsId, id] = match!;
            const t = target(req, res, wsId, true);
            if (!t) return;
            const body = await parseBodyOrReject(req, res);
            if (body === null) return;
            try {
                const { manager } = t.handler;
                const key = t.key!;
                const comment = await manager.getComment(wsId, key, id);
                if (!comment) return sendError(res, 404, 'Comment not found');

                const aiResult = await invokeOneShotAI(t.handler.askAIPrompt(comment, { ...body, question: body.question || DEFAULT_QUESTION }));
                if (!aiResult.success) return sendError(res, aiResult.unavailable ? 503 : 502, aiResult.error);
                const aiResponse = aiResult.response;

                await manager.updateComment(wsId, key, id, { aiResponse } as any);
                const reply = await manager.addReply(wsId, key, id, { author: 'AI', text: aiResponse, isAI: true });
                const updated = await manager.getComment(wsId, key, id);
                if (updated) t.handler.onChange?.(wsId, key, { action: 'updated', comment: updated });
                sendJSON(res, 200, { aiResponse, reply });
            } catch {
                sendError(res, 500, 'Failed to process AI request');
            }
        },
    });
}

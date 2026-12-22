/**
 * Comment operations for every comment kind, served by CommentService
 * (`rpc/comment-service.ts`).
 *
 * A target is `(kind, key)`: `key` is the target's natural id (a task file
 * path, a diff storage key, a note path, ...); extra target parameters (a
 * notes `root`) reach the kind through {@link CommentTarget}. Each kind plugs
 * in a {@link CommentKindHandler} that reads and writes a target's comment
 * list, creates a comment from a request body, prompts Ask AI and starts
 * Resolve with AI. Everything else (validation, CRUD, replies, the Ask AI
 * round trip, change events) lives here once, as operations on that list.
 */

import * as crypto from 'crypto';
import { invokeOneShotAI } from '../core/one-shot-ai';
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
    /** The target key a comment from `listAll` lives under. Required with `listAll`. */
    keyOf?(comment: C): string;
    /** The fields an update may change, checked. Defaults to every field but the fixed ones. */
    parseUpdate?(body: Record<string, unknown>): CommentResult<Record<string, unknown>>;
    /** One comment for GET, with anything too large for the list. Defaults to the comment as read. */
    detail?(target: CommentTarget, comment: C): Promise<C>;
    /** The comment after a new reply, e.g. to change its status. */
    onReply?(comment: C, reply: BaseReply): C;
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

const DEFAULT_QUESTION = 'Please explain this section and suggest improvements.';
/** Fields an update may not change. */
const IMMUTABLE_FIELDS = ['id', 'createdAt', 'replies'];

function isError<T>(result: CommentResult<T>): result is { error: string; status?: number } {
    return !!result && typeof result === 'object' && 'error' in result && typeof (result as any).error === 'string';
}

/** Answer for a request error raised by an operation. */
export class CommentOpError extends CommentRequestError {}

const fail = (status: number, message: string): never => { throw new CommentOpError(status, message); };

/**
 * Comment operations for the given kinds, as CommentService serves them. Each
 * throws {@link CommentRequestError} with an HTTP-style
 * status for client errors.
 */
export function createCommentOps(kinds: Array<CommentKindHandler<any>>) {
    const byKind = new Map(kinds.map(k => [k.kind, k]));

    /** Validate workspace, kind and (optionally required) key. */
    function resolveTarget(wsId: string, kind: string, key: string | undefined, query: URLSearchParams, keyRequired: boolean):
        { handler: CommentKindHandler<any>; target: CommentTarget; key: string | undefined } {
        if (!isValidWorkspaceId(wsId)) fail(400, 'Invalid workspace ID');
        const handler = byKind.get(kind);
        if (!handler) return fail(400, `Invalid or missing kind (expected ${[...byKind.keys()].join(', ')})`);
        if (key === undefined ? keyRequired : !handler.isValidKey(key)) {
            fail(400, key === undefined ? 'Missing required query parameter: key' : 'Invalid key');
        }
        return { handler, target: { wsId, key: key ?? '', query }, key };
    }

    /** Change a target's comments through the kind's `update`, or `read` then `write`. */
    async function apply(handler: CommentKindHandler<any>, target: CommentTarget, change: (comments: BaseComment[]) => BaseComment[] | null): Promise<void> {
        if (handler.update) return handler.update(target, change);
        const next = change(await handler.read(target));
        if (next) await handler.write(target, next);
    }

    /** Change one comment; returns the change's result and the updated comment. 404 when missing. */
    async function mutate<T>(
        handler: CommentKindHandler<any>,
        target: CommentTarget,
        commentId: string,
        change: (comments: BaseComment[], index: number) => T | string,
    ): Promise<{ result: T; comment: BaseComment }> {
        let out: { result: T; comment: BaseComment } | string = 'Comment not found';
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
        if (typeof out === 'string') fail(404, out);
        return out as unknown as { result: T; comment: BaseComment };
    }

    const requireText = (text: unknown): string => {
        if (!text || typeof text !== 'string' || !text.trim()) fail(400, 'Missing required field: text');
        return text as string;
    };

    return {
        resolveTarget,

        /** The target key of a comment `list` returned without a key (see `keyOf`). */
        keyOf(kind: string, comment: BaseComment): string {
            return byKind.get(kind)?.keyOf?.(comment) ?? '';
        },

        async counts(wsId: string, kind: string, query: URLSearchParams): Promise<Record<string, number>> {
            const { handler } = resolveTarget(wsId, kind, undefined, query, false);
            if (!handler.counts) fail(400, `Counts are not available for ${handler.kind} comments`);
            return handler.counts!(wsId, query);
        },

        async totals(wsId: string, kind: string, query: URLSearchParams): Promise<Record<string, number>> {
            const { handler } = resolveTarget(wsId, kind, undefined, query, false);
            if (!handler.totals) fail(400, `Totals are not available for ${handler.kind} comments`);
            return handler.totals!(wsId, query);
        },

        async resolve(wsId: string, kind: string, key: string | undefined, query: URLSearchParams, body: any): Promise<Record<string, unknown>> {
            const { handler } = resolveTarget(wsId, kind, key, query, false);
            const result = await handler.resolve(wsId, key, query, body ?? {});
            if (isError(result)) fail(result.status ?? 400, result.error);
            return result as Record<string, unknown>;
        },

        async list(wsId: string, kind: string, key: string | undefined, query: URLSearchParams): Promise<BaseComment[]> {
            const { handler, target } = resolveTarget(wsId, kind, key, query, false);
            if (key !== undefined) return (handler.list ?? handler.read).call(handler, target);
            if (!handler.listAll) fail(400, 'Missing required query parameter: key');
            return handler.listAll!(wsId, query);
        },

        async create(wsId: string, kind: string, key: string | undefined, query: URLSearchParams, body: any): Promise<{ comment: BaseComment; key: string }> {
            const { handler, target } = resolveTarget(wsId, kind, key, query, false);
            const result = await handler.create(wsId, key, query, body ?? {});
            if (isError(result)) fail(result.status ?? 400, result.error);
            const made = result as { comment: BaseComment; key: string };
            handler.onChange?.({ ...target, key: made.key }, { action: 'added', comment: made.comment });
            return made;
        },

        async get(wsId: string, kind: string, key: string, query: URLSearchParams, commentId: string): Promise<BaseComment> {
            const { handler, target } = resolveTarget(wsId, kind, key, query, true);
            const comment = (await handler.read(target)).find((c: BaseComment) => c.id === commentId);
            if (!comment) fail(404, 'Comment not found');
            return handler.detail ? handler.detail(target, comment) : comment;
        },

        async update(wsId: string, kind: string, key: string, query: URLSearchParams, commentId: string, body: Record<string, unknown>): Promise<BaseComment> {
            const { handler, target } = resolveTarget(wsId, kind, key, query, true);
            const parsed = handler.parseUpdate?.(body ?? {});
            if (parsed && isError(parsed)) return fail(parsed.status ?? 400, parsed.error);
            const updates = Object.fromEntries(Object.entries(parsed ?? body ?? {}).filter(([k]) => !IMMUTABLE_FIELDS.includes(k)));
            const out = await mutate(handler, target, commentId, (comments, i) => {
                comments[i] = { ...comments[i], ...updates, updatedAt: new Date().toISOString() };
                return true;
            });
            handler.onChange?.(target, { action: 'updated', comment: out.comment });
            return out.comment;
        },

        async delete(wsId: string, kind: string, key: string, query: URLSearchParams, commentId: string): Promise<void> {
            const { handler, target } = resolveTarget(wsId, kind, key, query, true);
            let found = false;
            await apply(handler, target, comments => {
                const remaining = comments.filter(c => c.id !== commentId);
                found = remaining.length < comments.length;
                return found ? remaining : null;
            });
            if (!found) fail(404, 'Comment not found');
            handler.onChange?.(target, { action: 'deleted', commentId });
        },

        async addReply(wsId: string, kind: string, key: string, query: URLSearchParams, commentId: string, body: any): Promise<{ reply: BaseReply; comment: BaseComment }> {
            const { handler, target } = resolveTarget(wsId, kind, key, query, true);
            const text = requireText(body?.text);
            const out = await mutate(handler, target, commentId, (comments, i) => {
                const now = new Date().toISOString();
                const reply: BaseReply = { id: crypto.randomUUID(), author: body.author || 'Anonymous', text, createdAt: now, ...(body.isAI ? { isAI: true } : {}) };
                const replied = { ...comments[i], replies: [...(comments[i].replies ?? []), reply], updatedAt: now };
                comments[i] = handler.onReply?.(replied, reply) ?? replied;
                return reply;
            });
            handler.onChange?.(target, { action: 'updated', comment: out.comment });
            return { reply: out.result, comment: out.comment };
        },

        async updateReply(wsId: string, kind: string, key: string, query: URLSearchParams, commentId: string, replyId: string, textIn: unknown): Promise<{ reply: BaseReply; comment: BaseComment }> {
            const { handler, target } = resolveTarget(wsId, kind, key, query, true);
            const text = requireText(textIn);
            const out = await mutate(handler, target, commentId, (comments, i) => {
                const replies = comments[i].replies ?? [];
                const r = replies.findIndex(x => x.id === replyId);
                if (r === -1) return 'Reply not found';
                const now = new Date().toISOString();
                const reply = { ...replies[r], text, updatedAt: now };
                comments[i] = { ...comments[i], replies: replies.map((x, j) => j === r ? reply : x), updatedAt: now };
                return reply;
            });
            handler.onChange?.(target, { action: 'updated', comment: out.comment });
            return { reply: out.result, comment: out.comment };
        },

        async deleteReply(wsId: string, kind: string, key: string, query: URLSearchParams, commentId: string, replyId: string): Promise<void> {
            const { handler, target } = resolveTarget(wsId, kind, key, query, true);
            const out = await mutate(handler, target, commentId, (comments, i) => {
                const replies = comments[i].replies ?? [];
                if (!replies.some(x => x.id === replyId)) return 'Reply not found';
                comments[i] = { ...comments[i], replies: replies.filter(x => x.id !== replyId), updatedAt: new Date().toISOString() };
                return true;
            });
            handler.onChange?.(target, { action: 'updated', comment: out.comment });
        },

        async askAI(wsId: string, kind: string, key: string, query: URLSearchParams, commentId: string, body: any): Promise<{ aiResponse: string; reply: BaseReply; comment: BaseComment }> {
            const { handler, target } = resolveTarget(wsId, kind, key, query, true);
            const comment = (await handler.read(target)).find((c: BaseComment) => c.id === commentId);
            if (!comment) fail(404, 'Comment not found');
            const aiResult = await invokeOneShotAI(handler.askAIPrompt(comment, { ...body, question: body?.question || DEFAULT_QUESTION }));
            if (!aiResult.success) fail(aiResult.unavailable ? 503 : 502, aiResult.error);
            const aiResponse = (aiResult as { response: string }).response;
            const out = await mutate(handler, target, commentId, (comments, i) => {
                const now = new Date().toISOString();
                const reply: BaseReply = { id: crypto.randomUUID(), author: 'AI', text: aiResponse, createdAt: now, isAI: true };
                comments[i] = { ...comments[i], aiResponse, replies: [...(comments[i].replies ?? []), reply], updatedAt: now } as BaseComment;
                return reply;
            });
            handler.onChange?.(target, { action: 'updated', comment: out.comment });
            return { aiResponse, reply: out.result, comment: out.comment };
        },
    };
}

export type CommentOps = ReturnType<typeof createCommentOps>;

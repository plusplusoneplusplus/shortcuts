import type { JsonObject } from '@bufbuild/protobuf';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import {
    CommentService, CommentView, commentFromRecord, commentTarget, commentWorkspace, decodeCommentId,
    type Comment, type CommentRef, type CommentTarget,
} from '@plusplusoneplusplus/coc-api';
import { CommentRequestError, type CommentOps } from '../comments/comment-ops';

/** Fields a comment update may not change. */
const FIXED = new Set(['id', 'createdAt', 'updatedAt', 'replies']);

function codeOf(status: number): Code {
    switch (status) {
        case 400: return Code.InvalidArgument;
        case 403: return Code.PermissionDenied;
        case 404: return Code.NotFound;
        case 409: return Code.FailedPrecondition;
        // The AI backend failed (502) or isn't there (503).
        case 502: return Code.Unknown;
        case 503: return Code.Unavailable;
        default: return status >= 500 ? Code.Internal : Code.InvalidArgument;
    }
}

/** Run an operation, answering its CommentRequestError with the matching Connect code. */
async function run<T>(op: () => Promise<T>): Promise<T> {
    try {
        return await op();
    } catch (err) {
        if (err instanceof CommentRequestError) {throw new ConnectError(err.message, codeOf(err.status));}
        throw err;
    }
}

const plain = (v: unknown) => JSON.parse(JSON.stringify(v)) as Record<string, unknown>;

/**
 * Target parameters that name the target (e.g. a note's root). A diff's
 * oldRef/newRef only filter ListComments, so diff comments carry none.
 */
const ownParams = (kind: string, params: Record<string, string>) => (kind === 'diff' ? {} : params);

export function createCommentService(ops: CommentOps): ServiceImpl<typeof CommentService> {
    const targetOf = (t: CommentTarget | undefined) => {
        const ws = commentWorkspace(t);
        if (!t || !ws) {throw new ConnectError('target.repo_id or target.project_id is required', Code.InvalidArgument);}
        if (!t.kind) {throw new ConnectError('target.kind is required', Code.InvalidArgument);}
        return { ws, kind: t.kind, key: t.key || undefined, params: { ...t.params }, query: new URLSearchParams(t.params) };
    };
    const refOf = (id: string): CommentRef & { query: URLSearchParams } => {
        const ref = decodeCommentId(id);
        if (!ref) {throw new ConnectError(`not a comment id: ${id}`, Code.InvalidArgument);}
        return { ...ref, query: new URLSearchParams(ref.params) };
    };
    const toComment = (ws: string, kind: string, key: string, params: Record<string, string>, record: unknown): Comment =>
        commentFromRecord(commentTarget(ws, kind, key, ownParams(kind, params)), plain(record));
    const fromRef = (ref: CommentRef, record: unknown) => toComment(ref.workspaceId, ref.kind, ref.key, ref.params, record);
    const replyIn = (comment: Comment, replyId: string) => {
        const reply = comment.replies.find(r => decodeCommentId(r.id)?.replyId === replyId);
        if (!reply) {throw new ConnectError('reply not found', Code.NotFound);}
        return reply;
    };

    return {
        async listComments(req) {
            const t = targetOf(req.target);
            if (req.view === CommentView.COUNTS || req.view === CommentView.TOTALS) {
                const counts = await run(() => (req.view === CommentView.TOTALS ? ops.totals : ops.counts)(t.ws, t.kind, t.query));
                return { comments: [], counts: Object.fromEntries(Object.entries(counts).map(([k, n]) => [k, BigInt(n)])) };
            }
            const records = await run(() => ops.list(t.ws, t.kind, t.key, t.query));
            return { comments: records.map(r => toComment(t.ws, t.kind, t.key ?? ops.keyOf(t.kind, r), t.params, r)) };
        },

        async getComment(req) {
            const ref = refOf(req.id);
            const comment = fromRef(ref, await run(() => ops.get(ref.workspaceId, ref.kind, ref.key, ref.query, ref.commentId)));
            return { comment: ref.replyId ? replyIn(comment, ref.replyId) : comment };
        },

        async createComment(req) {
            const data = (req.data ?? {}) as Record<string, unknown>;
            if (req.parentId) {
                const ref = refOf(req.parentId);
                if (ref.replyId) {throw new ConnectError('a reply cannot have replies', Code.InvalidArgument);}
                if (req.askAi) {
                    const out = await run(() => ops.askAI(ref.workspaceId, ref.kind, ref.key, ref.query, ref.commentId, req.data ?? {}));
                    const parent = fromRef(ref, out.comment);
                    return { comment: replyIn(parent, out.reply.id), parent, answer: out.aiResponse };
                }
                const out = await run(() => ops.addReply(ref.workspaceId, ref.kind, ref.key, ref.query, ref.commentId, data));
                const parent = fromRef(ref, out.comment);
                return { comment: replyIn(parent, out.reply.id), parent };
            }
            if (req.askAi) {throw new ConnectError('ask_ai needs parent_id', Code.InvalidArgument);}
            const t = targetOf(req.target);
            const made = await run(() => ops.create(t.ws, t.kind, t.key, t.query, data));
            return { comment: toComment(t.ws, t.kind, made.key, t.params, made.comment) };
        },

        async updateComment(req) {
            const c = req.comment;
            if (!c?.id) {throw new ConnectError('comment.id is required', Code.InvalidArgument);}
            const ref = refOf(c.id);
            const paths = req.updateMask?.paths ?? [];
            if (paths.length === 0) {throw new ConnectError('update_mask is required', Code.InvalidArgument);}
            if (ref.replyId) {
                if (paths.some(p => p !== 'text')) {throw new ConnectError('only text can change on a reply', Code.InvalidArgument);}
                const out = await run(() => ops.updateReply(ref.workspaceId, ref.kind, ref.key, ref.query, ref.commentId, ref.replyId!, c.text));
                return { comment: replyIn(fromRef(ref, out.comment), ref.replyId) };
            }
            const data = (c.data ?? {}) as JsonObject;
            const body: Record<string, unknown> = {};
            for (const p of paths) {
                if (p === 'data') {
                    // Merge every field data names (JSON null clears one). The
                    // fixed fields are ignored, as the old PATCH did.
                    for (const [field, value] of Object.entries(data)) {
                        if (!FIXED.has(field)) {body[field] = value ?? null;}
                    }
                    continue;
                }
                const field = p.startsWith('data.') ? p.slice('data.'.length) : '';
                if (!field || field.includes('.') || FIXED.has(field)) {throw new ConnectError(`cannot update ${p}`, Code.InvalidArgument);}
                body[field] = data[field] ?? null;
            }
            const updated = await run(() => ops.update(ref.workspaceId, ref.kind, ref.key, ref.query, ref.commentId, body));
            return { comment: fromRef(ref, updated) };
        },

        async deleteComment(req) {
            const ref = refOf(req.id);
            await run(() => ref.replyId
                ? ops.deleteReply(ref.workspaceId, ref.kind, ref.key, ref.query, ref.commentId, ref.replyId)
                : ops.delete(ref.workspaceId, ref.kind, ref.key, ref.query, ref.commentId));
            return {};
        },

        async resolveComments(req) {
            const t = targetOf(req.target);
            const result = await run(() => ops.resolve(t.ws, t.kind, t.key, t.query, req.data ?? {}));
            return { result: plain(result) as JsonObject };
        },
    };
}

export function registerCommentService(router: ConnectRouter, ops: CommentOps): void {
    router.service(CommentService, createCommentService(ops));
}

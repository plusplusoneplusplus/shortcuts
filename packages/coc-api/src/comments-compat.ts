/**
 * The REST comment client's calls (`client.comments` in coc-client) over
 * CommentService, keeping the REST answers: raw comment ids, ISO times,
 * replies inline. Lets the dashboard move onto the RPC without changing its
 * comment shapes. Browser-safe.
 */
import type { Client } from '@connectrpc/connect';
import type { JsonObject } from '@bufbuild/protobuf';
import { CommentView, type CommentService } from './gen/coc/v1/comment_pb';
import { commentTarget, commentToRecord, encodeCommentId, replyToRecord } from './comment-ids';

/** A target key, or a note path with the notes root it lives in. */
export type CommentKeyArg = string | { key: string; root?: string };

type Rec = Record<string, unknown>;

const json = (v: unknown) => JSON.parse(JSON.stringify(v ?? {})) as JsonObject;
const joined = (v?: string | string[]) => (Array.isArray(v) ? v.join(',') : v);
const defined = (o: Record<string, string | undefined>) =>
    Object.fromEntries(Object.entries(o).filter((e): e is [string, string] => typeof e[1] === 'string' && e[1] !== ''));

function keyParts(key: CommentKeyArg | undefined): { key: string; params: Record<string, string> } {
    if (typeof key === 'object') {return { key: key.key, params: defined({ root: key.root }) };}
    return { key: key ?? '', params: {} };
}

export function createCommentsFacade(rpc: Client<typeof CommentService>) {
    const target = (ws: string, kind: string, key: CommentKeyArg | undefined, extra: Record<string, string | undefined> = {}) => {
        const k = keyParts(key);
        return commentTarget(ws, kind, k.key, { ...k.params, ...defined(extra) });
    };
    /** The opaque id of a comment (or reply) the REST shape names by raw id. */
    const idOf = (ws: string, kind: string, key: CommentKeyArg, commentId: string, replyId?: string) => {
        const k = keyParts(key);
        return encodeCommentId({ workspaceId: ws, kind, key: k.key, params: kind === 'diff' ? {} : k.params, commentId, ...(replyId ? { replyId } : {}) });
    };

    return {
        async list(ws: string, kind: string, key: CommentKeyArg): Promise<Rec[]> {
            return (await rpc.listComments({ target: target(ws, kind, key) })).comments.map(commentToRecord);
        },
        async listAll(ws: string, kind: string, query?: { oldRef?: string; newRef?: string }): Promise<Rec[]> {
            return (await rpc.listComments({ target: target(ws, kind, undefined, { oldRef: query?.oldRef, newRef: query?.newRef }) })).comments.map(commentToRecord);
        },
        async get(ws: string, kind: string, key: CommentKeyArg, commentId: string): Promise<Rec> {
            return commentToRecord((await rpc.getComment({ id: idOf(ws, kind, key, commentId) })).comment!);
        },
        async create(ws: string, kind: string, key: CommentKeyArg | undefined, request: object): Promise<Rec> {
            return commentToRecord((await rpc.createComment({ target: target(ws, kind, key), data: json(request) })).comment!);
        },
        async update(ws: string, kind: string, key: CommentKeyArg, commentId: string, request: object): Promise<Rec> {
            // A field mask carries snake_case names over JSON, so camelCase
            // record fields go as one "data" merge rather than "data.<field>".
            const data = Object.fromEntries(Object.entries(request).filter(([f, v]) => v !== undefined && !['id', 'createdAt', 'updatedAt', 'replies'].includes(f))) as JsonObject;
            const res = await rpc.updateComment({ comment: { id: idOf(ws, kind, key, commentId), data: json(data) }, updateMask: { paths: ['data'] } });
            return commentToRecord(res.comment!);
        },
        async delete(ws: string, kind: string, key: CommentKeyArg, commentId: string): Promise<void> {
            await rpc.deleteComment({ id: idOf(ws, kind, key, commentId) });
        },
        async addReply(ws: string, kind: string, key: CommentKeyArg, commentId: string, request: object): Promise<Rec> {
            return replyToRecord((await rpc.createComment({ parentId: idOf(ws, kind, key, commentId), data: json(request) })).comment!);
        },
        async updateReply(ws: string, kind: string, key: CommentKeyArg, commentId: string, replyId: string, text: string): Promise<Rec> {
            const res = await rpc.updateComment({ comment: { id: idOf(ws, kind, key, commentId, replyId), text }, updateMask: { paths: ['text'] } });
            return replyToRecord(res.comment!);
        },
        async deleteReply(ws: string, kind: string, key: CommentKeyArg, commentId: string, replyId: string): Promise<void> {
            await rpc.deleteComment({ id: idOf(ws, kind, key, commentId, replyId) });
        },
        async askAI(ws: string, kind: string, key: CommentKeyArg, commentId: string, request: object = {}): Promise<{ aiResponse: string; reply?: Rec }> {
            const res = await rpc.createComment({ parentId: idOf(ws, kind, key, commentId), askAi: true, data: json(request) });
            return { aiResponse: res.answer, ...(res.comment ? { reply: replyToRecord(res.comment) } : {}) };
        },
        async resolve(ws: string, kind: string, key: CommentKeyArg | undefined, request: object): Promise<Rec> {
            return (await rpc.resolveComments({ target: target(ws, kind, key), data: json(request) })).result ?? {};
        },
        async counts(ws: string, kind: string, query?: { oldRef?: string; newRef?: string; status?: string | string[] }): Promise<Record<string, number>> {
            const res = await rpc.listComments({ target: target(ws, kind, undefined, { oldRef: query?.oldRef, newRef: query?.newRef, status: joined(query?.status) }), view: CommentView.COUNTS });
            return Object.fromEntries(Object.entries(res.counts).map(([k, n]) => [k, Number(n)]));
        },
        async totals(ws: string, kind: string, query: { commits: string[]; status?: string | string[] }): Promise<Record<string, number>> {
            const res = await rpc.listComments({ target: target(ws, kind, undefined, { commits: query.commits.join(','), status: joined(query.status) }), view: CommentView.TOTALS });
            return Object.fromEntries(Object.entries(res.counts).map(([k, n]) => [k, Number(n)]));
        },
    };
}

export type CommentsFacade = ReturnType<typeof createCommentsFacade>;

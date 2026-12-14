/**
 * Opaque comment ids: base64url of the target (workspace, kind, key, params)
 * plus the comment id and, for a reply, the reply id. Browser-safe.
 */
import { fromBase64Url, toBase64Url } from './automation-compat';
import { create, type JsonObject } from '@bufbuild/protobuf';
import { timestampDate, timestampFromDate } from '@bufbuild/protobuf/wkt';
import { CommentSchema, CommentTargetSchema, type Comment, type CommentTarget } from './gen/coc/v1/comment_pb';

export interface CommentRef {
    workspaceId: string;
    kind: string;
    key: string;
    params: Record<string, string>;
    commentId: string;
    /** Set for a reply. */
    replyId?: string;
}

export function encodeCommentId(ref: CommentRef): string {
    const params = Object.keys(ref.params).length ? ref.params : undefined;
    return toBase64Url(JSON.stringify([ref.workspaceId, ref.kind, ref.key, params ?? {}, ref.commentId, ...(ref.replyId ? [ref.replyId] : [])]));
}

/** The comment an id names, or undefined when it isn't a comment id. */
export function decodeCommentId(id: string): CommentRef | undefined {
    try {
        const [workspaceId, kind, key, params, commentId, replyId] = JSON.parse(fromBase64Url(id)) as unknown[];
        if (typeof workspaceId === 'string' && workspaceId && typeof kind === 'string' && kind && typeof key === 'string'
            && params && typeof params === 'object' && !Array.isArray(params) && typeof commentId === 'string' && commentId
            && (replyId === undefined || (typeof replyId === 'string' && replyId))) {
            return { workspaceId, kind, key, params: params as Record<string, string>, commentId, ...(replyId ? { replyId: replyId as string } : {}) };
        }
    } catch { /* not a comment id */ }
    return undefined;
}


/** The workspace a target names (repo_id or project_id). */
export function commentWorkspace(target: Pick<CommentTarget, 'repoId' | 'projectId'> | undefined): string {
    return target?.repoId || target?.projectId || '';
}

/** A target in a workspace: project_id for a project (repo group), else repo_id. */
export function commentTarget(workspaceId: string, kind: string, key: string, params: Record<string, string> = {}): CommentTarget {
    const project = workspaceId.startsWith('group-');
    return create(CommentTargetSchema, { repoId: project ? '' : workspaceId, projectId: project ? workspaceId : '', kind, key, params });
}

const ts = (value: unknown) => {
    const date = typeof value === 'string' && value ? new Date(value) : undefined;
    return date && Number.isFinite(date.getTime()) ? timestampFromDate(date) : undefined;
};

/** A stored comment record (the REST shape) as a Comment, with its replies. */
export function commentFromRecord(target: CommentTarget, record: Record<string, unknown>): Comment {
    const { id, createdAt, updatedAt, replies, ...data } = record;
    const ref = { workspaceId: commentWorkspace(target), kind: target.kind, key: target.key, params: { ...target.params }, commentId: String(id) };
    const commentId = encodeCommentId(ref);
    return create(CommentSchema, {
        id: commentId,
        target,
        data: JSON.parse(JSON.stringify(data)) as JsonObject,
        createdAt: ts(createdAt),
        updatedAt: ts(updatedAt),
        replies: ((replies as Array<Record<string, unknown>> | undefined) ?? []).map(r => create(CommentSchema, {
            id: encodeCommentId({ ...ref, replyId: String(r.id) }),
            parentId: commentId,
            target,
            author: String(r.author ?? ''),
            text: String(r.text ?? ''),
            isAi: r.isAI === true,
            createdAt: ts(r.createdAt),
            updatedAt: ts(r.updatedAt),
        })),
    });
}

const iso = (t: Comment['createdAt']) => (t ? timestampDate(t).toISOString() : undefined);

/** A reply Comment in the REST reply shape. */
export function replyToRecord(reply: Comment): Record<string, unknown> {
    const ref = decodeCommentId(reply.id);
    return {
        id: ref?.replyId ?? reply.id, author: reply.author, text: reply.text, createdAt: iso(reply.createdAt),
        ...(reply.updatedAt ? { updatedAt: iso(reply.updatedAt) } : {}), ...(reply.isAi ? { isAI: true } : {}),
    };
}

/** A Comment in the stored record shape (raw id, ISO times, replies). */
export function commentToRecord(comment: Comment): Record<string, unknown> {
    const ref = decodeCommentId(comment.id);
    return {
        ...(comment.data ?? {}),
        id: ref?.commentId ?? comment.id,
        createdAt: iso(comment.createdAt),
        updatedAt: iso(comment.updatedAt),
        replies: comment.replies.map(replyToRecord),
    };
}

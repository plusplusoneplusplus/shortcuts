import type { JsonObject } from '@bufbuild/protobuf';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import { CommentService, CommentView, type CommentTarget } from '../gen/coc/v1/comment_pb';
import { commentFromRecord, commentTarget, commentWorkspace, decodeCommentId, type CommentRef } from '../comment-ids';

type Rec = Record<string, unknown> & { id: string; createdAt: string; updatedAt: string; replies: Array<Record<string, unknown>> };

const KINDS = new Set(['file', 'diff', 'note', 'artifact', 'page']);

/** One target's comment list key. */
const slot = (ws: string, kind: string, key: string, params: Record<string, string>) =>
    JSON.stringify([ws, kind, key, Object.fromEntries(Object.entries(params).sort())]);

/**
 * In-memory CommentService: comments keyed by (workspace, kind, key, params),
 * records stored in the REST shape, as the real server does.
 */
export function createMockCommentService(seed: Array<{ target: CommentTarget; records: Rec[] }> = []): ServiceImpl<typeof CommentService> {
    const lists = new Map<string, { target: CommentTarget; records: Rec[] }>();
    let next = 1;
    const id = () => `c${next++}`;
    const now = () => new Date().toISOString();

    for (const s of seed) {
        lists.set(slot(commentWorkspace(s.target), s.target.kind, s.target.key, s.target.params), { target: s.target, records: s.records });
    }

    const checkTarget = (t: CommentTarget | undefined): CommentTarget => {
        const ws = commentWorkspace(t);
        if (!t || !ws) {throw new ConnectError('repo_id or project_id is required', Code.InvalidArgument);}
        if (!KINDS.has(t.kind)) {throw new ConnectError(`unknown comment kind: ${t.kind}`, Code.InvalidArgument);}
        return commentTarget(ws, t.kind, t.key, { ...t.params });
    };
    const listOf = (t: CommentTarget) => {
        const k = slot(commentWorkspace(t), t.kind, t.key, t.params);
        let l = lists.get(k);
        if (!l) {l = { target: t, records: [] }; lists.set(k, l);}
        return l;
    };
    const refOf = (raw: string): CommentRef => {
        const ref = decodeCommentId(raw);
        if (!ref) {throw new ConnectError(`not a comment id: ${raw}`, Code.InvalidArgument);}
        return ref;
    };
    const find = (raw: string) => {
        const ref = refOf(raw);
        const l = lists.get(slot(ref.workspaceId, ref.kind, ref.key, ref.params));
        const rec = l?.records.find(r => r.id === ref.commentId);
        if (!l || !rec) {throw new ConnectError('comment not found', Code.NotFound);}
        const reply = ref.replyId ? rec.replies.find(r => r.id === ref.replyId) : undefined;
        if (ref.replyId && !reply) {throw new ConnectError('reply not found', Code.NotFound);}
        return { ref, l, rec, reply };
    };
    const out = (l: { target: CommentTarget }, rec: Rec) => commentFromRecord(l.target, rec);

    return {
        listComments: (req) => {
            const t = checkTarget(req.target);
            // The mock answers TOTALS like COUNTS.
            if (req.view === CommentView.COUNTS || req.view === CommentView.TOTALS) {
                const ws = commentWorkspace(t);
                const counts: Record<string, bigint> = {};
                for (const l of lists.values()) {
                    if (commentWorkspace(l.target) !== ws || l.target.kind !== t.kind || l.records.length === 0) {continue;}
                    counts[l.target.key] = (counts[l.target.key] ?? 0n) + BigInt(l.records.length);
                }
                return { comments: [], counts };
            }
            if (t.key) {return { comments: listOf(t).records.map(r => out(listOf(t), r)) };}
            const ws = commentWorkspace(t);
            const comments = [...lists.values()]
                .filter(l => commentWorkspace(l.target) === ws && l.target.kind === t.kind
                    && Object.entries(t.params).every(([k, v]) => l.target.params[k] === v))
                .flatMap(l => l.records.map(r => out(l, r)));
            return { comments };
        },
        getComment: (req) => {
            const { l, rec, reply } = find(req.id);
            const c = out(l, rec);
            return { comment: reply ? c.replies.find(r => r.id === req.id) : c };
        },
        createComment: (req) => {
            const data = (req.data ?? {}) as JsonObject;
            if (req.parentId) {
                const { l, rec, reply } = find(req.parentId);
                if (reply) {throw new ConnectError('a reply cannot have replies', Code.InvalidArgument);}
                if (req.askAi) {
                    const question = typeof data.question === 'string' ? data.question : '';
                    const answer = `(mock AI) ${question || 'Looks reasonable.'}`.trim();
                    rec.replies.push({ id: id(), author: 'AI', text: answer, createdAt: now(), isAI: true });
                    rec.aiResponse = answer;
                    const parent = out(l, rec);
                    return { comment: parent.replies[parent.replies.length - 1], parent, answer };
                }
                if (typeof data.text !== 'string' || !data.text.trim()) {throw new ConnectError('text is required', Code.InvalidArgument);}
                const r = { id: id(), author: String(data.author ?? 'You'), text: data.text, createdAt: now() };
                rec.replies.push(r);
                rec.updatedAt = r.createdAt;
                const parent = out(l, rec);
                return { comment: parent.replies[parent.replies.length - 1], parent };
            }
            if (req.askAi) {throw new ConnectError('ask_ai needs parent_id', Code.InvalidArgument);}
            const t = checkTarget(req.target);
            const l = listOf(t);
            const at = now();
            const rec: Rec = { status: 'open', ...data, id: id(), createdAt: at, updatedAt: at, replies: [] };
            l.records.push(rec);
            return { comment: out(l, rec) };
        },
        updateComment: (req) => {
            const c = req.comment;
            if (!c?.id) {throw new ConnectError('comment.id is required', Code.InvalidArgument);}
            const { l, rec, reply } = find(c.id);
            const paths = req.updateMask?.paths ?? [];
            if (reply) {
                if (paths.some(p => p !== 'text')) {throw new ConnectError('only text can change on a reply', Code.InvalidArgument);}
                if (paths.includes('text')) {reply.text = c.text; reply.updatedAt = now();}
                return { comment: out(l, rec).replies.find(r => r.id === c.id) };
            }
            const data = (c.data ?? {}) as JsonObject;
            const fixed = ['id', 'createdAt', 'updatedAt', 'replies'];
            for (const p of paths) {
                if (p === 'data') {
                    for (const [field, v] of Object.entries(data)) {
                        if (fixed.includes(field)) {continue;}
                        if (v === undefined) {delete rec[field];} else {rec[field] = v;}
                    }
                    continue;
                }
                const field = p.startsWith('data.') ? p.slice(5) : '';
                if (!field || ['id', 'createdAt', 'updatedAt', 'replies'].includes(field)) {
                    throw new ConnectError(`cannot update ${p}`, Code.InvalidArgument);
                }
                if (data[field] === undefined) {delete rec[field];} else {rec[field] = data[field];}
            }
            rec.updatedAt = now();
            return { comment: out(l, rec) };
        },
        deleteComment: (req) => {
            const { l, rec, reply } = find(req.id);
            if (reply) {rec.replies = rec.replies.filter(r => r !== reply);} else {l.records = l.records.filter(r => r !== rec);}
            return {};
        },
        resolveComments: (req) => {
            const t = checkTarget(req.target);
            const open = listOf(t).records.filter(r => r.status !== 'resolved').length;
            return { result: { started: true, openComments: open } };
        },
    };
}

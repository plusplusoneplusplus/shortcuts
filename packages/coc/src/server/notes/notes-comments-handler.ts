/**
 * Note comments: the `note` kind of CommentService
 * (`server/comments/comment-ops.ts`). The target key is the note path; an
 * optional `root` query parameter picks a notes root (multi-root notes).
 *
 * The comments files, both their versions and who may annotate what are in
 * coc-native (`notes_files::comments`); the AI side of a comment stays here.
 */

import type { ProcessStore } from '@plusplusoneplusplus/forge';
import {
    buildDocumentResolvePrompt, enqueueCommentResolution, newNoteComment, noteCommentResolveItem, NoteRequestError,
    readNoteComments, type TextAnchor, writeNoteComments,
} from '@plusplusoneplusplus/coc-native';
import type { MultiRepoQueueRouter } from '../queue/multi-repo-queue-router';
import { CommentRequestError, type CommentKindHandler, type CommentTarget } from '../comments/comment-ops';
import type { BaseComment, BaseReply } from '../tasks/comments/base-comments-manager';
import { buildAIPrompt, buildEnrichedPrompt, DEFAULT_AI_COMMANDS } from '../tasks/comments/task-comments-ai';
import { noteRootRequest } from './notes-root-request';

/** A comment on a note, in the shared comment shape. */
export interface NoteComment extends BaseComment {
    /** The anchored text (same as `anchor.quotedText`). */
    selectedText: string;
    /** Comment body. */
    comment: string;
    status: 'open' | 'resolved';
    anchor: TextAnchor;
    /** ISO 8601 timestamp when resolved, if resolved. */
    resolvedAt?: string;
    aiResponse?: string;
    replies?: BaseReply[];
}

async function refusalsAsRequestErrors<T>(work: Promise<T>): Promise<T> {
    try {
        return await work;
    } catch (err) {
        if (err instanceof NoteRequestError) throw new CommentRequestError(err.statusCode, err.message);
        throw err;
    }
}

/**
 * The `note` comment kind: comments on notes, stored in the note's
 * `.comments.json` sidecar so they travel with the notes repo.
 */
export function createNoteCommentKind(dataDir: string, store: ProcessStore, bridge?: MultiRepoQueueRouter): CommentKindHandler<NoteComment> {
    async function findWorkspace(wsId: string) {
        const ws = (await store.getWorkspaces()).find(w => w.id === wsId);
        if (!ws) throw new CommentRequestError(404, 'Workspace not found');
        return ws;
    }

    async function read({ wsId, key, query }: CommentTarget): Promise<NoteComment[]> {
        const root = noteRootRequest(dataDir, await findWorkspace(wsId), query.get('root'));
        return refusalsAsRequestErrors(readNoteComments<NoteComment>(root, key));
    }

    async function write({ wsId, key, query }: CommentTarget, comments: NoteComment[]): Promise<void> {
        const root = noteRootRequest(dataDir, await findWorkspace(wsId), query.get('root'));
        await refusalsAsRequestErrors(writeNoteComments(root, key, comments));
    }

    return {
        kind: 'note',
        isValidKey: key => key.length > 0,
        read,
        write,

        async create(wsId, notePath, query, body) {
            if (!notePath) return { error: 'Missing required query parameter: key' };
            const comment = newNoteComment<NoteComment>(body);
            if ('error' in comment) return comment;
            const target = { wsId, key: notePath, query };
            await write(target, [...await read(target), comment]);
            return { comment, key: notePath };
        },

        askAIPrompt(comment, body) {
            const command = body.commandId ? DEFAULT_AI_COMMANDS.find(c => c.id === body.commandId) : undefined;
            if (command) return buildEnrichedPrompt(command, comment, body.customQuestion, body.documentContext);
            return buildAIPrompt(comment, body.customQuestion || body.question);
        },

        /** One comment (`commentId`) or every open comment on the note. */
        async resolve(wsId, notePath, query, body) {
            if (!notePath) return { error: 'Missing required query parameter: key' };
            const documentContent: unknown = body.documentContent;
            if (typeof documentContent !== 'string' || !documentContent.trim()) return { error: 'Missing required field: documentContent' };
            const all = await read({ wsId, key: notePath, query });
            const targets = typeof body.commentId === 'string'
                ? all.filter(c => c.id === body.commentId)
                : all.filter(c => c.status === 'open');
            if (targets.length === 0) {
                return typeof body.commentId === 'string'
                    ? { error: 'Comment not found', status: 404 }
                    : { error: 'No open comments to resolve' };
            }
            if (!bridge) return { error: 'Queue unavailable: bridge not configured', status: 503 };

            const ws = await findWorkspace(wsId);
            const prompt = buildDocumentResolvePrompt({ displayPath: notePath, documentContent, items: targets.map(noteCommentResolveItem), userContext: body.userContext });
            let taskId: string | undefined;
            try {
                taskId = enqueueCommentResolution(bridge, {
                    workspaceId: ws.id,
                    rootPath: ws.rootPath || process.cwd(),
                    prompt,
                    mode: 'ask',
                    binding: { resolveComments: { documentUri: notePath, commentIds: targets.map(c => c.id), documentContent, wsId: ws.id } },
                    skills: Array.isArray(body.skills) ? body.skills : undefined,
                    displayName: `Resolve note comments: ${notePath}`,
                });
            } catch {
                taskId = undefined;
            }
            return taskId ? { taskId, totalCount: targets.length } : { error: 'Queue unavailable: unable to enqueue resolve task', status: 503 };
        },
    };
}

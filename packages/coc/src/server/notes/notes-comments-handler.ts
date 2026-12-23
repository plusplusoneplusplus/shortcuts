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
    addNoteComment, buildCommentAskAIPrompt, mutateNoteComment, newNoteComment, NoteRequestError, prepareNoteResolve,
    readNoteComments, type TextAnchor,
} from '@plusplusoneplusplus/coc-native';
import type { MultiRepoQueueRouter } from '../queue/multi-repo-queue-router';
import { CommentRequestError, type BaseComment, type BaseReply, type CommentKindHandler, type CommentTarget } from '../comments/comment-ops';
import { startCommentResolution } from '../comments/resolve-chat';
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

    async function rootOf({ wsId, query }: Pick<CommentTarget, 'wsId' | 'query'>) {
        return noteRootRequest(dataDir, await findWorkspace(wsId), query.get('root'));
    }

    async function read(target: CommentTarget): Promise<NoteComment[]> {
        return refusalsAsRequestErrors(readNoteComments<NoteComment>(await rootOf(target), target.key));
    }

    return {
        kind: 'note',
        isValidKey: key => key.length > 0,
        read,
        mutate: async (target, id, mutation) => refusalsAsRequestErrors(mutateNoteComment<NoteComment>(await rootOf(target), target.key, id, mutation)),

        async create(wsId, notePath, query, body) {
            if (!notePath) return { error: 'Missing required query parameter: key' };
            const comment = newNoteComment<NoteComment>(body);
            if ('error' in comment) return comment;
            await refusalsAsRequestErrors(addNoteComment(await rootOf({ wsId, query }), notePath, comment));
            return { comment, key: notePath };
        },

        askAIPrompt: (comment, body) => buildCommentAskAIPrompt('document', comment, body),

        /** One comment (`commentId`) or every open comment on the note. */
        async resolve(wsId, notePath, query, body) {
            if (!notePath) return { error: 'Missing required query parameter: key' };
            const prepared = prepareNoteResolve(wsId, notePath, await read({ wsId, key: notePath, query }), body);
            if ('error' in prepared) return prepared;
            if (!bridge) return { error: 'Queue unavailable: bridge not configured', status: 503 };
            const started = startCommentResolution(bridge, { ...prepared.run, workspaceId: wsId, rootPath: (await findWorkspace(wsId)).rootPath });
            return 'error' in started ? started : { ...started, totalCount: prepared.total };
        },
    };
}

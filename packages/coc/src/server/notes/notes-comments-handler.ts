/**
 * Note comments: the `note` kind of the shared comment routes
 * (`server/comments/comment-routes.ts`). The target key is the note path; an
 * optional `root` query parameter picks a notes root (multi-root notes).
 *
 * Sidecar storage and access control are owned by
 * {@link resolveNoteSidecarPath}: notes under the managed data dir keep a
 * co-located `<path>.md.comments.json`, everything else stores its sidecar in
 * the managed area so the workspace repo stays clean. The sidecar format is in
 * `notes-comments-types.ts` (v1 threads are converted on read, v2 is written).
 */

import * as crypto from 'crypto';
import * as path from 'path';
import * as fs from 'fs';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { MultiRepoQueueRouter } from '../queue/multi-repo-queue-router';
import { readRepoPreferences } from '../preferences-handler';
import { noteCommentsFromSidecar, type NoteComment, type NoteCommentsFile } from './notes-comments-types';
import { buildDocumentResolvePrompt, enqueueCommentResolution, noteCommentResolveItem } from '../comments/comment-resolution';
import { CommentRequestError, type CommentKindHandler, type CommentTarget } from '../comments/comment-routes';
import { buildAIPrompt, buildEnrichedPrompt, DEFAULT_AI_COMMANDS } from '../tasks/comments/task-comments-ai';
import { resolveNotesRoot, isRootResolveError } from './notes-root-resolver';
import { resolveNoteSidecarPath } from './notes-sidecar-resolver';

const COMMENTS_SUFFIX = '.comments.json';

/** A comment body must carry actual text, so a scripted client cannot persist an empty comment. */
function isNonEmptyContent(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

function isTextAnchor(value: unknown): value is NoteComment['anchor'] {
    const a = value as NoteComment['anchor'] | undefined;
    return !!a && typeof a === 'object' && typeof a.quotedText === 'string'
        && typeof a.prefix === 'string' && typeof a.suffix === 'string';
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

    /** Sidecar path for a target; throws a client error when the root or note is not allowed. */
    async function sidecarPath({ wsId, key, query }: CommentTarget): Promise<string> {
        const ws = await findWorkspace(wsId);
        const prefs = readRepoPreferences(dataDir, ws.id);
        const root = resolveNotesRoot(dataDir, ws.id, ws.rootPath, query.get('root') ?? undefined, prefs.additionalNotesRoots);
        if (isRootResolveError(root)) throw new CommentRequestError(root.statusCode, root.error);
        const resolved = await resolveNoteSidecarPath({ dataDir, workspace: ws, root, notePath: key, suffix: COMMENTS_SUFFIX });
        if (typeof resolved !== 'string') throw new CommentRequestError(resolved.statusCode, resolved.error);
        return resolved;
    }

    async function read(target: CommentTarget): Promise<NoteComment[]> {
        const file = await sidecarPath(target);
        try {
            return noteCommentsFromSidecar(JSON.parse(await fs.promises.readFile(file, 'utf-8')));
        } catch (err: any) {
            if (err.code === 'ENOENT') return [];
            throw err;
        }
    }

    async function write(target: CommentTarget, comments: NoteComment[]): Promise<void> {
        const file = await sidecarPath(target);
        const data: NoteCommentsFile = { version: 2, comments };
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        await fs.promises.writeFile(file, JSON.stringify(data, null, 2), 'utf-8');
    }

    return {
        kind: 'note',
        isValidKey: key => key.length > 0,
        read,
        write,

        async create(wsId, notePath, query, body) {
            if (!notePath) return { error: 'Missing required query parameter: key' };
            if (!isTextAnchor(body.anchor)) return { error: 'Missing or invalid required field: anchor' };
            if (!isNonEmptyContent(body.comment)) return { error: 'Missing required field: comment' };
            const target = { wsId, key: notePath, query };
            const comments = await read(target);
            const now = new Date().toISOString();
            const comment: NoteComment = {
                id: crypto.randomUUID(),
                selectedText: body.anchor.quotedText,
                comment: body.comment,
                status: 'open',
                anchor: { quotedText: body.anchor.quotedText, prefix: body.anchor.prefix, suffix: body.anchor.suffix },
                createdAt: now,
                updatedAt: now,
            };
            await write(target, [...comments, comment]);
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
            if (!isNonEmptyContent(documentContent)) return { error: 'Missing required field: documentContent' };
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

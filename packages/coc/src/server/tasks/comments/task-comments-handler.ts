/**
 * Task file comments: the `file` kind of the shared comment routes
 * (`server/comments/comment-routes.ts`). The target key is the task path.
 * Comments are stored by TaskCommentsManager in the SQLite `documents`
 * table (collection `tasks-comments`, one record per sha256(filePath)).
 */

import * as path from 'path';
import type { MultiRepoQueueRouter } from '../../queue/multi-repo-queue-router';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { resolveTaskRoot } from '../task-root-resolver';
import { TaskCommentsManager } from './task-comments-manager';
import type { TaskComment, DocumentContext } from './task-comments-manager';
import { relocateCommentsIfNeeded } from './task-comments-relocation';
import { buildEnrichedPrompt, buildAIPrompt, DEFAULT_AI_COMMANDS } from './task-comments-ai';
import { buildDocumentResolvePrompt, enqueueCommentResolution, taskCommentResolveItem } from '../../comments/comment-resolution';
import type { CommentKindHandler } from '../../comments/comment-routes';

// Re-export types and classes so existing importers don't break
export type { TaskComment, TaskCommentReply, CommentAnchor, DocumentContext } from './task-comments-manager';
export { TaskCommentsManager } from './task-comments-manager';

/** Required fields for creating a comment. */
const REQUIRED_FIELDS = ['filePath', 'selection', 'selectedText', 'comment'] as const;

/** Validate that the comment body has all required fields. Returns the missing field name or null. */
function findMissingField(body: any): string | null {
    for (const field of REQUIRED_FIELDS) {
        if (body[field] === undefined || body[field] === null) {
            return field;
        }
    }
    return null;
}

/**
 * The `file` comment kind: comments on task files, keyed by task path.
 * Comments are relocated when the file changed, and Resolve with AI runs
 * in ask mode against the task file.
 */
export function createTaskCommentKind(dataDir: string, bridge: MultiRepoQueueRouter, store: ProcessStore): CommentKindHandler<TaskComment> {
    const manager = new TaskCommentsManager(store.getDatabase(), dataDir);

    async function findWorkspace(wsId: string) {
        try {
            return (await store.getWorkspaces()).find((w: any) => w.id === wsId.trim());
        } catch {
            return undefined;
        }
    }

    /** Absolute task root for a workspace (e.g. ~/.coc/repos/<repoId>/tasks). */
    async function resolveTaskRootPath(wsId: string): Promise<string | undefined> {
        const ws = await findWorkspace(wsId);
        if (!ws?.rootPath) return undefined;
        return resolveTaskRoot({ dataDir, rootPath: ws.rootPath, workspaceId: ws.id }).absolutePath;
    }

    return {
        kind: 'file',
        isValidKey: key => key.length > 0,
        read: t => manager.getComments(t.wsId, t.key),
        write: (t, comments) => manager.writeComments(t.wsId, t.key, comments),

        async list({ wsId, key: taskPath }) {
            const comments = await manager.getComments(wsId, taskPath);
            if (comments.length === 0) return comments;
            const taskRoot = await resolveTaskRootPath(wsId);
            return taskRoot ? relocateCommentsIfNeeded(manager, wsId, taskPath, comments, taskRoot) : comments;
        },

        async create(wsId, taskPath, _query, body) {
            if (!taskPath) return { error: 'Missing required query parameter: key' };
            const missing = findMissingField(body);
            if (missing) return { error: `Missing required field: ${missing}` };
            const comment = await manager.addComment(wsId, taskPath, { ...body, status: body.status || 'open' });
            return { comment, key: taskPath };
        },

        askAIPrompt(comment, body) {
            const command = body.commandId ? DEFAULT_AI_COMMANDS.find(c => c.id === body.commandId) : undefined;
            if (command) return buildEnrichedPrompt(command, comment, body.customQuestion, body.documentContext as DocumentContext | undefined);
            return buildAIPrompt(comment, body.customQuestion || body.question);
        },

        async resolve(wsId, taskPath, _query, body) {
            if (!taskPath) return { error: 'Missing required query parameter: key' };
            const documentContent: unknown = body.documentContent;
            if (!documentContent || typeof documentContent !== 'string') return { error: 'Missing required field: documentContent' };
            const all = await manager.getComments(wsId, taskPath);
            const targets = typeof body.commentId === 'string'
                ? all.filter(c => c.id === body.commentId)
                : all.filter(c => c.status === 'open');
            if (targets.length === 0) return { error: typeof body.commentId === 'string' ? 'Comment not found' : 'No open comments to resolve', status: typeof body.commentId === 'string' ? 404 : 400 };

            const taskRoot = await resolveTaskRootPath(wsId);
            const prompt = buildDocumentResolvePrompt({
                displayPath: taskPath,
                absolutePath: taskRoot ? path.join(taskRoot, taskPath) : taskPath,
                items: targets.map(taskCommentResolveItem),
                userContext: body.userContext,
            });
            const commentIds = targets.map(c => c.id);
            const rootPath = (await findWorkspace(wsId))?.rootPath || process.cwd();
            let taskId: string | undefined;
            try {
                taskId = enqueueCommentResolution(bridge, {
                    workspaceId: wsId,
                    rootPath,
                    prompt,
                    mode: 'ask',
                    files: [taskPath],
                    binding: { resolveComments: { documentUri: taskPath, commentIds, documentContent, filePath: taskPath, wsId } },
                    skills: Array.isArray(body.skills) ? body.skills : undefined,
                    displayName: `Resolve comments: ${taskPath}`,
                });
            } catch {
                taskId = undefined;
            }
            return taskId ? { taskId } : { error: 'Queue unavailable: unable to enqueue resolve task', status: 503 };
        },

        counts: wsId => manager.getCommentCounts(wsId),
    };
}

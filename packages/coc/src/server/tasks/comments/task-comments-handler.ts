/**
 * Task file comments: the `file` kind of CommentService
 * (`server/comments/comment-ops.ts`). The target key is the task path.
 * Comments are stored by TaskCommentsManager in the SQLite `documents`
 * table (collection `tasks-comments`, one record per sha256(filePath)).
 */

import * as fs from 'fs';
import * as path from 'path';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { buildCommentAskAIPrompt, enqueueCommentResolution, relocateTaskComments, resolveTaskRoot } from '@plusplusoneplusplus/coc-native';
import type { MultiRepoQueueRouter } from '../../queue/multi-repo-queue-router';
import type { CommentKindHandler } from '../../comments/comment-ops';
import { TaskCommentsManager, type TaskComment } from './task-comments-manager';

// Re-export types and classes so existing importers don't break
export type { TaskComment, TaskCommentReply, CommentAnchor } from './task-comments-manager';
export { TaskCommentsManager } from './task-comments-manager';

/**
 * The `file` comment kind: comments on task files, keyed by task path.
 * Comments are relocated when the file changed, and Resolve with AI runs
 * in ask mode against the task file.
 */
export function createTaskCommentKind(dataDir: string, bridge: MultiRepoQueueRouter, store: ProcessStore): CommentKindHandler<TaskComment> {
    const manager = new TaskCommentsManager(store.getDatabase());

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
            if (!taskRoot) return comments;
            let content: string;
            try {
                content = await fs.promises.readFile(path.join(taskRoot, taskPath), 'utf8');
            } catch {
                return comments;
            }
            const moved = relocateTaskComments(content, comments);
            if (moved) await manager.writeComments(wsId, taskPath, moved);
            return moved ?? comments;
        },

        create: async (wsId, taskPath, _query, body) => manager.store.create(wsId, taskPath, body),

        askAIPrompt: (comment, body) => buildCommentAskAIPrompt('document', comment, body),

        /** One comment (`commentId`, any status) or every open one on the file. */
        async resolve(wsId, taskPath, _query, body) {
            const taskRoot = taskPath ? await resolveTaskRootPath(wsId) : undefined;
            const prepared = manager.store.prepareResolve(wsId, taskPath, body, taskRoot && path.join(taskRoot, taskPath!));
            if ('error' in prepared) return prepared;
            const rootPath = (await findWorkspace(wsId))?.rootPath || process.cwd();
            try {
                return { taskId: enqueueCommentResolution(bridge, { ...prepared.run, workspaceId: wsId, rootPath }) };
            } catch {
                return { error: 'Queue unavailable: unable to enqueue resolve task', status: 503 };
            }
        },

        counts: wsId => manager.getCommentCounts(wsId),
    };
}

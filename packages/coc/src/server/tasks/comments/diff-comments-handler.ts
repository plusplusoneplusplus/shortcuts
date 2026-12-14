/**
 * Diff comments: the `diff` kind of the shared comment routes
 * (`server/comments/comment-routes.ts`). The target key is the diff storage
 * key, sha256 of the diff context (see `hashDiffContext`).
 */

import type { DiffComment } from '@plusplusoneplusplus/coc-shared';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { ProcessWebSocketServer } from '../../streaming/websocket';
import type { MultiRepoQueueRouter } from '../../queue/multi-repo-queue-router';
import { DiffCommentsManager, isValidStorageKey, isValidContext } from './diff-comments-manager';
import { buildDiffEnrichedPrompt, buildDiffAIPrompt, DEFAULT_AI_COMMANDS } from './diff-comments-ai';
import { buildDiffResolvePrompt, diffCommentResolveItem, enqueueCommentResolution } from '../../comments/comment-resolution';
import type { CommentKindHandler } from '../../comments/comment-routes';

// Re-export types and classes so existing importers don't break
export type { DiffCommentReply } from './diff-comments-manager';
export { DiffCommentsManager, hashDiffContext } from './diff-comments-manager';

/** Comma-separated query list, or undefined when absent or empty. */
function listParam(query: URLSearchParams, name: string): string[] | undefined {
    const values = (query.get(name) ?? '').split(',').map(s => s.trim()).filter(Boolean);
    return values.length > 0 ? values : undefined;
}

/**
 * The `diff` comment kind: comments on a file of a diff between two refs.
 * Changes are broadcast as `diff-comment-updated`; Resolve with AI runs in
 * autopilot over every file of the selection (a commit range, one file, or
 * one comment).
 */
export function createDiffCommentKind(dataDir: string, bridge: MultiRepoQueueRouter, store: ProcessStore, getWsServer?: () => ProcessWebSocketServer | undefined): CommentKindHandler<DiffComment> {
    const manager = new DiffCommentsManager(store.getDatabase(), dataDir);

    async function resolveWorkspaceRootPath(wsId: string): Promise<string | undefined> {
        try {
            return (await store.getWorkspaces()).find((w: any) => w.id === wsId.trim())?.rootPath;
        } catch {
            return undefined;
        }
    }

    return {
        kind: 'diff',
        isValidKey: isValidStorageKey,
        read: t => manager.getComments(t.wsId, t.key),
        write: (t, comments) => manager.writeComments(t.wsId, t.key, comments),

        async listAll(wsId, query) {
            const oldRef = query.get('oldRef');
            const newRef = query.get('newRef');
            return (await manager.listAllComments(wsId)).filter(c =>
                (!oldRef || !newRef || c.context.oldRef === oldRef) && (!newRef || c.context.newRef === newRef));
        },

        keyOf: c => manager.hashContext(c.context),

        async create(wsId, _key, _query, body) {
            if (!isValidContext(body.context)) return { error: 'Missing or invalid required field: context' };
            // A file-level comment covers the whole file: no selection, no selected text.
            const fileLevel = body.scope === 'file';
            if (body.scope !== undefined && !fileLevel) return { error: 'Invalid field: scope' };
            if (fileLevel && body.selection != null) return { error: 'File-level comments have no selection' };
            if (!fileLevel && body.selection == null) return { error: 'Missing required field: selection' };
            if (!fileLevel && body.selectedText == null) return { error: 'Missing required field: selectedText' };
            if (body.comment == null) return { error: 'Missing required field: comment' };
            const comment = await manager.addComment(wsId, body.context, {
                context: body.context,
                ...(fileLevel ? { scope: 'file' as const, selectedText: '' } : { selection: body.selection, selectedText: body.selectedText }),
                comment: body.comment,
                status: body.status || 'open',
                author: body.author,
                tags: body.tags,
                replies: body.replies,
                aiResponse: body.aiResponse,
            });
            return { comment, key: manager.hashContext(body.context) };
        },

        askAIPrompt(comment, body) {
            const command = body.commandId ? DEFAULT_AI_COMMANDS.find(c => c.id === body.commandId) : undefined;
            if (command) return buildDiffEnrichedPrompt(command, comment, body.customQuestion);
            return buildDiffAIPrompt(comment, body.customQuestion || body.question);
        },

        /**
         * Modes: one comment (`commentId`, any status), one file (`filePath`),
         * or the whole `oldRef..newRef` range; the last two take open comments.
         */
        async resolve(wsId, _key, _query, body) {
            const { oldRef, newRef, filePath, commentId, userContext } = body;
            if (!oldRef || !newRef) return { error: 'Missing required fields: oldRef, newRef' };

            const all = await manager.listAllComments(wsId);
            const targets = commentId
                ? all.filter(c => c.id === commentId)
                : all.filter(c => c.status === 'open'
                    && c.context.oldRef === oldRef && c.context.newRef === newRef
                    && (!filePath || c.context.filePath === filePath));
            if (targets.length === 0) return { error: 'No open comments found' };

            const files = new Map<string, { storageKey: string; filePath: string; comments: DiffComment[] }>();
            for (const comment of targets) {
                const storageKey = manager.hashContext(comment.context);
                const file = files.get(storageKey) ?? { storageKey, filePath: comment.context.filePath, comments: [] };
                file.comments.push(comment);
                files.set(storageKey, file);
            }
            const prompt = buildDiffResolvePrompt({
                files: [...files.values()].map(f => ({ filePath: f.filePath, items: f.comments.filter(c => c.status === 'open').map(diffCommentResolveItem) })),
                oldRef, newRef, userContext,
            });
            if (!prompt) return { error: 'No open comments found' };

            const bindingFiles = [...files.values()].map(f => ({ storageKey: f.storageKey, commentIds: f.comments.map(c => c.id), filePath: f.filePath }));
            let taskId: string | undefined;
            try {
                taskId = enqueueCommentResolution(bridge, {
                    workspaceId: wsId,
                    rootPath: await resolveWorkspaceRootPath(wsId) || process.cwd(),
                    prompt,
                    mode: 'autopilot',
                    files: bindingFiles.map(f => f.filePath),
                    binding: { resolveDiffCommentsMulti: { files: bindingFiles, wsId, oldRef, newRef } },
                    skills: Array.isArray(body.skills) ? body.skills : undefined,
                    displayName: bindingFiles.length === 1
                        ? `Resolve diff comments: ${bindingFiles[0].filePath}`
                        : `Resolve diff comments: ${bindingFiles.length} files (${oldRef}..${newRef})`,
                });
            } catch {
                taskId = undefined;
            }
            return taskId ? { taskId, totalCount: targets.length } : { error: 'Queue unavailable: unable to enqueue resolve task', status: 503 };
        },

        counts: (wsId, query) => manager.getCommentCounts(wsId, {
            oldRef: query.get('oldRef') ?? undefined,
            newRef: query.get('newRef') ?? undefined,
            statuses: listParam(query, 'status'),
        }),

        totals: (wsId, query) => manager.getCommentTotals(wsId, listParam(query, 'commits') ?? [], { statuses: listParam(query, 'status') }),

        onChange({ wsId, key: storageKey }, change) {
            getWsServer?.()?.broadcastProcessEvent({
                type: 'diff-comment-updated',
                action: change.action,
                workspaceId: wsId,
                storageKey,
                ...(change.action === 'deleted' ? { commentId: change.commentId } : { comment: change.comment }),
            });
        },
    };
}

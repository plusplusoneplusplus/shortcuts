/**
 * Diff comments: the `diff` kind of CommentService
 * (`server/comments/comment-ops.ts`). The target key is the diff storage
 * key, sha256 of the diff context (see `hashDiffContext`).
 */

import type { DiffComment } from '@plusplusoneplusplus/coc-shared';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { buildCommentAskAIPrompt, enqueueCommentResolution, isValidDiffCommentKey } from '@plusplusoneplusplus/coc-native';
import type { ProcessWebSocketServer } from '../../streaming/websocket';
import type { MultiRepoQueueRouter } from '../../queue/multi-repo-queue-router';
import type { CommentChange, CommentKindHandler } from '../../comments/comment-ops';
import { DiffCommentsManager } from './diff-comments-manager';

// Re-exported so existing importers don't break
export { DiffCommentsManager, hashDiffContext } from './diff-comments-manager';

/** Comma-separated query list, or undefined when absent or empty. */
function listParam(query: URLSearchParams, name: string): string[] | undefined {
    const values = (query.get(name) ?? '').split(',').map(s => s.trim()).filter(Boolean);
    return values.length > 0 ? values : undefined;
}

/** Tell the open pages about a changed diff comment. */
export function broadcastDiffCommentChange(
    wsServer: Pick<ProcessWebSocketServer, 'broadcastProcessEvent'> | undefined,
    workspaceId: string,
    storageKey: string,
    change: CommentChange<DiffComment>,
): void {
    wsServer?.broadcastProcessEvent({
        type: 'diff-comment-updated',
        action: change.action,
        workspaceId,
        storageKey,
        ...(change.action === 'deleted' ? { commentId: change.commentId } : { comment: change.comment }),
    });
}

/**
 * The `diff` comment kind: comments on a file of a diff between two refs.
 * Changes are broadcast as `diff-comment-updated`; Resolve with AI runs in
 * autopilot over every file of the selection (a commit range, one file, or
 * one comment).
 */
export function createDiffCommentKind(bridge: MultiRepoQueueRouter, store: ProcessStore, getWsServer?: () => ProcessWebSocketServer | undefined): CommentKindHandler<DiffComment> {
    const manager = new DiffCommentsManager(store.getDatabase());

    async function resolveWorkspaceRootPath(wsId: string): Promise<string | undefined> {
        try {
            return (await store.getWorkspaces()).find((w: any) => w.id === wsId.trim())?.rootPath;
        } catch {
            return undefined;
        }
    }

    return {
        kind: 'diff',
        isValidKey: isValidDiffCommentKey,
        read: t => manager.getComments(t.wsId, t.key),
        mutate: async (t, id, mutation) => manager.store.mutate(t.wsId, t.key, id, mutation),

        listAll: (wsId, query) => manager.listAllComments(wsId, query.get('oldRef') ?? undefined, query.get('newRef') ?? undefined),

        keyOf: c => manager.hashContext(c.context),

        create: async (wsId, _key, _query, body) => manager.store.create(wsId, undefined, body),

        askAIPrompt: (comment, body) => buildCommentAskAIPrompt('diff', comment, body),

        /**
         * Modes: one comment (`commentId`, any status), one file (`filePath`),
         * or the whole `oldRef..newRef` range; the last two take open comments.
         */
        async resolve(wsId, _key, _query, body) {
            const prepared = manager.store.prepareResolve(wsId, undefined, body);
            if ('error' in prepared) return prepared;
            const rootPath = await resolveWorkspaceRootPath(wsId) || process.cwd();
            try {
                return { taskId: enqueueCommentResolution(bridge, { ...prepared.run, workspaceId: wsId, rootPath }), totalCount: prepared.total };
            } catch {
                return { error: 'Queue unavailable: unable to enqueue resolve task', status: 503 };
            }
        },

        counts: (wsId, query) => manager.getCommentCounts(wsId, {
            oldRef: query.get('oldRef') ?? undefined,
            newRef: query.get('newRef') ?? undefined,
            statuses: listParam(query, 'status'),
        }),

        totals: (wsId, query) => manager.getCommentTotals(wsId, listParam(query, 'commits') ?? [], { statuses: listParam(query, 'status') }),

        onChange: ({ wsId, key }, change) => broadcastDiffCommentChange(getWsServer?.(), wsId, key, change),
    };
}

/**
 * diffCommentApi — shared, pure (non-React) API utilities for diff comments.
 *
 * Extracted from useDiffComments so that hooks operating over multiple contexts
 * (e.g. useAllCommitComments) can derive storage keys and call the REST API
 * without depending on a single DiffCommentContext at hook construction time.
 */

import type { CocClient } from '@plusplusoneplusplus/coc-client';
import type { DiffComment, DiffCommentContext } from '../../comments/diff-comment-types';
import type { UpdateDiffCommentRequest } from '../features/git/hooks/useDiffComments';
import { getCocClientForWorkspace } from '../repos/cloneRegistry';
import { commentsApi } from '../api/comments';

// ============================================================================
// Storage key
// ============================================================================

/**
 * Compute SHA-256 storage key for a diff context.
 * Mirrors DiffCommentsManager.hashContext on the server:
 *   working-tree → sha256(repositoryId + filePath + 'working-tree')
 *   normal diff  → sha256(repositoryId + oldRef + newRef + filePath)
 */
export async function computeStorageKey(ctx: DiffCommentContext): Promise<string> {
    const input =
        ctx.newRef === 'working-tree'
            ? ctx.repositoryId + ctx.filePath + 'working-tree'
            : ctx.repositoryId + ctx.oldRef + ctx.newRef + ctx.filePath;
    const data = new TextEncoder().encode(input);
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(hashBuffer))
        .map(b => b.toString(16).padStart(2, '0'))
        .join('');
}

// ============================================================================
// Fetch helpers
// ============================================================================

/**
 * LIST the diff comments stored for a ref range (`oldRef`..`newRef`).
 *
 * Routed to the workspace's clone (AC-07) like the writes below. This one is
 * load-bearing: the list route does not resolve the workspace, so a remote
 * clone's id answers 200 with an EMPTY list on the local server instead of
 * failing — the UI would silently show "no comments".
 */
export async function listDiffCommentsForRange(
    wsId: string,
    oldRef: string,
    newRef: string,
    client?: CocClient,
): Promise<DiffComment[]> {
    return await commentsApi(client ?? getCocClientForWorkspace(wsId)).listAll(wsId, 'diff', { oldRef, newRef }) as DiffComment[];
}

export async function patchDiffComment(
    wsId: string,
    storageKey: string,
    id: string,
    updates: UpdateDiffCommentRequest,
    client?: CocClient,
): Promise<DiffComment> {
    // Route to the workspace's clone (AC-07): remote clones hit their own server,
    // local/unknown ids resolve to the default origin (unchanged).
    return await commentsApi(client ?? getCocClientForWorkspace(wsId)).update(wsId, 'diff', storageKey, id, updates) as DiffComment;
}

export async function deleteDiffCommentById(
    wsId: string,
    storageKey: string,
    id: string,
    client?: CocClient,
): Promise<void> {
    await commentsApi(client ?? getCocClientForWorkspace(wsId)).delete(wsId, 'diff', storageKey, id);
}

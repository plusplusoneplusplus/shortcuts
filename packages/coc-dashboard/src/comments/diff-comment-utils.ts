/** Browser-compatible helpers for diff comments. */

import { sha256Hex } from '@plusplusoneplusplus/coc-shared/git/sha256';

/**
 * Compute the SHA-256 storage key for a diff context.
 *
 * Mirrors DiffCommentsManager.hashContext on the server:
 *   working-tree → sha256(repositoryId + filePath + 'working-tree')
 *   normal diff  → sha256(repositoryId + oldRef + newRef + filePath)
 */
export async function computeDiffCommentKey(
    repositoryId: string,
    oldRef: string,
    newRef: string,
    filePath: string,
): Promise<string> {
    const input = newRef === 'working-tree'
        ? repositoryId + filePath + 'working-tree'
        : repositoryId + oldRef + newRef + filePath;
    // Not crypto.subtle: it is missing on plain-http pages that are not localhost.
    return sha256Hex(input);
}

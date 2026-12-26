/** Commit diff cache helper for the DiffSource cache (`../diff/diffSource`). */

import { evictDiffCache } from '../diff/diffSource';

/** Evict every cached diff of a commit (after a refresh may have rewritten it). */
export function clearCacheForHash(hash: string): void {
    evictDiffCache(`commit:${hash}`);
}

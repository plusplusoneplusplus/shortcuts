/**
 * Commit diff cache helpers. Whole-commit diffs are split per file and primed
 * into the DiffSource cache (`../diff/diffSource`), so opening one file of a
 * commit whose whole diff is already loaded needs no request.
 */

import { evictDiffCache, primeDiffCache } from '../diff/diffSource';

/**
 * Split a full unified diff into per-file sections and return
 * `[filePath, sectionText]` pairs.
 */
export function splitDiffByFile(fullDiff: string): Array<[string, string]> {
    const results: Array<[string, string]> = [];
    // Split on the `diff --git` boundary (keep the marker with each section).
    const sections = fullDiff.split(/\n(?=diff --git )/);
    for (const section of sections) {
        const trimmed = section.trimStart();
        if (!trimmed.startsWith('diff --git ')) continue;
        // Extract path from "diff --git a/foo b/bar"
        const headerLine = trimmed.slice(0, trimmed.indexOf('\n'));
        const bIdx = headerLine.indexOf(' b/');
        if (bIdx === -1) continue;
        const filePath = headerLine.slice(bIdx + 3);
        results.push([filePath, trimmed]);
    }
    return results;
}

/** Prime the commit DiffSource's per-file cache with sections of a whole-commit diff. */
export function prePopulatePerFileCache(fullDiff: string, workspaceId: string, hash: string): void {
    for (const [filePath, section] of splitDiffByFile(fullDiff)) {
        primeDiffCache(workspaceId, `commit:${hash}`, filePath, { diff: section, truncated: false, totalLines: 0 });
    }
}

/** Evict every cached diff of a commit (after a refresh may have rewritten it). */
export function clearCacheForHash(hash: string): void {
    evictDiffCache(`commit:${hash}`);
}

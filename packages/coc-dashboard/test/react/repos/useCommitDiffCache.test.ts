/** clearCacheForHash drops the cached diffs of one commit. */

import { describe, it, expect, beforeEach } from 'vitest';
import { clearCacheForHash } from '../../../src/react/features/git/hooks/useCommitDiffCache';
import { clearDiffFetchCache, peekDiffCache, primeDiffCache } from '../../../src/react/features/git/diff/diffSource';

beforeEach(() => {
    clearDiffFetchCache();
});

describe('clearCacheForHash', () => {
    it('evicts every file of that commit and nothing else', () => {
        for (const commit of ['abc123', 'def456']) {
            for (const file of ['src/foo.ts', 'src/bar.ts']) {
                primeDiffCache('ws1', `commit:${commit}`, file, { diff: `diff --git a/${file} b/${file}` });
            }
        }
        clearCacheForHash('abc123');
        expect(peekDiffCache('ws1', 'commit:abc123', 'src/foo.ts')).toBeUndefined();
        expect(peekDiffCache('ws1', 'commit:abc123', 'src/bar.ts')).toBeUndefined();
        expect(peekDiffCache('ws1', 'commit:def456', 'src/foo.ts')).toBeDefined();
    });
});

/**
 * Tests for useCommitDiffCache — splitting whole-commit diffs and priming the
 * commit DiffSource's per-file cache.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import {
    splitDiffByFile,
    prePopulatePerFileCache,
    clearCacheForHash,
} from '../../../src/react/features/git/hooks/useCommitDiffCache';
import { clearDiffFetchCache, peekDiffCache } from '../../../src/react/features/git/diff/diffSource';

beforeEach(() => {
    clearDiffFetchCache();
});

const FULL_DIFF = [
    'diff --git a/src/foo.ts b/src/foo.ts',
    'index 1234567..abcdefg 100644',
    '--- a/src/foo.ts',
    '+++ b/src/foo.ts',
    '@@ -1,3 +1,4 @@',
    ' line1',
    '+added',
    ' line2',
    '',
    'diff --git a/src/bar.ts b/src/bar.ts',
    'index 2345678..bcdefga 100644',
    '--- a/src/bar.ts',
    '+++ b/src/bar.ts',
    '@@ -10,2 +10,3 @@',
    ' old',
    '+new',
].join('\n');

describe('splitDiffByFile', () => {
    it('splits a multi-file diff into per-file sections', () => {
        const result = splitDiffByFile(FULL_DIFF);
        expect(result).toHaveLength(2);
        expect(result[0][0]).toBe('src/foo.ts');
        expect(result[1][0]).toBe('src/bar.ts');
    });

    it('each section starts with diff --git', () => {
        const result = splitDiffByFile(FULL_DIFF);
        for (const [, section] of result) {
            expect(section.startsWith('diff --git ')).toBe(true);
        }
    });

    it('returns empty array for empty string', () => {
        expect(splitDiffByFile('')).toEqual([]);
    });

    it('returns empty array for non-diff content', () => {
        expect(splitDiffByFile('some random text')).toEqual([]);
    });

    it('handles single-file diff', () => {
        const singleFile = [
            'diff --git a/readme.md b/readme.md',
            '--- a/readme.md',
            '+++ b/readme.md',
            '@@ -1 +1 @@',
            '-old',
            '+new',
        ].join('\n');
        const result = splitDiffByFile(singleFile);
        expect(result).toHaveLength(1);
        expect(result[0][0]).toBe('readme.md');
    });

    it('handles file paths with spaces', () => {
        const diffWithSpaces = [
            'diff --git a/my folder/file name.ts b/my folder/file name.ts',
            '--- a/my folder/file name.ts',
            '+++ b/my folder/file name.ts',
            '@@ -1 +1 @@',
            '-old',
            '+new',
        ].join('\n');
        const result = splitDiffByFile(diffWithSpaces);
        expect(result).toHaveLength(1);
        expect(result[0][0]).toBe('my folder/file name.ts');
    });
});

describe('prePopulatePerFileCache', () => {
    it('primes one commit DiffSource entry per file with its own section', () => {
        prePopulatePerFileCache(FULL_DIFF, 'ws1', 'abc123');
        const foo = peekDiffCache('ws1', 'commit:abc123', 'src/foo.ts');
        expect(foo?.diff.startsWith('diff --git a/src/foo.ts b/src/foo.ts')).toBe(true);
        expect(foo?.diff).not.toContain('src/bar.ts');
        expect(peekDiffCache('ws1', 'commit:abc123', 'src/bar.ts')?.diff).toContain('src/bar.ts');
        expect(peekDiffCache('ws1', 'commit:other', 'src/foo.ts')).toBeUndefined();
    });

    it('does not overwrite an entry already cached', () => {
        prePopulatePerFileCache(FULL_DIFF, 'ws1', 'abc123');
        const first = peekDiffCache('ws1', 'commit:abc123', 'src/foo.ts');
        prePopulatePerFileCache(FULL_DIFF, 'ws1', 'abc123');
        expect(peekDiffCache('ws1', 'commit:abc123', 'src/foo.ts')).toBe(first);
    });

    it('handles an empty diff', () => {
        prePopulatePerFileCache('', 'ws1', 'abc123');
        expect(peekDiffCache('ws1', 'commit:abc123', 'src/foo.ts')).toBeUndefined();
    });
});

describe('clearCacheForHash', () => {
    it('evicts every file of that commit and nothing else', () => {
        prePopulatePerFileCache(FULL_DIFF, 'ws1', 'abc123');
        prePopulatePerFileCache(FULL_DIFF, 'ws1', 'def456');
        clearCacheForHash('abc123');
        expect(peekDiffCache('ws1', 'commit:abc123', 'src/foo.ts')).toBeUndefined();
        expect(peekDiffCache('ws1', 'commit:def456', 'src/foo.ts')).toBeDefined();
    });
});

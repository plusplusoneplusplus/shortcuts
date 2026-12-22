/**
 * Tests for useBranchRangeCache — module-level branch range caching per
 * workspace and comparison base mode.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import {
    getBranchRangeCache,
    setBranchRangeCache,
    clearBranchRangeCache,
    _clearBranchRangeCache,
    _getBranchRangeCacheSize,
} from '../../../src/react/features/git/hooks/useBranchRangeCache';
import type { CachedBranchRange } from '../../../src/react/features/git/hooks/useBranchRangeCache';

const SAMPLE_CACHE: CachedBranchRange = {
    data: {
        baseRef: 'origin/main',
        headRef: 'feature-branch',
        commitCount: 3,
        additions: 42,
        deletions: 10,
        mergeBase: 'abc123',
        branchName: 'feature-branch',
        fileCount: 5,
    },
    files: [{ path: 'src/foo.ts', additions: 20, deletions: 5 }],
    ahead: 3,
    behind: 1,
    branchName: 'feature-branch',
    onDefaultBranch: false,
};

const DEFAULT_BRANCH_CACHE: CachedBranchRange = {
    data: null,
    files: [],
    ahead: 0,
    behind: 0,
    branchName: 'main',
    onDefaultBranch: true,
};

beforeEach(() => {
    _clearBranchRangeCache();
});

describe('getBranchRangeCache', () => {
    it('returns undefined for unknown workspace', () => {
        expect(getBranchRangeCache('unknown-ws')).toBeUndefined();
    });

    it('returns cached value after set', () => {
        setBranchRangeCache('ws1', SAMPLE_CACHE);
        expect(getBranchRangeCache('ws1')).toBe(SAMPLE_CACHE);
    });
});

describe('per base mode keying', () => {
    it('keeps default-branch and upstream entries apart', () => {
        setBranchRangeCache('ws1', SAMPLE_CACHE, 'default-branch');
        setBranchRangeCache('ws1', DEFAULT_BRANCH_CACHE, 'upstream');
        expect(getBranchRangeCache('ws1', 'default-branch')).toBe(SAMPLE_CACHE);
        expect(getBranchRangeCache('ws1', 'upstream')).toBe(DEFAULT_BRANCH_CACHE);
        expect(_getBranchRangeCacheSize()).toBe(2);
    });

    it('defaults to default-branch when the mode is omitted', () => {
        setBranchRangeCache('ws1', SAMPLE_CACHE);
        expect(getBranchRangeCache('ws1', 'default-branch')).toBe(SAMPLE_CACHE);
        expect(getBranchRangeCache('ws1', 'upstream')).toBeUndefined();
    });

    it('does not serve one mode\'s data for the other', () => {
        setBranchRangeCache('ws1', SAMPLE_CACHE, 'upstream');
        expect(getBranchRangeCache('ws1')).toBeUndefined();
    });
});

describe('setBranchRangeCache', () => {
    it('stores separate entries per workspace', () => {
        setBranchRangeCache('ws1', SAMPLE_CACHE);
        setBranchRangeCache('ws2', DEFAULT_BRANCH_CACHE);
        expect(getBranchRangeCache('ws1')).toBe(SAMPLE_CACHE);
        expect(getBranchRangeCache('ws2')).toBe(DEFAULT_BRANCH_CACHE);
        expect(_getBranchRangeCacheSize()).toBe(2);
    });

    it('overwrites existing entry for same workspace', () => {
        setBranchRangeCache('ws1', SAMPLE_CACHE);
        setBranchRangeCache('ws1', DEFAULT_BRANCH_CACHE);
        expect(getBranchRangeCache('ws1')).toBe(DEFAULT_BRANCH_CACHE);
        expect(_getBranchRangeCacheSize()).toBe(1);
    });
});

describe('clearBranchRangeCache', () => {
    it('drops every base mode for the workspace', () => {
        setBranchRangeCache('ws1', SAMPLE_CACHE, 'default-branch');
        setBranchRangeCache('ws1', DEFAULT_BRANCH_CACHE, 'upstream');
        setBranchRangeCache('ws2', SAMPLE_CACHE, 'upstream');
        clearBranchRangeCache('ws1');
        expect(getBranchRangeCache('ws1', 'default-branch')).toBeUndefined();
        expect(getBranchRangeCache('ws1', 'upstream')).toBeUndefined();
        expect(getBranchRangeCache('ws2', 'upstream')).toBe(SAMPLE_CACHE);
    });

    it('removes only the specified workspace entry', () => {
        setBranchRangeCache('ws1', SAMPLE_CACHE);
        setBranchRangeCache('ws2', DEFAULT_BRANCH_CACHE);
        clearBranchRangeCache('ws1');
        expect(getBranchRangeCache('ws1')).toBeUndefined();
        expect(getBranchRangeCache('ws2')).toBe(DEFAULT_BRANCH_CACHE);
    });

    it('is a no-op for unknown workspace', () => {
        setBranchRangeCache('ws1', SAMPLE_CACHE);
        clearBranchRangeCache('unknown');
        expect(_getBranchRangeCacheSize()).toBe(1);
    });
});

describe('_clearBranchRangeCache', () => {
    it('empties the entire cache', () => {
        setBranchRangeCache('ws1', SAMPLE_CACHE);
        setBranchRangeCache('ws2', DEFAULT_BRANCH_CACHE);
        _clearBranchRangeCache();
        expect(_getBranchRangeCacheSize()).toBe(0);
    });
});

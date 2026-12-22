/**
 * Tests for the PR review-progress store (AC-04).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import {
    ReviewProgressStore,
    validateReviewProgressInput,
    MAX_FILES_PER_SET,
    emptyReviewProgress,
} from '../../src/server/repos/review-progress-store';

describe('ReviewProgressStore', () => {
    let db: SqliteProcessStore;
    let store: ReviewProgressStore;
    beforeEach(() => {
        db = new SqliteProcessStore({ dbPath: ':memory:' });
        store = new ReviewProgressStore(db.getDatabase());
    });
    afterEach(() => {
        db.close();
    });

    it('persists and re-reads a record', () => {
        store.write('ws', 'repo', '1', {
            headSha: 'sha-aaa',
            reviewedFiles: ['src/a.ts'],
            visitedFiles: ['src/a.ts', 'src/b.ts'],
            lastSelectedFile: 'src/a.ts',
        });

        const read = store.read('ws', 'repo', '1', 'sha-aaa');
        expect(read.reviewedFiles).toEqual(['src/a.ts']);
        expect(read.visitedFiles).toEqual(['src/a.ts', 'src/b.ts']);
        expect(read.lastSelectedFile).toBe('src/a.ts');
        expect(read.headSha).toBe('sha-aaa');
        expect(read.repoId).toBe('repo');
        expect(read.prId).toBe('1');
        expect(typeof read.updatedAt).toBe('string');
    });

    it('returns empty record when nothing is stored', () => {
        const read = store.read('ws', 'repo', '1', 'sha-aaa');
        expect(read.reviewedFiles).toEqual([]);
        expect(read.visitedFiles).toEqual([]);
        expect(read.lastSelectedFile).toBeNull();
        expect(read.headSha).toBe('sha-aaa');
    });

    it('stale-head reset: returns empty record when stored headSha differs', () => {
        store.write('ws', 'repo', '1', {
            headSha: 'sha-old',
            reviewedFiles: ['src/a.ts'],
            visitedFiles: ['src/a.ts'],
            lastSelectedFile: 'src/a.ts',
        });
        const read = store.read('ws', 'repo', '1', 'sha-new');
        expect(read.reviewedFiles).toEqual([]);
        expect(read.visitedFiles).toEqual([]);
        expect(read.lastSelectedFile).toBeNull();
        expect(read.headSha).toBe('sha-new');
    });

    it('multi-repo separation: writing one workspace does not affect another', () => {
        store.write('ws-a', 'repo', '1', {
            headSha: 'sha',
            reviewedFiles: ['a.ts'],
            visitedFiles: ['a.ts'],
            lastSelectedFile: null,
        });
        const otherWs = store.read('ws-b', 'repo', '1', 'sha');
        expect(otherWs.reviewedFiles).toEqual([]);
        const otherRepo = store.read('ws-a', 'other-repo', '1', 'sha');
        expect(otherRepo.reviewedFiles).toEqual([]);
        const sameKey = store.read('ws-a', 'repo', '1', 'sha');
        expect(sameKey.reviewedFiles).toEqual(['a.ts']);
    });

    it('write deduplicates and clamps file lists', () => {
        const dupes = ['a.ts', 'a.ts', 'b.ts'];
        const out = store.write('ws', 'repo', '1', {
            headSha: 'sha',
            reviewedFiles: dupes,
            visitedFiles: dupes,
            lastSelectedFile: null,
        });
        expect(out.reviewedFiles).toEqual(['a.ts', 'b.ts']);
        expect(out.visitedFiles).toEqual(['a.ts', 'b.ts']);
    });

    it('write enforces MAX_FILES_PER_SET upper bound', () => {
        const huge: string[] = [];
        for (let i = 0; i < MAX_FILES_PER_SET + 50; i++) huge.push(`f${i}.ts`);
        const out = store.write('ws', 'repo', '1', {
            headSha: 'sha',
            reviewedFiles: huge,
            visitedFiles: [],
            lastSelectedFile: null,
        });
        expect(out.reviewedFiles).toHaveLength(MAX_FILES_PER_SET);
    });

    it('overwrite replaces previous content', () => {
        store.write('ws', 'repo', '1', {
            headSha: 'sha', reviewedFiles: ['a.ts'], visitedFiles: ['a.ts'], lastSelectedFile: 'a.ts',
        });
        store.write('ws', 'repo', '1', {
            headSha: 'sha', reviewedFiles: ['b.ts'], visitedFiles: ['b.ts'], lastSelectedFile: 'b.ts',
        });
        const read = store.read('ws', 'repo', '1', 'sha');
        expect(read.reviewedFiles).toEqual(['b.ts']);
        expect(read.visitedFiles).toEqual(['b.ts']);
        expect(read.lastSelectedFile).toBe('b.ts');
    });
});

describe('emptyReviewProgress', () => {
    it('returns a zero-state record with the requested keys', () => {
        const r = emptyReviewProgress('repo', '1', 'sha');
        expect(r).toEqual({
            repoId: 'repo',
            prId: '1',
            headSha: 'sha',
            reviewedFiles: [],
            visitedFiles: [],
            lastSelectedFile: null,
            updatedAt: new Date(0).toISOString(),
        });
    });
});

describe('validateReviewProgressInput', () => {
    it('rejects non-object input', () => {
        expect(validateReviewProgressInput(null).ok).toBe(false);
        expect(validateReviewProgressInput(42).ok).toBe(false);
        expect(validateReviewProgressInput('string').ok).toBe(false);
    });

    it('requires a non-empty headSha string', () => {
        const v = validateReviewProgressInput({});
        expect(v.ok).toBe(false);
        if (!v.ok) expect(v.error).toMatch(/headSha/);
    });

    it('rejects non-string array entries in reviewedFiles', () => {
        const v = validateReviewProgressInput({ headSha: 'sha', reviewedFiles: ['ok', 42] });
        expect(v.ok).toBe(false);
    });

    it('rejects non-string array entries in visitedFiles', () => {
        const v = validateReviewProgressInput({ headSha: 'sha', visitedFiles: [{}] });
        expect(v.ok).toBe(false);
    });

    it('rejects non-string non-null lastSelectedFile', () => {
        const v = validateReviewProgressInput({ headSha: 'sha', lastSelectedFile: 42 });
        expect(v.ok).toBe(false);
    });

    it('defaults missing arrays to empty', () => {
        const v = validateReviewProgressInput({ headSha: 'sha' });
        expect(v.ok).toBe(true);
        if (v.ok) {
            expect(v.record.reviewedFiles).toEqual([]);
            expect(v.record.visitedFiles).toEqual([]);
            expect(v.record.lastSelectedFile).toBeNull();
        }
    });

    it('accepts well-formed input and trims headSha', () => {
        const v = validateReviewProgressInput({
            headSha: '  sha  ',
            reviewedFiles: ['a.ts'],
            visitedFiles: ['a.ts', 'b.ts'],
            lastSelectedFile: 'a.ts',
        });
        expect(v.ok).toBe(true);
        if (v.ok) {
            expect(v.record.headSha).toBe('sha');
            expect(v.record.reviewedFiles).toEqual(['a.ts']);
            expect(v.record.lastSelectedFile).toBe('a.ts');
        }
    });
});

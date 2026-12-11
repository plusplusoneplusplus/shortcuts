/**
 * Tests for the PR review-progress store (AC-04).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import {
    legacyReviewProgressPaths,
    ReviewProgressStore,
    validateReviewProgressInput,
    MAX_FILES_PER_SET,
    emptyReviewProgress,
} from '../../src/server/repos/review-progress-store';

function makeTempDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'review-progress-store-test-'));
}

describe('legacyReviewProgressPaths', () => {
    it('places files under <dataDir>/repos/<workspaceId>/review-progress', () => {
        const paths = legacyReviewProgressPaths('/data', 'ws1', 'repo', '42');
        expect(paths.dir).toBe(path.join('/data', 'repos', 'ws1', 'review-progress'));
        expect(paths.filePath.endsWith('repo_42.json')).toBe(true);
    });

    it('sanitizes filesystem-unsafe characters in repo and pr keys', () => {
        const paths = legacyReviewProgressPaths('/data', 'ws1', 'org/repo', 'pr:99');
        const filename = path.basename(paths.filePath);
        expect(filename).not.toContain('/');
        expect(filename).not.toContain(':');
        expect(filename).toBe('org_repo_pr_99.json');
    });

    it('keys by (workspaceId, repoId, prId) — multi-repo isolation', () => {
        const a = legacyReviewProgressPaths('/data', 'ws-a', 'repo', '1');
        const b = legacyReviewProgressPaths('/data', 'ws-b', 'repo', '1');
        const c = legacyReviewProgressPaths('/data', 'ws-a', 'other-repo', '1');
        expect(a.filePath).not.toBe(b.filePath);
        expect(a.filePath).not.toBe(c.filePath);
        // Same repo+pr in a different workspace must land in a different dir.
        expect(path.dirname(a.filePath)).not.toBe(path.dirname(b.filePath));
    });
});

describe('ReviewProgressStore', () => {
    let dataDir: string;
    let db: SqliteProcessStore;
    let store: ReviewProgressStore;
    beforeEach(() => {
        dataDir = makeTempDir();
        db = new SqliteProcessStore({ dbPath: ':memory:' });
        store = new ReviewProgressStore(db.getDatabase(), dataDir);
    });
    afterEach(() => {
        db.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    function writeLegacy(workspaceId: string, record: Record<string, unknown>, scope?: string): string {
        const { dir, filePath } = legacyReviewProgressPaths(dataDir, workspaceId, 'repo', '1', scope);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(filePath, JSON.stringify(record), 'utf-8');
        return filePath;
    }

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

    it('leaves a corrupt legacy file in place and returns an empty record', () => {
        const { dir, filePath } = legacyReviewProgressPaths(dataDir, 'ws', 'repo', '1');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(filePath, '{ not json', 'utf-8');
        const read = store.read('ws', 'repo', '1', 'sha');
        expect(read.reviewedFiles).toEqual([]);
        expect(fs.existsSync(filePath)).toBe(true);
    });

    it('imports a legacy file once, deletes it, and keeps the record across restarts', () => {
        const file = writeLegacy('ws', {
            headSha: 'sha', reviewedFiles: ['a.ts', 'a.ts'], visitedFiles: ['a.ts'],
            lastSelectedFile: 'a.ts', updatedAt: '2026-06-05T00:00:00.000Z',
        });
        expect(store.read('ws', 'repo', '1', 'sha')).toMatchObject({
            repoId: 'repo', prId: '1', reviewedFiles: ['a.ts'], lastSelectedFile: 'a.ts',
        });
        expect(fs.existsSync(file)).toBe(false);
        const restarted = new ReviewProgressStore(db.getDatabase(), dataDir);
        expect(restarted.read('ws', 'repo', '1', 'sha').reviewedFiles).toEqual(['a.ts']);
    });

    it('keeps the stored record when a leftover legacy file is older', () => {
        store.write('ws', 'repo', '1', {
            headSha: 'sha', reviewedFiles: ['new.ts'], visitedFiles: [], lastSelectedFile: null,
        }, { updatedAt: '2026-06-06T00:00:00.000Z' });
        const file = writeLegacy('ws', {
            headSha: 'sha', reviewedFiles: ['old.ts'], visitedFiles: [], updatedAt: '2026-06-05T00:00:00.000Z',
        });
        const restarted = new ReviewProgressStore(db.getDatabase(), dataDir);
        expect(restarted.read('ws', 'repo', '1', 'sha').reviewedFiles).toEqual(['new.ts']);
        expect(fs.existsSync(file)).toBe(false);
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

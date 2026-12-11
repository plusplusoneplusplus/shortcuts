/**
 * Tests for the SQLite classification store.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    legacyClassificationPaths,
    readClassification,
    writeClassification,
    writePending,
    readPending,
    clearPending,
    pruneAllStaleClassifications,
    validateClassificationResult,
    CLASSIFICATIONS_COLLECTION,
    CLASSIFICATION_PENDING_COLLECTION,
    type ClassificationStorage,
} from '../../src/server/repos/classification-store';
import { createTestDatabase } from '../helpers/test-database';
import type { DiffClassificationResult } from '@plusplusoneplusplus/coc-client';

function makeStorage(): ClassificationStorage {
    return { dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'classification-store-test-')), db: createTestDatabase() };
}

function writeLegacyFile(filePath: string, data: unknown): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, typeof data === 'string' ? data : JSON.stringify(data), 'utf-8');
}

const DAY_MS = 24 * 60 * 60 * 1000;

const validResult: DiffClassificationResult = {
    classifications: [
        {
            file: 'src/a.ts',
            hunkIndex: 0,
            category: 'logic',
            intensity: 'high',
            reason: 'New code',
            summaryComment: 'Adds a new behavior path that reviewers should inspect.',
        },
        { file: 'src/a.ts', hunkIndex: 1, category: 'mechanical', intensity: 'low', reason: 'Rename' },
    ],
};

describe('legacyClassificationPaths', () => {
    it('places files under <dataDir>/repos/<workspaceId>/classifications', () => {
        const paths = legacyClassificationPaths('/data', 'ws1', 'repo', '42', 'abcdef');
        expect(paths.dir).toBe(path.join('/data', 'repos', 'ws1', 'classifications'));
        expect(paths.resultPath.endsWith('repo_42_abcdef.json')).toBe(true);
        expect(paths.pendingPath.endsWith('repo_42_abcdef.json.pending')).toBe(true);
    });

    it('places origin-scoped files under <dataDir>/repos/<originId>/classifications', () => {
        const paths = legacyClassificationPaths('/data', 'ws1', 'repo', '42', 'abcdef', {
            storageOriginId: 'gh_org_repo',
        });
        expect(paths.dir).toBe(path.join('/data', 'repos', 'gh_org_repo', 'classifications'));
        expect(paths.resultPath.endsWith('42_abcdef.json')).toBe(true);
        expect(paths.pendingPath.endsWith('42_abcdef.json.pending')).toBe(true);
    });

    it('sanitizes filesystem-unsafe characters in key parts', () => {
        const paths = legacyClassificationPaths('/data', 'ws1', 'org/repo', '42', 'sha:bad');
        const filename = path.basename(paths.resultPath);
        // The sanitized filename must not contain the original unsafe chars
        expect(filename).not.toContain('/');
        expect(filename).not.toContain(':');
        expect(filename).toBe('org_repo_42_sha_bad.json');
    });
});

describe('writeClassification / readClassification', () => {
    let storage: ClassificationStorage;
    beforeEach(() => { storage = makeStorage(); });

    it('persists and re-reads a valid result without writing files', () => {
        const record = writeClassification(storage, 'ws', 'repo', '1', 'sha', validResult, { processId: 'p1' });
        expect(record.processId).toBe('p1');
        expect(record.headSha).toBe('sha');
        const read = readClassification(storage, 'ws', 'repo', '1', 'sha');
        expect(read?.result.classifications).toHaveLength(2);
        expect(read?.processId).toBe('p1');
        expect(fs.existsSync(path.join(storage.dataDir, 'repos'))).toBe(false);
    });

    it('returns undefined when nothing is stored', () => {
        expect(readClassification(storage, 'ws', 'repo', '1', 'sha')).toBeUndefined();
    });

    it('ignores a corrupt legacy file and removes it', () => {
        const { resultPath } = legacyClassificationPaths(storage.dataDir, 'ws', 'repo', '1', 'sha');
        writeLegacyFile(resultPath, 'not json');
        expect(readClassification(storage, 'ws', 'repo', '1', 'sha')).toBeUndefined();
        expect(fs.existsSync(resultPath)).toBe(false);
    });

    it('rejects invalid input and never stores it', () => {
        const bad = { classifications: [{ file: 'a.ts', hunkIndex: 0, category: 'nope', intensity: 'high', reason: 'x' }] };
        expect(() => writeClassification(storage, 'ws', 'repo', '1', 'sha', bad as any)).toThrow();
        expect(readClassification(storage, 'ws', 'repo', '1', 'sha')).toBeUndefined();
    });

    it('removes the pending marker on successful write', () => {
        writePending(storage, 'ws', 'repo', '1', 'sha', 'task-1');
        expect(readPending(storage, 'ws', 'repo', '1', 'sha')).toBeDefined();
        writeClassification(storage, 'ws', 'repo', '1', 'sha', validResult);
        expect(readPending(storage, 'ws', 'repo', '1', 'sha')).toBeUndefined();
    });

    it('overwrites an existing result for the same key', () => {
        writeClassification(storage, 'ws', 'repo', '1', 'sha', validResult);
        const next: DiffClassificationResult = {
            classifications: [{ file: 'b.ts', hunkIndex: 0, category: 'simple', intensity: 'low', reason: 'Trivial' }],
        };
        writeClassification(storage, 'ws', 'repo', '1', 'sha', next);
        const read = readClassification(storage, 'ws', 'repo', '1', 'sha');
        expect(read?.result.classifications).toHaveLength(1);
        expect(read?.result.classifications[0].file).toBe('b.ts');
    });

    it('keeps repo-qualified and origin-scoped keys apart', () => {
        writeClassification(storage, 'ws', 'repo-a', '1', 'sha', validResult, { processId: 'a' });
        writeClassification(storage, 'ws', 'repo-b', '1', 'sha', validResult, { processId: 'b' });
        writeClassification(storage, 'ws', 'repo-a', '1', 'sha', validResult, { processId: 'origin', storageScope: 'gh_org_repo' });
        expect(readClassification(storage, 'ws', 'repo-a', '1', 'sha')?.processId).toBe('a');
        expect(readClassification(storage, 'ws', 'repo-b', '1', 'sha')?.processId).toBe('b');
        expect(readClassification(storage, 'other-ws', 'repo-c', '1', 'sha', 'gh_org_repo')?.processId).toBe('origin');
    });

    it('imports the newest legacy file (workspace and origin) into the origin scope and deletes them', () => {
        const scope = {
            storageOriginId: 'gh_org_repo',
            legacyScopes: [{ workspaceId: 'ws-a', repoId: 'repo' }],
        };
        const legacy = legacyClassificationPaths(storage.dataDir, 'ws-a', 'repo', '1', 'sha');
        const origin = legacyClassificationPaths(storage.dataDir, 'ws-b', 'repo', '1', 'sha', scope);
        writeLegacyFile(legacy.resultPath, { result: validResult, processId: 'newer', createdAt: '2026-02-01T00:00:00.000Z', headSha: 'sha' });
        writeLegacyFile(origin.resultPath, { result: validResult, processId: 'older', createdAt: '2026-01-01T00:00:00.000Z', headSha: 'sha' });
        writeLegacyFile(origin.pendingPath, { processId: 'stale-task', startedAt: '2026-01-01T00:00:00.000Z' });

        expect(readClassification(storage, 'ws-b', 'repo', '1', 'sha', scope)?.processId).toBe('newer');
        expect(readPending(storage, 'ws-b', 'repo', '1', 'sha', scope)).toBeUndefined();
        for (const file of [legacy.resultPath, origin.resultPath, origin.pendingPath]) {
            expect(fs.existsSync(file)).toBe(false);
        }
    });
});

describe('pending markers', () => {
    let storage: ClassificationStorage;
    beforeEach(() => { storage = makeStorage(); });

    it('writes and reads a pending marker', () => {
        writePending(storage, 'ws', 'repo', '1', 'sha', 'task-7');
        const pending = readPending(storage, 'ws', 'repo', '1', 'sha');
        expect(pending?.processId).toBe('task-7');
        expect(typeof pending?.startedAt).toBe('string');
    });

    it('returns undefined when no pending marker exists', () => {
        expect(readPending(storage, 'ws', 'repo', '1', 'sha')).toBeUndefined();
    });

    it('clearPending removes the marker', () => {
        writePending(storage, 'ws', 'repo', '1', 'sha', 'task-7');
        clearPending(storage, 'ws', 'repo', '1', 'sha');
        expect(readPending(storage, 'ws', 'repo', '1', 'sha')).toBeUndefined();
    });

    it('imports and clears legacy pending markers for origin-scoped reads', () => {
        const scope = {
            storageOriginId: 'gh_org_repo',
            legacyScopes: [{ workspaceId: 'ws-a', repoId: 'repo' }],
        };
        const legacy = legacyClassificationPaths(storage.dataDir, 'ws-a', 'repo', '1', 'sha');
        writeLegacyFile(legacy.pendingPath, { processId: 'legacy-task', startedAt: '2026-01-01T00:00:00.000Z' });

        expect(readPending(storage, 'ws-b', 'repo', '1', 'sha', scope)?.processId).toBe('legacy-task');
        expect(fs.existsSync(legacy.pendingPath)).toBe(false);

        clearPending(storage, 'ws-b', 'repo', '1', 'sha', scope);
        expect(readPending(storage, 'ws-b', 'repo', '1', 'sha', scope)).toBeUndefined();
        expect(readPending(storage, 'ws-a', 'repo', '1', 'sha')).toBeUndefined();
    });
});

describe('validateClassificationResult', () => {
    it('accepts a valid result', () => {
        const v = validateClassificationResult(validResult);
        expect(v.ok).toBe(true);
        if (v.ok) expect(v.classifications).toHaveLength(2);
    });

    it('rejects non-object input', () => {
        const v = validateClassificationResult(null);
        expect(v.ok).toBe(false);
    });

    it('rejects when classifications is not an array', () => {
        const v = validateClassificationResult({ classifications: 'oops' });
        expect(v.ok).toBe(false);
    });

    it('rejects empty classifications array', () => {
        const v = validateClassificationResult({ classifications: [] });
        expect(v.ok).toBe(false);
    });

    it('rejects an entry missing required fields', () => {
        const v = validateClassificationResult({ classifications: [{ file: 'a.ts' }] });
        expect(v.ok).toBe(false);
    });

    it('rejects an entry with bad category', () => {
        const v = validateClassificationResult({
            classifications: [{ file: 'a', hunkIndex: 0, category: 'other', intensity: 'high', reason: 'x' }],
        });
        expect(v.ok).toBe(false);
        if (!v.ok) expect(v.error).toMatch(/category/);
    });

    it('rejects an entry with bad intensity', () => {
        const v = validateClassificationResult({
            classifications: [{ file: 'a', hunkIndex: 0, category: 'logic', intensity: 'medium', reason: 'x' }],
        });
        expect(v.ok).toBe(false);
        if (!v.ok) expect(v.error).toMatch(/intensity/);
    });

    it('rejects negative hunkIndex', () => {
        const v = validateClassificationResult({
            classifications: [{
                file: 'a',
                hunkIndex: -1,
                category: 'logic',
                intensity: 'high',
                reason: 'x',
                summaryComment: 'Changes logic.',
            }],
        });
        expect(v.ok).toBe(false);
    });

    it('accepts simple function hunks without rich review comments', () => {
        const v = validateClassificationResult({
            classifications: [{
                file: 'src/format.ts',
                hunkIndex: 0,
                category: 'simple',
                intensity: 'low',
                reason: 'Adds a deterministic string formatter',
            }],
        });
        expect(v.ok).toBe(true);
        if (v.ok) expect(v.classifications[0].category).toBe('simple');
    });

    it('requires testFidelityComment only for test hunks', () => {
        const missing = validateClassificationResult({
            classifications: [{ file: 'a.test.ts', hunkIndex: 0, category: 'test', intensity: 'low', reason: 'Adds a test' }],
        });
        expect(missing.ok).toBe(false);
        if (!missing.ok) expect(missing.error).toMatch(/testFidelityComment/);

        const present = validateClassificationResult({
            classifications: [{
                file: 'a.test.ts',
                hunkIndex: 0,
                category: 'test',
                intensity: 'low',
                reason: 'Adds a test',
                testFidelityComment: 'High fidelity: covers the real handler through its public API.',
            }],
        });
        expect(present.ok).toBe(true);
    });

    it('requires summaryComment for logic hunks', () => {
        const missing = validateClassificationResult({
            classifications: [{ file: 'src/a.ts', hunkIndex: 0, category: 'logic', intensity: 'low', reason: 'Changes behavior' }],
        });
        expect(missing.ok).toBe(false);
        if (!missing.ok) expect(missing.error).toMatch(/summaryComment/);

        const present = validateClassificationResult({
            classifications: [{
                file: 'src/a.ts',
                hunkIndex: 0,
                category: 'logic',
                intensity: 'low',
                reason: 'Changes behavior',
                summaryComment: 'The handler now returns cached data for warm requests.',
            }],
        });
        expect(present.ok).toBe(true);
    });

    it('preserves valid critical existing-function metadata', () => {
        const v = validateClassificationResult({
            classifications: [{
                file: 'src/routes.ts',
                hunkIndex: 0,
                category: 'logic',
                intensity: 'high',
                reason: 'Changes route behavior',
                summaryComment: 'The route now rejects unauthenticated writes before persistence.',
                critical: {
                    label: 'route handler',
                    impactSummary: 'Affects every write request to the route.',
                    usages: [{
                        file: 'src/server.ts',
                        symbol: 'registerRoutes',
                        line: 12,
                        description: 'Server startup registers the changed route.',
                    }],
                    callPath: [
                        { file: 'src/server.ts', symbol: 'startServer', line: 8 },
                        { file: 'src/routes.ts', symbol: 'POST /items', line: 34 },
                    ],
                },
            }],
        });
        expect(v.ok).toBe(true);
        if (v.ok) {
            expect(v.classifications[0].critical?.label).toBe('route handler');
            expect(v.classifications[0].critical?.usages).toHaveLength(1);
            expect(v.classifications[0].critical?.callPath).toHaveLength(2);
        }
    });

    it('rejects malformed critical metadata instead of dropping it', () => {
        const tooManyUsages = validateClassificationResult({
            classifications: [{
                file: 'src/a.ts',
                hunkIndex: 0,
                category: 'logic',
                intensity: 'high',
                reason: 'Changes exported behavior',
                summaryComment: 'The exported function now changes its return contract.',
                critical: {
                    label: 'exported API',
                    impactSummary: 'Callers observe a new return value.',
                    usages: [
                        { file: 'a.ts', description: 'caller 1' },
                        { file: 'b.ts', description: 'caller 2' },
                        { file: 'c.ts', description: 'caller 3' },
                        { file: 'd.ts', description: 'caller 4' },
                    ],
                    callPath: [{ file: 'a.ts', symbol: 'run' }],
                },
            }],
        });
        expect(tooManyUsages.ok).toBe(false);
        if (!tooManyUsages.ok) expect(tooManyUsages.error).toMatch(/at most 3/);

        const missingEvidenceNote = validateClassificationResult({
            classifications: [{
                file: 'src/a.ts',
                hunkIndex: 0,
                category: 'logic',
                intensity: 'high',
                reason: 'Changes exported behavior',
                summaryComment: 'The exported function now changes its return contract.',
                critical: {
                    label: 'exported API',
                    impactSummary: 'Callers observe a new return value.',
                    usages: [],
                    callPath: [{ file: 'a.ts', symbol: 'run' }],
                },
            }],
        });
        expect(missingEvidenceNote.ok).toBe(false);
        if (!missingEvidenceNote.ok) expect(missingEvidenceNote.error).toMatch(/usageNotDetermined/);
    });
});

describe('pruneAllStaleClassifications', () => {
    let storage: ClassificationStorage;
    beforeEach(() => { storage = makeStorage(); });

    function age(collection: string, days: number): void {
        storage.db.prepare('UPDATE documents SET updated_at = ? WHERE collection = ?')
            .run(Date.now() - days * DAY_MS, collection);
    }

    it('removes stored results and pending markers older than the cutoff', () => {
        writeClassification(storage, 'wsA', 'repo', 'old', 'sha', validResult);
        writePending(storage, 'wsB', 'repo', 'old', 'sha', 'task');
        age(CLASSIFICATIONS_COLLECTION, 40);
        age(CLASSIFICATION_PENDING_COLLECTION, 40);
        writeClassification(storage, 'wsA', 'repo', 'new', 'sha', validResult);

        expect(pruneAllStaleClassifications(storage, 30)).toBe(2);
        expect(readClassification(storage, 'wsA', 'repo', 'old', 'sha')).toBeUndefined();
        expect(readPending(storage, 'wsB', 'repo', 'old', 'sha')).toBeUndefined();
        expect(readClassification(storage, 'wsA', 'repo', 'new', 'sha')).toBeDefined();
    });

    it('also removes stale legacy files in every workspace directory', () => {
        const ancient = (Date.now() - 40 * DAY_MS) / 1000;
        const files = ['wsA', 'wsB'].map(ws => legacyClassificationPaths(storage.dataDir, ws, 'repo', '1', 'sha').resultPath);
        const fresh = legacyClassificationPaths(storage.dataDir, 'wsC', 'repo', '1', 'sha').pendingPath;
        for (const file of [...files, fresh]) writeLegacyFile(file, '{}');
        for (const file of files) fs.utimesSync(file, ancient, ancient);

        expect(pruneAllStaleClassifications(storage, 30)).toBe(2);
        for (const file of files) expect(fs.existsSync(file)).toBe(false);
        expect(fs.existsSync(fresh)).toBe(true);
    });

    it('does nothing for a non-positive max age', () => {
        writeClassification(storage, 'ws', 'repo', '1', 'sha', validResult);
        age(CLASSIFICATIONS_COLLECTION, 400);
        expect(pruneAllStaleClassifications(storage, 0)).toBe(0);
        expect(readClassification(storage, 'ws', 'repo', '1', 'sha')).toBeDefined();
    });
});

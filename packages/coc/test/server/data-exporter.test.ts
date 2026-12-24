/**
 * Validates exportAllData():
 * - Empty store returns valid payload with zero counts
 * - Seeded processes/workspaces are included
 * - Queue files are included when present
 * - Preferences are included when present
 * - Server config is included when config.yaml exists
 * - Corrupt queue files are skipped gracefully
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { exportAllData } from '@plusplusoneplusplus/coc-server';
import { loadConfigFile } from '../../src/config';
import {
    validateExportPayload,
    EXPORT_SCHEMA_VERSION,
} from '@plusplusoneplusplus/coc-server';

// ============================================================================
// Helpers
// ============================================================================

function createTempDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'data-exporter-test-'));
}

function writeFile(filePath: string, data: string): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, data, 'utf-8');
}

function writeJSON(filePath: string, data: unknown): void {
    writeFile(filePath, JSON.stringify(data, null, 2));
}

// ============================================================================
// Tests
// ============================================================================

describe('exportAllData', () => {
    let dataDir: string;
    let store: SqliteProcessStore;

    beforeEach(async () => {
        dataDir = createTempDir();
        store = new SqliteProcessStore({ dbPath: ':memory:' });
    });

    afterEach(() => {
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('does not export private sandbox local files', async () => {
        writeFile(path.join(dataDir, 'sandbox-local-files', 'sb123', 'files', '.env'), 'private-sandbox-secret');
        const payload = await exportAllData({ store, dataDir });
        expect(JSON.stringify(payload)).not.toContain('private-sandbox-secret');
        expect(JSON.stringify(payload)).not.toContain('sandbox-local-files');
    });

    // ========================================================================
    // Empty store
    // ========================================================================

    it('returns a valid payload with zero counts for an empty store', async () => {
        const payload = await exportAllData({ store, dataDir });

        expect(payload.version).toBe(EXPORT_SCHEMA_VERSION);
        expect(typeof payload.exportedAt).toBe('string');
        expect(payload.metadata).toEqual({
            processCount: 0,
            workspaceCount: 0,
            queueFileCount: 0,
            blobFileCount: 0,
            repoPreferenceCount: 0,
            scheduleFileCount: 0,
        });
        expect(payload.processes).toEqual([]);
        expect(payload.workspaces).toEqual([]);
        expect(payload).not.toHaveProperty('wikis');
        expect(payload.queueHistory).toEqual([]);
        expect(payload.preferences).toEqual({});
        expect(payload.serverConfig).toBeUndefined();
        expect(payload.serverVersion).toBeUndefined();

        // Must pass validation
        const validation = validateExportPayload(payload);
        expect(validation).toEqual({ valid: true });
    });

    // ========================================================================
    // Seeded processes and workspaces
    // ========================================================================

    it('includes seeded processes and workspaces', async () => {
        await store.addProcess({
            id: 'p1', type: 'clarification', promptPreview: 'test',
            fullPrompt: 'test full', status: 'completed', startTime: new Date(),
        });
        await store.addProcess({
            id: 'p2', type: 'clarification', promptPreview: 'test2',
            fullPrompt: 'test2 full', status: 'running', startTime: new Date(),
        });
        await store.registerWorkspace({ id: 'ws1', name: 'WS1', rootPath: '/tmp/ws1' });

        const payload = await exportAllData({ store, dataDir });

        expect(payload.metadata.processCount).toBe(2);
        expect(payload.metadata.workspaceCount).toBe(1);
        expect(payload.processes).toHaveLength(2);
        expect(payload.workspaces).toHaveLength(1);

        const validation = validateExportPayload(payload);
        expect(validation).toEqual({ valid: true });
    });

    // ========================================================================
    // Queue files
    // ========================================================================

    it('includes queue files when present', async () => {
        const repoAbcDir = path.join(dataDir, 'repos', 'abc123');
        const repoDefDir = path.join(dataDir, 'repos', 'def456');
        writeJSON(path.join(repoAbcDir, 'queues.json'), {
            version: 3,
            repoRootPath: '/projects/frontend',
            repoId: 'abc123',
            pending: [{ id: 'q1', type: 'pipeline', status: 'queued' }],
            history: [{ id: 'q0', type: 'pipeline', status: 'completed' }],
            isPaused: false,
        });
        writeJSON(path.join(repoDefDir, 'queues.json'), {
            version: 3,
            repoRootPath: '/projects/backend',
            repoId: 'def456',
            pending: [],
            history: [],
            isPaused: true,
        });

        const payload = await exportAllData({ store, dataDir });

        expect(payload.metadata.queueFileCount).toBe(2);
        expect(payload.queueHistory).toHaveLength(2);

        const frontend = payload.queueHistory.find(q => q.repoId === 'abc123');
        expect(frontend).toBeDefined();
        expect(frontend!.repoRootPath).toBe('/projects/frontend');
        expect(frontend!.pending).toHaveLength(1);
        expect(frontend!.history).toHaveLength(1);

        const backend = payload.queueHistory.find(q => q.repoId === 'def456');
        expect(backend).toBeDefined();
        expect(backend!.isPaused).toBe(true);

        const validation = validateExportPayload(payload);
        expect(validation).toEqual({ valid: true });
    });

    // ========================================================================
    // Preferences
    // ========================================================================

    it('includes preferences when present', async () => {
        writeJSON(path.join(dataDir, 'preferences.json'), { global: { theme: 'dark' } });

        const payload = await exportAllData({ store, dataDir });

        expect(payload.preferences).toEqual({ global: { theme: 'dark' } });

        const validation = validateExportPayload(payload);
        expect(validation).toEqual({ valid: true });
    });

    it('is no valid import with an empty entry', async () => {
        const payload = await exportAllData({ store, dataDir });
        for (const key of ['processes', 'workspaces', 'queueHistory', 'imageBlobs', 'repoPreferences', 'scheduleHistory']) {
            expect(validateExportPayload({ ...payload, [key]: [null] })).toEqual({ valid: false, error: `Field "${key}" holds an empty entry` });
        }
    });

    it('is no valid import when an id is not a plain file name', async () => {
        const payload = await exportAllData({ store, dataDir });
        const cases: Array<[string, string, (id: string) => unknown]> = [
            ['workspaces', 'id', id => ({ id })],
            ['queueHistory', 'repoId', repoId => ({ repoId })],
            ['imageBlobs', 'taskId', taskId => ({ taskId })],
            ['repoPreferences', 'repoId', repoId => ({ repoId })],
            ['scheduleHistory', 'repoId', repoId => ({ repoId })],
        ];
        for (const [key, idKey, entry] of cases) {
            for (const id of ['a/b', 'a\\b', '..', '.. ', '.']) {
                expect(validateExportPayload({ ...payload, [key]: [entry(id)] })).toEqual({
                    valid: false,
                    error: `Field "${key}" has an entry whose ${idKey} is not a plain name: ${JSON.stringify(id)}`,
                });
            }
            for (const id of ['ws-1a2b', 'group-coc', 'my_work', 'queue_1-a.b', '日本語 repo', '..x']) {
                expect(validateExportPayload({ ...payload, [key]: [entry(id)] })).toEqual({ valid: true });
            }
        }
        const schedules = (id: string) => ({ ...payload, scheduleHistory: [{ repoId: 'ws-1', schedules: [{ id }], scheduleRuns: [] }] });
        expect(validateExportPayload(schedules('sch_1'))).toEqual({ valid: true });
        expect(validateExportPayload(schedules('../sch_1'))).toMatchObject({ valid: false });
    });

    // ========================================================================
    // Server config
    // ========================================================================

    it('includes serverConfig when config.yaml exists', async () => {
        writeFile(path.join(dataDir, 'config.yaml'), 'model: gpt-4\nparallel: 10\n');

        const payload = await exportAllData({ store, dataDir, loadConfigFile });

        expect(payload.serverConfig).toBeDefined();
        expect(payload.serverConfig!.model).toBe('gpt-4');
        expect(payload.serverConfig!.parallel).toBe(10);

        const validation = validateExportPayload(payload);
        expect(validation).toEqual({ valid: true });
    });

    // ========================================================================
    // Corrupt queue files
    // ========================================================================

    it('skips corrupt queue files and continues', async () => {
        const repoGoodDir = path.join(dataDir, 'repos', 'good1234');
        // One valid file
        writeJSON(path.join(repoGoodDir, 'queues.json'), {
            version: 3,
            repoRootPath: '/good',
            repoId: 'good1234',
            pending: [],
            history: [],
        });
        // One corrupt file (invalid JSON)
        const repoBadDir = path.join(dataDir, 'repos', 'bad56789');
        fs.mkdirSync(repoBadDir, { recursive: true });
        writeFile(path.join(repoBadDir, 'queues.json'), '{corrupt json!!!');

        const payload = await exportAllData({ store, dataDir });

        // Only the valid queue should be included
        expect(payload.metadata.queueFileCount).toBe(1);
        expect(payload.metadata.warnings).toEqual([
            expect.stringContaining('Skipped queue file'),
        ]);
        expect(payload.queueHistory).toHaveLength(1);
        expect(payload.queueHistory[0].repoId).toBe('good1234');

        const validation = validateExportPayload(payload);
        expect(validation).toEqual({ valid: true });
    });

    // ========================================================================
    // Server version
    // ========================================================================

    it('includes serverVersion when provided', async () => {
        const payload = await exportAllData({ store, dataDir, serverVersion: '2.1.0' });

        expect(payload.serverVersion).toBe('2.1.0');
    });

    // ========================================================================
    // Image blobs
    // ========================================================================

    it('includes imageBlobs and blobFileCount when blob files exist', async () => {
        const blobsDir = path.join(dataDir, 'blobs');
        writeJSON(path.join(blobsDir, 'task-abc.images.json'), ['data:image/png;base64,abc']);
        writeJSON(path.join(blobsDir, 'task-def.images.json'), ['data:image/png;base64,def', 'data:image/png;base64,ghi']);

        const payload = await exportAllData({ store, dataDir });

        expect(payload.metadata.blobFileCount).toBe(2);
        expect(payload.imageBlobs).toHaveLength(2);

        const abc = payload.imageBlobs!.find(b => b.taskId === 'task-abc');
        expect(abc).toBeDefined();
        expect(abc!.images).toEqual(['data:image/png;base64,abc']);

        const def = payload.imageBlobs!.find(b => b.taskId === 'task-def');
        expect(def).toBeDefined();
        expect(def!.images).toHaveLength(2);

        const validation = validateExportPayload(payload);
        expect(validation).toEqual({ valid: true });
    });

    it('skips corrupt blob files and continues', async () => {
        const blobsDir = path.join(dataDir, 'blobs');
        writeJSON(path.join(blobsDir, 'task-good.images.json'), ['data:image/png;base64,abc']);
        writeFile(path.join(blobsDir, 'task-bad.images.json'), '{corrupt json!!!');

        const payload = await exportAllData({ store, dataDir });

        expect(payload.imageBlobs).toHaveLength(1);
        expect(payload.imageBlobs![0].taskId).toBe('task-good');
        expect(payload.metadata.blobFileCount).toBe(1);
        expect(payload.metadata.warnings).toEqual([
            expect.stringContaining('Skipped image blob file'),
        ]);
    });

    it('surfaces corrupt repo preference files as export warnings', async () => {
        const goodRepoDir = path.join(dataDir, 'repos', 'repo-good');
        const badRepoDir = path.join(dataDir, 'repos', 'repo-bad');
        writeJSON(path.join(goodRepoDir, 'preferences.json'), { lastDepth: 'deep' });
        fs.mkdirSync(badRepoDir, { recursive: true });
        writeFile(path.join(badRepoDir, 'preferences.json'), '{corrupt json!!!');

        const payload = await exportAllData({ store, dataDir });

        expect(payload.metadata.repoPreferenceCount).toBe(1);
        expect(payload.repoPreferences).toEqual([
            { repoId: 'repo-good', repoRootPath: '', preferences: { lastDepth: 'deep' } },
        ]);
        expect(payload.metadata.warnings).toEqual([
            expect.stringContaining('Skipped repo preferences file'),
        ]);
    });
});

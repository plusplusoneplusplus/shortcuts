/**
 * Tests for the `coc admin wipe-data` command execution.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { executeWipeData } from '../../src/commands/wipe-data';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { PassThrough } from 'stream';

// ============================================================================
// Helpers
// ============================================================================

function createTempDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'wipe-data-cmd-test-'));
}

function writeJSON(filePath: string, data: unknown): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
}

// ============================================================================
// Tests
// ============================================================================

describe('executeWipeData', () => {
    let dataDir: string;

    beforeEach(() => {
        dataDir = createTempDir();
    });

    afterEach(() => {
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('should return SUCCESS for empty data directory', async () => {
        const exitCode = await executeWipeData({
            confirm: true,
            dataDir,
        });
        expect(exitCode).toBe(0);
    });

    it('should wipe data in confirm mode', async () => {
        // Seed data using SQLite (the default backend)
        const store = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
        await store.addProcess({
            id: 'p1', type: 'clarification', promptPreview: 'test', fullPrompt: 'test', status: 'completed', startTime: new Date(),
        });
        await store.registerWorkspace({ id: 'ws1', name: 'WS', rootPath: '/tmp/ws' });
        store.close();

        writeJSON(path.join(dataDir, 'preferences.json'), { lastModel: 'gpt-4' });

        // Seed queue rows in SQLite
        const store1b = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
        const db = store1b.getDatabase();
        db.prepare('INSERT INTO queue_tasks (id, repo_id, type, status, priority, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run('t1', 'abc', 'chat', 'queued', 'normal', '{}', Date.now());
        store1b.close();

        const exitCode = await executeWipeData({
            confirm: true,
            dataDir,
        });

        expect(exitCode).toBe(0);

        // Verify data was actually wiped
        const store2 = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
        const processes = await store2.getAllProcesses();
        expect(processes).toHaveLength(0);

        const workspaces = await store2.getWorkspaces();
        expect(workspaces).toHaveLength(0);

        // Verify queue rows were deleted
        const db2 = store2.getDatabase();
        const taskCount = (db2.prepare('SELECT COUNT(*) as cnt FROM queue_tasks').get() as { cnt: number }).cnt;
        expect(taskCount).toBe(0);
        store2.close();

        expect(fs.existsSync(path.join(dataDir, 'preferences.json'))).toBe(false);
    });

    it('should show dry-run without deleting', async () => {
        const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
        const store = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
        await store.addProcess({
            id: 'p1', type: 'clarification', promptPreview: 'test', fullPrompt: 'test', status: 'completed', startTime: new Date(),
        });
        store.close();

        const exitCode = await executeWipeData({
            dryRun: true,
            dataDir,
        });

        expect(exitCode).toBe(0);
        expect(stderr.mock.calls.map(call => String(call[0])).join('')).toContain(`Data directory: ${dataDir}`);
        stderr.mockRestore();

        // Data should still exist
        const store2 = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
        const processes = await store2.getAllProcesses();
        expect(processes).toHaveLength(1);
        store2.close();
    });

    it('shows the data directory before asking for confirmation', async () => {
        const store = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
        await store.addProcess({
            id: 'p1', type: 'clarification', promptPreview: 'test', fullPrompt: 'test', status: 'completed', startTime: new Date(),
        });
        store.close();
        const stdinDescriptor = Object.getOwnPropertyDescriptor(process, 'stdin')!;
        const stdin = new PassThrough();
        const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
        Object.defineProperty(process, 'stdin', { value: stdin, configurable: true });
        try {
            const result = executeWipeData({ dataDir });
            await vi.waitFor(() => expect(stderr.mock.calls.map(call => String(call[0])).join('')).toContain("Type 'DELETE ALL DATA'"));
            const output = stderr.mock.calls.map(call => String(call[0])).join('');
            expect(output.indexOf(`Data directory: ${dataDir}`)).toBeLessThan(output.indexOf("Type 'DELETE ALL DATA'"));
            expect(output).toContain(`Data directory: ${dataDir}`);
            stdin.write('no\n');
            expect(await result).toBe(0);
        } finally {
            stdin.destroy();
            Object.defineProperty(process, 'stdin', stdinDescriptor);
            stderr.mockRestore();
        }
    });

    it('should preserve config.yaml', async () => {
        const configPath = path.join(dataDir, 'config.yaml');
        fs.writeFileSync(configPath, 'model: gpt-4\n', 'utf-8');

        const store = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
        await store.addProcess({
            id: 'p1', type: 'clarification', promptPreview: 'test', fullPrompt: 'test', status: 'completed', startTime: new Date(),
        });
        store.close();

        await executeWipeData({ confirm: true, dataDir });

        expect(fs.existsSync(configPath)).toBe(true);
    });
});

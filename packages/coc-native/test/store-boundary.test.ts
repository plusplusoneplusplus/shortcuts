/**
 * The queue and task-group stores, and the process store's later
 * capabilities, at the addon boundary (their domain mapping is replayed
 * against forge's pre-port golden in queue-domain-boundary.test.ts): calls join an enclosing
 * `NativeDatabase.transaction`, and a binary that predates a store is refused
 * on its own terms. forge's store suites cover behavior end to end.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import { NativeAddonLoadError, nativeAddonStatus, resetNativeAddonCache } from '../src/loader';
import { initializeProcessDatabase, loadNativeProcessStore, NativeProcessStore } from '../src/process-store';
import { loadNativeQueueStore, NativeQueueStore } from '../src/queue-store';
import { NativeDatabase } from '../src/sqlite';
import { loadNativeTaskGroupStore, SqliteTaskGroupStore } from '../src/task-group-store';

const dirs: string[] = [];
const savedPath = process.env.COC_NATIVE_PATH;

afterEach(() => {
    if (savedPath === undefined) delete process.env.COC_NATIVE_PATH;
    else process.env.COC_NATIVE_PATH = savedPath;
    resetNativeAddonCache();
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-native-stores-'));
    dirs.push(dir);
    return dir;
}

function openDatabase(): NativeDatabase {
    const db = new NativeDatabase(path.join(tempDir(), 'processes.db'));
    initializeProcessDatabase(db);
    return db;
}

describe('store calls inside a NativeDatabase transaction', () => {
    it('roll back with it', () => {
        const db = openDatabase();
        try {
            const queue = new NativeQueueStore(db);
            const groups = new SqliteTaskGroupStore(db);
            const processes = new NativeProcessStore(db);
            expect(() => db.transaction(() => {
                queue.upsertQueueTask({ id: 't', repoId: 'r', type: 'chat', priority: 'normal', status: 'queued', createdAt: 1, payload: {}, config: {} });
                groups.upsertGroup({
                    workspaceId: 'ws', groupId: 'g', type: 'ralph', status: 'running', hidden: false,
                    createdAt: 'now', updatedAt: 'now',
                });
                groups.linkChild('ws', 'g', { role: 'iteration', processId: 'p', linkedAt: 'now' });
                processes.registerWorkspace({ id: 'ws', name: 'ws', root_path: '/ws', virtual: false });
                expect(queue.getQueueTasks()).toHaveLength(1);
                expect(groups.getGroup('ws', 'g')?.children).toHaveLength(1);
                throw new Error('abort');
            })()).toThrow('abort');
            expect(queue.getQueueItems('r', [])).toEqual([]);
            expect(groups.getGroup('ws', 'g')).toBeUndefined();
            expect(processes.getWorkspaceRows()).toEqual([]);
        } finally {
            db.close();
        }
    });

    it('reject columns outside the whitelist', () => {
        const db = openDatabase();
        try {
            const processes = new NativeProcessStore(db);
            processes.registerWorkspace({ id: 'ws', name: 'ws', root_path: '/ws' });
            expect(() => processes.updateWorkspace('ws', { id: 'other' })).toThrow('workspace column `id` cannot be updated');
            expect(processes.updateWorkspace('ws', { color: 'red', virtual: true })).toBe(1);
            expect(processes.getWorkspaceRow('ws')).toMatchObject({ color: 'red', virtual: 1 });
        } finally {
            db.close();
        }
    });
});

describe('a binary that predates the stores', () => {
    it('is refused per store', () => {
        const { binaryPath } = nativeAddonStatus();
        if (!binaryPath) throw new Error('The native addon must be built first');
        const stub = path.join(tempDir(), 'stub.js');
        fs.writeFileSync(stub,
            `const real = require(${JSON.stringify(binaryPath)});\n` +
                'module.exports.NativeDatabaseHandle = real.NativeDatabaseHandle;\n' +
                'module.exports.initializeProcessDatabase = real.initializeProcessDatabase;\n' +
                'module.exports.processSchemaInfo = real.processSchemaInfo;\n' +
                'module.exports.NativeProcessStoreHandle = class { constructor() {} };\n');
        process.env.COC_NATIVE_PATH = stub;
        resetNativeAddonCache();
        expect(() => loadNativeQueueStore()).toThrow(NativeAddonLoadError);
        expect(() => loadNativeQueueStore()).toThrow('does not export the queue store');
        expect(() => loadNativeTaskGroupStore()).toThrow('does not export the task-group store');
        expect(() => loadNativeProcessStore()).toThrow('does not export the process store');
    });
});

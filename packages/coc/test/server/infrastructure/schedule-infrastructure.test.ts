/**
 * Regression coverage for the extracted schedule infrastructure builder.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { NativeDatabase as Database } from '@plusplusoneplusplus/coc-native';
import { initializeDatabase } from '@plusplusoneplusplus/forge';

vi.mock('@plusplusoneplusplus/forge', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/forge')>();
    return { ...actual };
});

import { createScheduleInfrastructure } from '../../../src/server/infrastructure/schedule-infrastructure';

function makeTempDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'schedule-infra-test-'));
}

function makeQueueFacade(): any {
    return {
        enqueue: vi.fn(),
        getQueue: vi.fn().mockReturnValue([]),
        getHistory: vi.fn().mockReturnValue([]),
        cancel: vi.fn(),
        clear: vi.fn(),
    };
}

function makeStubStore(db: Database): any {
    return {
        getDatabase: () => db,
        getAllProcesses: vi.fn().mockResolvedValue([]),
        getWorkspaces: vi.fn().mockResolvedValue([]),
    };
}

describe('createScheduleInfrastructure', () => {
    let dataDir: string;
    let db: Database;

    beforeEach(() => {
        dataDir = makeTempDir();
        db = new Database(':memory:');
        initializeDatabase(db);
    });

    afterEach(() => {
        db.close();
    });

    it('works with a fresh empty dataDir', async () => {
        const queueFacade = makeQueueFacade();
        await expect(createScheduleInfrastructure(dataDir, queueFacade, makeStubStore(db))).resolves.toBeDefined();
    });

    it('restoreRunHistory is called with scheduleRunPersistence', async () => {
        const queueFacade = makeQueueFacade();
        // Just verify restoreRunHistory doesn't throw when called with an empty store
        const { scheduleManager, scheduleRunPersistence } = await createScheduleInfrastructure(
            dataDir,
            queueFacade,
            makeStubStore(db),
        );
        expect(() => scheduleManager.restoreRunHistory(scheduleRunPersistence)).not.toThrow();
    });
});

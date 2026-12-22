/**
 * Covers Section 1 of test-plan-schedule-system.md:
 * AI unavailable at fire time — run records, error storage, next-fire resilience.
 *
 * Uses ScheduleManager directly with a mock queueManager so the tests are
 * fast and deterministic.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { ScheduleManager } from '../../src/server/schedule/schedule-manager';
import { ScheduleYamlPersistence } from '../../src/server/schedule/schedule-yaml-persistence';
import { NativeScheduleRunStore as SqliteScheduleRunPersistence } from '@plusplusoneplusplus/coc-native';
import type { ScheduleRunRecord } from '../../src/server/schedule/schedule-manager';
import { initializeDatabase } from '@plusplusoneplusplus/forge';
import { NativeDatabase as Database } from '@plusplusoneplusplus/coc-native';

// ============================================================================
// Helpers
// ============================================================================

function createTempDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'sched-ai-fail-'));
}

function cleanupDir(dir: string): void {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

function makeScheduleInput(overrides: Record<string, any> = {}) {
    return {
        name: 'Test Schedule',
        target: 'pipelines/test.yaml',
        cron: '0 9 * * *',
        params: {},
        onFailure: 'notify' as const,
        status: 'active' as const,
        ...overrides,
    };
}

function createThrowingQueueManager(error: Error) {
    return {
        enqueue: vi.fn(() => { throw error; }),
    } as any;
}

function createSucceedingQueueManager() {
    let callCount = 0;
    return {
        enqueue: vi.fn(() => `task_${++callCount}`),
        getCallCount: () => callCount,
    } as any;
}

// ============================================================================
// Unit Tests — ScheduleManager with mock queue
// ============================================================================

describe('Schedule AI Failure (unit — direct ScheduleManager)', () => {
    let dataDir: string;
    let persistence: ScheduleYamlPersistence;
    let runPersistence: SqliteScheduleRunPersistence;
    let manager: ScheduleManager;
    let db: Database;

    const REPO_ID = 'test-repo';

    beforeEach(() => {
        dataDir = createTempDir();
        persistence = new ScheduleYamlPersistence(dataDir);
        db = new Database(':memory:');
        initializeDatabase(db);
        runPersistence = new SqliteScheduleRunPersistence(db);
    });

    afterEach(() => {
        manager?.dispose();
        db?.close();
        cleanupDir(dataDir);
    });

    it('failed run has completedAt and durationMs set', async () => {
        const queueManager = createThrowingQueueManager(new Error('AI error'));
        manager = new ScheduleManager(persistence, queueManager);
        manager.restoreRunHistory(runPersistence);

        const schedule = await manager.addSchedule(REPO_ID, makeScheduleInput());
        const run = await manager.triggerRun(REPO_ID, schedule.id);

        expect(run.completedAt).toBeDefined();
        expect(run.durationMs).toBeGreaterThanOrEqual(0);
    });

    it('schedule is still active (not stopped) after a failed run when onFailure: notify', async () => {
        const queueManager = createThrowingQueueManager(new Error('AI error'));
        manager = new ScheduleManager(persistence, queueManager);

        const schedule = await manager.addSchedule(REPO_ID, makeScheduleInput({ onFailure: 'notify' }));
        await manager.triggerRun(REPO_ID, schedule.id);

        const reloaded = manager.getSchedule(REPO_ID, schedule.id);
        expect(reloaded!.status).toBe('active');
    });

    it('schedule is stopped after a failed run when onFailure: stop', async () => {
        const queueManager = createThrowingQueueManager(new Error('AI error'));
        manager = new ScheduleManager(persistence, queueManager);

        const schedule = await manager.addSchedule(REPO_ID, makeScheduleInput({ onFailure: 'stop' }));
        await manager.triggerRun(REPO_ID, schedule.id);

        const reloaded = manager.getSchedule(REPO_ID, schedule.id);
        expect(reloaded!.status).toBe('stopped');
    });

    it('second manual trigger still works after first failure', async () => {
        let callCount = 0;
        const queueManager = {
            enqueue: vi.fn(() => {
                callCount++;
                if (callCount === 1) throw new Error('First call fails');
                return `task_${callCount}`;
            }),
        } as any;
        manager = new ScheduleManager(persistence, queueManager);
        manager.restoreRunHistory(runPersistence);

        const schedule = await manager.addSchedule(REPO_ID, makeScheduleInput());

        const run1 = await manager.triggerRun(REPO_ID, schedule.id);
        expect(run1.status).toBe('failed');

        const run2 = await manager.triggerRun(REPO_ID, schedule.id);
        expect(run2.status).toBe('completed');
    });

    it('multiple sequential failures are all stored in history', async () => {
        const queueManager = createThrowingQueueManager(new Error('AI error'));
        manager = new ScheduleManager(persistence, queueManager);
        manager.restoreRunHistory(runPersistence);

        const schedule = await manager.addSchedule(REPO_ID, makeScheduleInput());

        await manager.triggerRun(REPO_ID, schedule.id);
        await manager.triggerRun(REPO_ID, schedule.id);
        await manager.triggerRun(REPO_ID, schedule.id);

        const history = manager.getRunHistory(REPO_ID, schedule.id);
        expect(history).toHaveLength(3);
        expect(history.every(r => r.status === 'failed')).toBe(true);
    });

    it('run with no queueManager completes without error', async () => {
        manager = new ScheduleManager(persistence, null); // no queue manager
        manager.restoreRunHistory(runPersistence);

        const schedule = await manager.addSchedule(REPO_ID, makeScheduleInput());
        const run = await manager.triggerRun(REPO_ID, schedule.id);

        expect(run.status).toBe('completed');
    });
});

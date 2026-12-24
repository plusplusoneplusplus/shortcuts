/**
 * Covers Section 4 of test-plan-schedule-system.md:
 * - Two Schedules With Same Cron Expression (Section 4)
 *
 * Uses fake timers to control time and trigger scheduled fires.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { ScheduleManager } from '../../src/server/schedule/schedule-manager';
import { ScheduleYamlPersistence } from '../../src/server/schedule/schedule-yaml-persistence';
import { NativeScheduleRunStore as SqliteScheduleRunPersistence } from '@plusplusoneplusplus/coc-native';
import { initializeDatabase } from '@plusplusoneplusplus/forge';
import { NativeDatabase as Database } from '@plusplusoneplusplus/coc-native';

// ============================================================================
// Helpers
// ============================================================================

function createTempDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'sched-concurrent-'));
}

function cleanupDir(dir: string): void {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

// ============================================================================
// Section 4: Two Schedules With Same Cron Expression
// ============================================================================

describe('Two Schedules With Same Cron (Section 4)', () => {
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

    it('both schedules fire independently when cron time is reached', async () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(new Date('2026-01-01T08:59:00.000Z'));

            const fired = new Map<string, number>(); // scheduleId → fire count
            const queueManager = {
                enqueue: vi.fn((task: any) => {
                    const schedId = task.payload?.context?.scheduleId;
                    if (schedId) fired.set(schedId, (fired.get(schedId) ?? 0) + 1);
                    return `task_${Date.now()}`;
                }),
            } as any;
            manager = new ScheduleManager(persistence, queueManager);

            const s1 = await manager.addSchedule(REPO_ID, {
                name: 'Schedule A',
                target: 'pipelines/a.yaml',
                cron: '* * * * *',
                params: {},
                onFailure: 'notify',
                status: 'active',
            });
            const s2 = await manager.addSchedule(REPO_ID, {
                name: 'Schedule B',
                target: 'pipelines/b.yaml',
                cron: '* * * * *',
                params: {},
                onFailure: 'notify',
                status: 'active',
            });

            // Advance past the next minute boundary
            await vi.advanceTimersByTimeAsync(65_000);

            // Both should have fired at least once
            expect(fired.get(s1.id) ?? 0).toBeGreaterThanOrEqual(1);
            expect(fired.get(s2.id) ?? 0).toBeGreaterThanOrEqual(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it('each schedule has its own independent run history', async () => {
        manager = new ScheduleManager(persistence, { enqueue: vi.fn(() => 'task_1') } as any);
        manager.restoreRunHistory(runPersistence);

        const s1 = await manager.addSchedule(REPO_ID, {
            name: 'Schedule A',
            target: 'pipelines/a.yaml',
            cron: '* * * * *',
            params: {},
            onFailure: 'notify',
            status: 'active',
        });
        const s2 = await manager.addSchedule(REPO_ID, {
            name: 'Schedule B',
            target: 'pipelines/b.yaml',
            cron: '* * * * *',
            params: {},
            onFailure: 'notify',
            status: 'active',
        });

        await manager.triggerRun(REPO_ID, s1.id);
        await manager.triggerRun(REPO_ID, s1.id);
        await manager.triggerRun(REPO_ID, s2.id);

        expect(manager.getRunHistory(REPO_ID, s1.id)).toHaveLength(2);
        expect(manager.getRunHistory(REPO_ID, s2.id)).toHaveLength(1);
    });

    it('pausing one schedule does not affect the other', async () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(new Date('2026-01-01T08:59:00.000Z'));

            const firedBySchedule = new Map<string, number>();
            const queueManager = {
                enqueue: vi.fn((task: any) => {
                    const schedId = task.payload?.context?.scheduleId;
                    if (schedId) firedBySchedule.set(schedId, (firedBySchedule.get(schedId) ?? 0) + 1);
                    return `task_${Date.now()}`;
                }),
            } as any;
            manager = new ScheduleManager(persistence, queueManager);

            const s1 = await manager.addSchedule(REPO_ID, {
                name: 'Active Schedule',
                target: 'pipelines/a.yaml',
                cron: '* * * * *',
                params: {},
                onFailure: 'notify',
                status: 'active',
            });
            const s2 = await manager.addSchedule(REPO_ID, {
                name: 'Paused Schedule',
                target: 'pipelines/b.yaml',
                cron: '* * * * *',
                params: {},
                onFailure: 'notify',
                status: 'active',
            });

            // First fire
            await vi.advanceTimersByTimeAsync(65_000);
            const s1FiresAfterFirst = firedBySchedule.get(s1.id) ?? 0;

            // Pause s2
            await manager.updateSchedule(REPO_ID, s2.id, { status: 'paused' });
            const s2FiresAtPause = firedBySchedule.get(s2.id) ?? 0;

            // Advance more time
            await vi.advanceTimersByTimeAsync(120_000);

            // s1 should fire more times; s2 should not fire again
            expect(firedBySchedule.get(s1.id) ?? 0).toBeGreaterThan(s1FiresAfterFirst);
            expect(firedBySchedule.get(s2.id) ?? 0).toBe(s2FiresAtPause);
        } finally {
            vi.useRealTimers();
        }
    });
});

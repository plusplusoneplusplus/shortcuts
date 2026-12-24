/**
 * Tests for ScheduleManager repo schedule integration.
 *
 * Covers: loadRepoSchedules merge, blocking mutations, status override,
 * file watcher setup, dispose cleanup.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { ScheduleManager } from '../../src/server/schedule/schedule-manager';
import { ScheduleYamlPersistence } from '../../src/server/schedule/schedule-yaml-persistence';
import { NativeRepoScheduleOverrideStore as RepoScheduleOverrideStore } from '@plusplusoneplusplus/coc-native';
import { FakeNativeWatchService } from '../helpers/fake-native-watch-service';

function makeTmpDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'sm-repo-test-'));
}

function writeScheduleFile(scheduleDir: string, filename: string, content: string): void {
    fs.mkdirSync(scheduleDir, { recursive: true });
    fs.writeFileSync(path.join(scheduleDir, filename), content, 'utf-8');
}

const REPO_ID = 'test-repo-1';

describe('ScheduleManager — repo schedules', () => {
    let dataDir: string;
    let workspaceRoot: string;
    let scheduleDir: string;
    let manager: ScheduleManager;

    beforeEach(() => {
        dataDir = makeTmpDir();
        workspaceRoot = makeTmpDir();
        scheduleDir = path.join(workspaceRoot, '.github', 'schedules');

        const persistence = new ScheduleYamlPersistence(dataDir);
        const overrideStore = new RepoScheduleOverrideStore(dataDir);
        manager = new ScheduleManager(persistence, null, overrideStore, undefined, new FakeNativeWatchService());
    });

    afterEach(() => {
        manager.dispose();
        fs.rmSync(dataDir, { recursive: true, force: true });
        fs.rmSync(workspaceRoot, { recursive: true, force: true });
    });

    it('getSchedules merges user and repo schedules', async () => {
        writeScheduleFile(scheduleDir, 'daily.yaml', 'name: Daily\non:\n  schedule: "0 0 * * *"');
        await manager.registerWorkspacePath(REPO_ID, workspaceRoot);

        const userSchedule = await manager.addSchedule(REPO_ID, {
            name: 'User Schedule',
            target: 'test.yaml',
            cron: '0 9 * * *',
            params: {},
            onFailure: 'notify',
            status: 'paused',
            targetType: 'prompt',
            mode: 'autopilot',
        });

        const schedules = manager.getSchedules(REPO_ID);
        expect(schedules).toHaveLength(2);

        const sources = schedules.map(s => s.source);
        expect(sources).toContain('repo');
        expect(sources).toContain(undefined); // user schedules have no source tag
    });

    it('removeSchedule returns false for repo schedules', async () => {
        writeScheduleFile(scheduleDir, 'daily.yaml', 'name: Daily\non:\n  schedule: "0 0 * * *"');
        await manager.registerWorkspacePath(REPO_ID, workspaceRoot);

        const result = await manager.removeSchedule(REPO_ID, 'repo:daily');
        expect(result).toBe(false);

        // Schedule should still be present
        expect(manager.getSchedule(REPO_ID, 'repo:daily')).toBeDefined();
    });

    it('updateSchedule allows status change for repo schedule', async () => {
        writeScheduleFile(scheduleDir, 'daily.yaml', 'name: Daily\non:\n  schedule: "0 0 * * *"');
        await manager.registerWorkspacePath(REPO_ID, workspaceRoot);

        const updated = await manager.updateSchedule(REPO_ID, 'repo:daily', { status: 'active' });
        expect(updated).toBeDefined();
        expect(updated!.status).toBe('active');
    });

    it('updateSchedule persists status override for repo schedules', async () => {
        writeScheduleFile(scheduleDir, 'daily.yaml', 'name: Daily\non:\n  schedule: "0 0 * * *"');
        const overrideStore = new RepoScheduleOverrideStore(dataDir);
        await manager.registerWorkspacePath(REPO_ID, workspaceRoot);

        await manager.updateSchedule(REPO_ID, 'repo:daily', { status: 'active' });

        const overrides = overrideStore.load(REPO_ID);
        expect(overrides['repo:daily'].status).toBe('active');
    });

    it('updateSchedule writes a repo schedule\'s fields to its file and keeps its status on this machine', async () => {
        writeScheduleFile(scheduleDir, 'daily.yaml', 'name: Daily\non:\n  schedule: "0 0 * * *"');
        await manager.registerWorkspacePath(REPO_ID, workspaceRoot);

        const updated = await manager.updateSchedule(REPO_ID, 'repo:daily', { name: 'New Name', status: 'active' });

        expect(updated).toMatchObject({ name: 'New Name', status: 'active' });
        expect(manager.getSchedule(REPO_ID, 'repo:daily')).toBe(updated);
        const file = fs.readFileSync(path.join(scheduleDir, 'daily.yaml'), 'utf-8');
        expect(file).toContain('name: New Name');
        expect(file).not.toContain('active');
    });

    it('registerWorkspacePath is idempotent', async () => {
        writeScheduleFile(scheduleDir, 'daily.yaml', 'name: Daily\non:\n  schedule: "0 0 * * *"');
        await manager.registerWorkspacePath(REPO_ID, workspaceRoot);
        await manager.registerWorkspacePath(REPO_ID, workspaceRoot);

        const schedules = manager.getSchedules(REPO_ID);
        const repoSchedules = schedules.filter(s => s.source === 'repo');
        expect(repoSchedules).toHaveLength(1);
    });

    it('reloadRepoSchedules picks up new files', async () => {
        await manager.registerWorkspacePath(REPO_ID, workspaceRoot);
        expect(manager.getSchedules(REPO_ID)).toHaveLength(0);

        writeScheduleFile(scheduleDir, 'new.yaml', 'name: New\non:\n  schedule: "0 0 * * *"');
        await manager.reloadRepoSchedules(REPO_ID);

        const schedules = manager.getSchedules(REPO_ID);
        expect(schedules).toHaveLength(1);
        expect(schedules[0].source).toBe('repo');
    });

    it('reloadRepoSchedules preserves previous schedules when directory scan fails', async () => {
        writeScheduleFile(scheduleDir, 'daily.yaml', 'name: Daily\non:\n  schedule: "0 0 * * *"');
        await manager.registerWorkspacePath(REPO_ID, workspaceRoot);
        expect(manager.getSchedule(REPO_ID, 'repo:daily')).toBeDefined();

        const originalReaddir = fs.promises.readdir.bind(fs.promises) as typeof fs.promises.readdir;
        const readdirSpy = vi.spyOn(fs.promises, 'readdir').mockImplementation((async (target: fs.PathLike, options?: any) => {
            if (String(target) === scheduleDir) {
                const error = new Error('scan failed') as NodeJS.ErrnoException;
                error.code = 'EACCES';
                throw error;
            }
            return originalReaddir(target as any, options as any) as any;
        }) as typeof fs.promises.readdir);

        try {
            const result = await manager.reloadRepoSchedules(REPO_ID);
            expect(result.ok).toBe(false);
            expect(result.loaded).toBe(1);
            expect(manager.getSchedule(REPO_ID, 'repo:daily')).toBeDefined();
        } finally {
            readdirSpy.mockRestore();
        }
    });

    it('startup eager registration: active-override repo schedule fires timer without HTTP request', async () => {
        vi.useFakeTimers();
        try {
            writeScheduleFile(scheduleDir, 'every-min.yaml', 'name: Every Min\non:\n  schedule: "* * * * *"');
            const overrideStore = new RepoScheduleOverrideStore(dataDir);
            overrideStore.save(REPO_ID, { 'repo:every-min': { status: 'active' } });

            // Simulate what index.ts now does at startup for all persisted workspaces —
            // registerWorkspacePath is called eagerly rather than waiting for an HTTP request.
            await manager.registerWorkspacePath(REPO_ID, workspaceRoot);

            // Schedule must be active immediately (no HTTP request needed)
            expect(manager.getSchedule(REPO_ID, 'repo:every-min')!.status).toBe('active');

            // Advance past the next cron tick to confirm the timer was armed
            await vi.advanceTimersByTimeAsync(61_000);

            // A run was recorded — proves the timer fired without a prior HTTP request
            expect(manager.getRunHistory(REPO_ID, 'repo:every-min').length).toBeGreaterThan(0);
        } finally {
            vi.useRealTimers();
        }
    });

    it('repo schedule defaults to paused even when YAML has status: active', async () => {
        writeScheduleFile(scheduleDir, 'active.yaml', 'name: Active\non:\n  schedule: "0 3 * * *"\nstatus: active');
        await manager.registerWorkspacePath(REPO_ID, workspaceRoot);

        const schedule = manager.getSchedule(REPO_ID, 'repo:active');
        expect(schedule).toBeDefined();
        expect(schedule!.status).toBe('paused');
    });

    describe('refreshSchedule, after coc-server changed the files', () => {
        /** The same change made by another manager on the same files. */
        async function elsewhere<T>(change: (other: ScheduleManager) => Promise<T>): Promise<T> {
            const other = new ScheduleManager(new ScheduleYamlPersistence(dataDir), null, new RepoScheduleOverrideStore(dataDir), undefined, new FakeNativeWatchService());
            try {
                await other.restore();
                await other.registerWorkspacePath(REPO_ID, workspaceRoot);
                return await change(other);
            } finally {
                other.dispose();
            }
        }

        it('follows a user schedule through its timer', async () => {
            vi.useFakeTimers();
            try {
                const events: string[] = [];
                manager.on('change', event => { if (event.type !== 'schedule-run-complete' && event.type.startsWith('schedule-')) events.push(`${event.type} ${event.scheduleId}`); });
                const yearly = '0 0 1 1 *';
                const { id } = await elsewhere(other => other.addSchedule(REPO_ID, {
                    name: 'A', target: 'x', cron: yearly, params: {}, onFailure: 'notify', status: 'active',
                }));
                await manager.refreshSchedule(REPO_ID, id);
                await elsewhere(other => other.updateSchedule(REPO_ID, id, { cron: '* * * * *' }));
                await manager.refreshSchedule(REPO_ID, id);
                expect(events).toEqual([`schedule-added ${id}`, `schedule-updated ${id}`]);

                await vi.advanceTimersByTimeAsync(61_000);
                const runs = manager.getRunHistory(REPO_ID, id).length;
                expect(runs).toBeGreaterThan(0);

                await elsewhere(other => other.updateSchedule(REPO_ID, id, { status: 'paused' }));
                await manager.refreshSchedule(REPO_ID, id);
                await vi.advanceTimersByTimeAsync(180_000);
                expect(manager.getRunHistory(REPO_ID, id)).toHaveLength(runs);

                await elsewhere(other => other.removeSchedule(REPO_ID, id));
                await manager.refreshSchedule(REPO_ID, id);
                expect(manager.getSchedules(REPO_ID)).toEqual([]);
                expect(events.at(-1)).toBe(`schedule-removed ${id}`);
            } finally {
                vi.useRealTimers();
            }
        });

        it('follows a schedule that moved to the repo', async () => {
            const { id } = await manager.addSchedule(REPO_ID, { name: 'Moves', target: 'x', params: {}, onFailure: 'notify', status: 'active' });
            const moved = await elsewhere(other => other.moveSchedule(REPO_ID, id, 'repo'));
            await manager.registerWorkspacePath(REPO_ID, workspaceRoot);
            await manager.refreshSchedule(REPO_ID, id);
            await manager.refreshSchedule(REPO_ID, moved.id);
            expect(manager.getSchedules(REPO_ID).map(s => s.id)).toEqual(['repo:moves']);
        });
    });
});

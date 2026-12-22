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

    it('getSchedules returns empty array when no workspace registered', async () => {
        expect(manager.getSchedules(REPO_ID)).toEqual([]);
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

    it('repo schedules have source: "repo"', async () => {
        writeScheduleFile(scheduleDir, 'daily.yaml', 'name: Daily\non:\n  schedule: "0 0 * * *"');
        await manager.registerWorkspacePath(REPO_ID, workspaceRoot);

        const schedules = manager.getSchedules(REPO_ID);
        const repoSchedule = schedules.find(s => s.source === 'repo');
        expect(repoSchedule).toBeDefined();
        expect(repoSchedule!.id).toBe('repo:daily');
        expect(repoSchedule!.name).toBe('Daily');
    });

    it('normalizes legacy repo schedule mode: plan to ask at load time', async () => {
        writeScheduleFile(scheduleDir, 'legacy-plan.yaml', 'name: Legacy Plan\non:\n  schedule: "0 0 * * *"\nmode: plan');
        await manager.registerWorkspacePath(REPO_ID, workspaceRoot);

        const schedule = manager.getSchedule(REPO_ID, 'repo:legacy-plan');
        expect(schedule).toBeDefined();
        expect(schedule!.mode).toBe('ask');
    });

    it('getSchedule finds repo schedule by ID', async () => {
        writeScheduleFile(scheduleDir, 'daily.yaml', 'name: Daily\non:\n  schedule: "0 0 * * *"');
        await manager.registerWorkspacePath(REPO_ID, workspaceRoot);

        const found = manager.getSchedule(REPO_ID, 'repo:daily');
        expect(found).toBeDefined();
        expect(found!.source).toBe('repo');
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

    it('updateSchedule ignores non-status fields for repo schedules', async () => {
        writeScheduleFile(scheduleDir, 'daily.yaml', 'name: Daily\non:\n  schedule: "0 0 * * *"');
        await manager.registerWorkspacePath(REPO_ID, workspaceRoot);

        const original = manager.getSchedule(REPO_ID, 'repo:daily');
        const updated = await manager.updateSchedule(REPO_ID, 'repo:daily', {
            name: 'New Name',
            status: 'paused',
        } as any);

        // Status is applied, but name change is ignored
        expect(updated!.status).toBe('paused');
        // Name should remain as-is from YAML since updateSchedule skips non-status fields
        expect(updated!.name).toBe(original!.name);
    });

    it('user schedules are not persisted to repo-schedule-overrides', async () => {
        const userSchedule = await manager.addSchedule(REPO_ID, {
            name: 'User',
            target: 'test.yaml',
            cron: '0 9 * * *',
            params: {},
            onFailure: 'notify',
            status: 'active',
            targetType: 'prompt',
            mode: 'autopilot',
        });

        // User schedule IDs start with sch_
        expect(userSchedule.id).toMatch(/^sch_/);
        // No source field
        expect(userSchedule.source).toBeUndefined();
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

    it('dispose cleans up without error even if no workspace registered', async () => {
        expect(() => manager.dispose()).not.toThrow();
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

    it('repo schedule defaults to paused when YAML has no status field', async () => {
        writeScheduleFile(scheduleDir, 'nightly.yaml', 'name: Nightly\non:\n  schedule: "0 2 * * *"');
        await manager.registerWorkspacePath(REPO_ID, workspaceRoot);

        const schedule = manager.getSchedule(REPO_ID, 'repo:nightly');
        expect(schedule).toBeDefined();
        expect(schedule!.status).toBe('paused');
    });

    it('repo schedule defaults to paused even when YAML has status: active', async () => {
        writeScheduleFile(scheduleDir, 'active.yaml', 'name: Active\non:\n  schedule: "0 3 * * *"\nstatus: active');
        await manager.registerWorkspacePath(REPO_ID, workspaceRoot);

        const schedule = manager.getSchedule(REPO_ID, 'repo:active');
        expect(schedule).toBeDefined();
        expect(schedule!.status).toBe('paused');
    });

    it('override in repo-schedule-overrides.json activates a paused repo schedule', async () => {
        writeScheduleFile(scheduleDir, 'deploy.yaml', 'name: Deploy\non:\n  schedule: "0 4 * * *"');
        const overrideStore = new RepoScheduleOverrideStore(dataDir);
        overrideStore.save(REPO_ID, { 'repo:deploy': { status: 'active' } });

        await manager.registerWorkspacePath(REPO_ID, workspaceRoot);

        const schedule = manager.getSchedule(REPO_ID, 'repo:deploy');
        expect(schedule).toBeDefined();
        expect(schedule!.status).toBe('active');
    });

    it('repo schedule override status is applied on reload', async () => {
        writeScheduleFile(scheduleDir, 'daily.yaml', 'name: Daily\non:\n  schedule: "0 0 * * *"');
        await manager.registerWorkspacePath(REPO_ID, workspaceRoot);

        // Pause the schedule (saves override)
        await manager.updateSchedule(REPO_ID, 'repo:daily', { status: 'paused' });

        // Reload — override should still apply
        await manager.reloadRepoSchedules(REPO_ID);
        const schedule = manager.getSchedule(REPO_ID, 'repo:daily');
        expect(schedule!.status).toBe('paused');
    });
});

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as yaml from 'js-yaml';
import {
    ScheduleYamlPersistence,
    getScheduleYamlDir,
} from '../src/server/schedule/schedule-yaml-persistence';
import type { ScheduleEntry } from '../src/server/schedule/schedule-manager';

// ============================================================================
// Helpers
// ============================================================================

function createTempDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'schedule-yaml-persist-test-'));
}

function cleanupDir(dir: string): void {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

function createSchedule(overrides: Partial<ScheduleEntry> = {}): ScheduleEntry {
    return {
        id: 'sch_test123',
        name: 'Test Schedule',
        target: 'pipelines/test/pipeline.yaml',
        cron: '0 9 * * *',
        params: {},
        onFailure: 'notify',
        status: 'active',
        createdAt: '2026-02-18T09:00:00Z',
        ...overrides,
    };
}

// ============================================================================
// Tests
// ============================================================================

describe('ScheduleYamlPersistence', () => {
    let dataDir: string;

    beforeEach(() => {
        dataDir = createTempDir();
    });

    afterEach(() => {
        cleanupDir(dataDir);
    });

    // ========================================================================
    // 1. Save and load round-trip
    // ========================================================================

    describe('save and load round-trip', () => {
        it('saveRepo + loadAll returns all entries', async () => {
            const persistence = new ScheduleYamlPersistence(dataDir);
            const repoId = 'abc123def456';
            const schedules = [
                createSchedule({ id: 'sch_1', name: 'Schedule A' }),
                createSchedule({ id: 'sch_2', name: 'Schedule B', status: 'paused' }),
            ];

            await persistence.saveRepo(repoId, schedules);

            const loaded = await persistence.loadAll();
            expect(loaded.size).toBe(1);
            expect(loaded.has(repoId)).toBe(true);

            const loadedSchedules = loaded.get(repoId)!;
            expect(loadedSchedules).toHaveLength(2);
            expect(loadedSchedules[0].id).toBe('sch_1');
            expect(loadedSchedules[0].name).toBe('Schedule A');
            expect(loadedSchedules[1].id).toBe('sch_2');
            expect(loadedSchedules[1].status).toBe('paused');
        });
    });

    // ========================================================================
    // 4. Multiple repos
    // ========================================================================

    describe('multiple repos', () => {
        it('saves and loads schedules for multiple repos independently', async () => {
            const persistence = new ScheduleYamlPersistence(dataDir);

            await persistence.saveRepo('repo-aaa', [createSchedule({ id: 'sch_a', name: 'Repo A' })]);
            await persistence.saveRepo('repo-bbb', [
                createSchedule({ id: 'sch_b1', name: 'Repo B 1' }),
                createSchedule({ id: 'sch_b2', name: 'Repo B 2' }),
            ]);

            const loaded = await persistence.loadAll();
            expect(loaded.size).toBe(2);
            expect(loaded.get('repo-aaa')!).toHaveLength(1);
            expect(loaded.get('repo-bbb')!).toHaveLength(2);
        });
    });

    // ========================================================================
    // 6. Empty state
    // ========================================================================

    describe('empty state', () => {
        it('loadAll on fresh dataDir returns empty map', async () => {
            const persistence = new ScheduleYamlPersistence(dataDir);
            const loaded = await persistence.loadAll();
            expect(loaded.size).toBe(0);
        });

        it('loadRepoSchedules on missing dir returns []', async () => {
            const persistence = new ScheduleYamlPersistence(dataDir);
            const result = await persistence.loadRepoSchedules('nonexistent-repo');
            expect(result).toEqual([]);
        });
    });

    // ========================================================================
    // 10. Orphan cleanup in saveRepo
    // ========================================================================

    describe('orphan cleanup in saveRepo', () => {
        it('serializes concurrent saveRepo calls for the same repo', async () => {
            const persistence = new ScheduleYamlPersistence(dataDir);
            const repoId = 'repo-serialized';
            const schedA = createSchedule({ id: 'sch_serial_a', name: 'A' });
            const schedB = createSchedule({ id: 'sch_serial_b', name: 'B' });

            await Promise.all([
                persistence.saveRepo(repoId, [schedA]),
                persistence.saveRepo(repoId, [schedB]),
            ]);

            const loaded = await persistence.loadRepoSchedules(repoId);
            expect(loaded).toHaveLength(1);
            expect(loaded[0].id).toBe('sch_serial_b');
        });
    });

    // ========================================================================
    // 11. Corrupt file handling
    // ========================================================================

    describe('corrupt file handling', () => {
        it('skips invalid YAML and returns other valid entries', async () => {
            const persistence = new ScheduleYamlPersistence(dataDir);
            const repoId = 'repo-corrupt';

            // Save a valid entry
            await persistence.saveSchedule(repoId, createSchedule({ id: 'sch_valid', name: 'Valid' }));

            // Write a corrupt file directly
            const dir = getScheduleYamlDir(dataDir, repoId);
            fs.writeFileSync(path.join(dir, 'sch_corrupt.yaml'), ': invalid: yaml: [[[', 'utf-8');

            const loaded = await persistence.loadRepoSchedules(repoId);
            expect(loaded).toHaveLength(1);
            expect(loaded[0].id).toBe('sch_valid');
        });
    });

    // ========================================================================
    // 12. id mismatch guard
    // ========================================================================

    describe('id mismatch guard', () => {
        it('skips file where entry.id does not match filename stem', async () => {
            const persistence = new ScheduleYamlPersistence(dataDir);
            const repoId = 'repo-mismatch';

            // Write a file named sch_foo.yaml but entry.id = sch_bar
            const dir = getScheduleYamlDir(dataDir, repoId);
            fs.mkdirSync(dir, { recursive: true });
            const mismatchEntry = createSchedule({ id: 'sch_bar', name: 'Mismatch' });
            fs.writeFileSync(
                path.join(dir, 'sch_foo.yaml'),
                yaml.dump(mismatchEntry),
                'utf-8'
            );

            const loaded = await persistence.loadRepoSchedules(repoId);
            expect(loaded).toHaveLength(0);
        });
    });

    // ========================================================================
    // 14. All ScheduleEntry fields round-trip
    // ========================================================================

    describe('all ScheduleEntry fields round-trip', () => {
        it('persists all optional fields correctly', async () => {
            const persistence = new ScheduleYamlPersistence(dataDir);
            const repoId = 'repo-full';
            const entry = createSchedule({
                id: 'sch_full',
                targetType: 'script' as any,
                mode: 'ask' as any,
                outputFolder: '/tmp/out',
                model: 'gpt-4o',
                params: { env: 'prod', region: 'us-west' },
            });

            await persistence.saveSchedule(repoId, entry);
            const loaded = await persistence.loadRepoSchedules(repoId);

            expect(loaded).toHaveLength(1);
            expect(loaded[0]).toEqual(entry);
            expect(loaded[0].targetType).toBe('script');
            expect(loaded[0].mode).toBe('ask');
            expect(loaded[0].outputFolder).toBe('/tmp/out');
            expect(loaded[0].model).toBe('gpt-4o');
            expect(loaded[0].params).toEqual({ env: 'prod', region: 'us-west' });
        });
    });

    // ========================================================================
    // 15. Does not eagerly create directories
    // ========================================================================

    describe('does not eagerly create directories', () => {
        it('new ScheduleYamlPersistence does not create repos/ directory', async () => {
            const freshDir = createTempDir();
            const reposDir = path.join(freshDir, 'repos');
            expect(fs.existsSync(reposDir)).toBe(false);

            new ScheduleYamlPersistence(freshDir);
            expect(fs.existsSync(reposDir)).toBe(false);

            cleanupDir(freshDir);
        });
    });
});

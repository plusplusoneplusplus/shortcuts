/**
 * Owns schedule-specific export/import/wipe behavior for the admin storage
 * snapshot: per-repo `schedules/*.yaml` files on disk plus `schedule_runs`
 * rows in the SQLite process store. Kept next to schedule persistence so
 * schedule schema changes stay paired with their backup/restore behavior.
 * coc-native writes the YAML (js-yaml's exact output) and the run rows;
 * reading YAML back stays here.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import {
    countScheduleRuns,
    deleteAllScheduleRuns,
    importSnapshotScheduleRuns,
    snapshotScheduleRuns,
    writeSnapshotScheduleYamls,
} from '@plusplusoneplusplus/coc-native';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { ScheduleSnapshot } from '../storage/export-import-types';
import { getRepoDataPath } from '../paths';
import {
    getErrorMessage,
    isDirectory,
    listRepoDirs,
    readRepoRootPathFromQueueFile,
    skippedWarning,
} from '../storage/snapshot/snapshot-fs';

/** Plan describing schedule YAML files and directories a wipe would remove. */
export interface ScheduleWipePlan {
    scheduleFiles: string[];
    scheduleDirs: string[];
}

export class ScheduleSnapshotRepository {
    collect(dataDir: string, store: ProcessStore): { snapshots: ScheduleSnapshot[]; warnings: string[] } {
        const warnings: string[] = [];
        const runsByRepo = this.readScheduleRunsByRepo(store);
        const repoDirs = listRepoDirs(dataDir);
        const repoDirsById = new Map(repoDirs.map(repo => [repo.repoId, repo.dir]));
        const repoIds = new Set<string>([...repoDirs.map(repo => repo.repoId), ...runsByRepo.keys()]);
        const snapshots: ScheduleSnapshot[] = [];

        for (const repoId of [...repoIds].sort()) {
            const repoDir = repoDirsById.get(repoId) ?? path.join(dataDir, 'repos', repoId);
            const schedulesDir = getRepoDataPath(dataDir, repoId, 'schedules');
            const scheduleRuns = runsByRepo.get(repoId) ?? [];
            const schedules: unknown[] = [];

            if (isDirectory(schedulesDir)) {
                const yamlFiles = fs.readdirSync(schedulesDir)
                    .filter(f => f.endsWith('.yaml'))
                    .sort();

                for (const file of yamlFiles) {
                    const filePath = path.join(schedulesDir, file);
                    try {
                        const parsed = yaml.load(fs.readFileSync(filePath, 'utf-8'));
                        if (parsed && typeof parsed === 'object') {
                            schedules.push(parsed);
                        }
                    } catch (err) {
                        warnings.push(skippedWarning('schedule file', filePath, err));
                    }
                }
            }

            if (schedules.length > 0 || scheduleRuns.length > 0) {
                snapshots.push({
                    repoId,
                    repoRootPath: readRepoRootPathFromQueueFile(repoDir),
                    schedules,
                    scheduleRuns,
                });
            }
        }

        return { snapshots, warnings };
    }

    writeReplace(dataDir: string, store: ProcessStore, snapshots: ScheduleSnapshot[], errors: string[]): number {
        let written = 0;
        for (const snap of snapshots) {
            if (!snap.repoId) { continue; }
            try {
                const schedulesDir = getRepoDataPath(dataDir, snap.repoId, 'schedules');
                writeSnapshotScheduleYamls(schedulesDir, snap.schedules);
                importSnapshotScheduleRuns(store.getDatabase(), snap.repoId, snap.scheduleRuns);
                written++;
            } catch (err) {
                errors.push(`Failed to write schedule files for ${snap.repoId}: ${getErrorMessage(err)}`);
            }
        }
        return written;
    }

    writeMerge(dataDir: string, store: ProcessStore, snapshots: ScheduleSnapshot[], errors: string[]): number {
        let written = 0;
        for (const snap of snapshots) {
            if (!snap.repoId) { continue; }
            try {
                const schedulesDir = getRepoDataPath(dataDir, snap.repoId, 'schedules');
                writeSnapshotScheduleYamls(schedulesDir, snap.schedules, this.readExistingScheduleIds(schedulesDir));
                importSnapshotScheduleRuns(store.getDatabase(), snap.repoId, snap.scheduleRuns);
                written++;
            } catch (err) {
                errors.push(`Failed to merge schedule files for ${snap.repoId}: ${getErrorMessage(err)}`);
            }
        }
        return written;
    }

    planWipe(dataDir: string): ScheduleWipePlan {
        const scheduleFiles: string[] = [];
        const scheduleDirs: string[] = [];

        for (const repo of listRepoDirs(dataDir)) {
            const schedulesDir = path.join(repo.dir, 'schedules');
            if (!isDirectory(schedulesDir)) { continue; }
            const files = fs.readdirSync(schedulesDir)
                .filter(f => f.endsWith('.yaml'))
                .sort()
                .map(f => path.join(schedulesDir, f));
            scheduleFiles.push(...files);
            scheduleDirs.push(schedulesDir);
        }

        return { scheduleFiles, scheduleDirs };
    }

    executeWipe(plan: ScheduleWipePlan | undefined, errors: string[]): void {
        for (const filePath of plan?.scheduleFiles ?? []) {
            try {
                fs.unlinkSync(filePath);
            } catch (err) {
                errors.push(`Failed to delete ${filePath}: ${getErrorMessage(err)}`);
            }
        }

        for (const dir of plan?.scheduleDirs ?? []) {
            try {
                if (fs.existsSync(dir)) {
                    fs.rmSync(dir, { recursive: true, force: true });
                }
            } catch (err) {
                errors.push(`Failed to delete schedules dir ${dir}: ${getErrorMessage(err)}`);
            }
        }
    }

    countScheduleRuns(store: ProcessStore): number {
        try {
            return countScheduleRuns(store.getDatabase());
        } catch {
            return 0;
        }
    }

    deleteScheduleRuns(store: ProcessStore): void {
        try {
            deleteAllScheduleRuns(store.getDatabase());
        } catch {
            // The table may not exist for older stores.
        }
    }

    private readScheduleRunsByRepo(store: ProcessStore): Map<string, unknown[]> {
        try {
            return snapshotScheduleRuns(store.getDatabase());
        } catch {
            // The table may not exist for older stores.
            return new Map();
        }
    }

    private readExistingScheduleIds(schedulesDir: string): Set<string> {
        const existingIds = new Set<string>();
        if (!isDirectory(schedulesDir)) { return existingIds; }

        for (const file of fs.readdirSync(schedulesDir).filter(f => f.endsWith('.yaml'))) {
            try {
                const parsed = yaml.load(fs.readFileSync(path.join(schedulesDir, file), 'utf-8')) as { id?: unknown };
                if (typeof parsed?.id === 'string' && parsed.id) {
                    existingIds.add(parsed.id);
                }
            } catch {
                // Existing corrupt schedule files do not block merge import.
            }
        }

        return existingIds;
    }
}

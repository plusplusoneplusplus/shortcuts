/**
 * Schedules of old versions: a repo's `schedules.json` becomes one YAML file
 * per schedule, and is deleted once all are written. One that fails stays for
 * the next start.
 */
import * as fs from 'fs';
import * as path from 'path';
import { saveSchedule } from '@plusplusoneplusplus/coc-native';
import { getServerLogger } from '../logging/server-logger';

interface LegacySchedules {
    version: number;
    schedules?: { id: string; targetType?: string; mode?: string }[];
}

const unlessMissing = (error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') {throw error;}
};

export async function migrateSchedulesFromJson(dataDir: string): Promise<void> {
    const reposRoot = path.join(dataDir, 'repos');
    const repos = await fs.promises.readdir(reposRoot, { withFileTypes: true }).catch(unlessMissing) ?? [];
    for (const { name: repoId } of repos.filter(entry => entry.isDirectory())) {
        const file = path.join(reposRoot, repoId, 'schedules.json');
        try {
            const raw = await fs.promises.readFile(file, 'utf-8').catch(unlessMissing);
            if (raw === undefined) {continue;}
            const { version, schedules = [] } = JSON.parse(raw) as LegacySchedules;
            if (![1, 2, 3].includes(version)) {
                getServerLogger().warn({ repoId, version }, '[Schedules] Not migrating a schedules.json of an unknown version');
                continue;
            }
            for (const schedule of schedules) {
                if (version === 1) {schedule.targetType ||= 'prompt';}
                if (version < 3) {schedule.mode ||= 'autopilot';}
                await saveSchedule(dataDir, repoId, schedule);
            }
            await fs.promises.unlink(file);
            getServerLogger().info({ repoId, count: schedules.length }, '[Schedules] Migrated schedules from JSON to YAML');
        } catch (err) {
            getServerLogger().warn({ err, repoId }, '[Schedules] Schedule JSON migration failed');
        }
    }
}

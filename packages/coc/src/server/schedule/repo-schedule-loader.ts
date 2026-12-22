/**
 * Scans <workspaceRoot>/.github/schedules/*.yaml (and *.yml) and turns each
 * file into a ScheduleEntry with source: 'repo'.
 *
 * This is the IO shell: it lists and reads the files and parses the YAML
 * (js-yaml); coc-native's `repoScheduleFromFile` decides what each document
 * means (id `repo:<stem>`, the `on:` block, defaults, the status override).
 */

import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { repoScheduleFromFile, repoScheduleId } from '@plusplusoneplusplus/coc-native';
import type { ScheduleEntry, RepoScheduleOverrides } from './schedule-manager-types';
import { getServerLogger } from '../logging/server-logger';

// ============================================================================
// Public API
// ============================================================================

/**
 * Returns the absolute path to the .github/schedules/ directory for a workspace.
 */
export function getRepoScheduleDir(workspaceRoot: string): string {
    return path.join(workspaceRoot, '.github', 'schedules');
}

/**
 * Load all repo-defined schedules from <workspaceRoot>/.github/schedules/.
 * Applies runtime status overrides (pause/resume state) on top of the file defaults.
 * Returns an empty array if the directory does not exist. Directory scan
 * failures reject so callers can keep their previous in-memory schedules.
 */
export async function loadRepoSchedulesAsync(
    workspaceRoot: string,
    overrides: RepoScheduleOverrides = {},
): Promise<ScheduleEntry[]> {
    const scheduleDir = getRepoScheduleDir(workspaceRoot);

    let files: string[];
    try {
        files = (await fs.promises.readdir(scheduleDir))
            .filter(f => f.endsWith('.yaml') || f.endsWith('.yml'));
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw err;
    }

    const result: ScheduleEntry[] = [];

    for (const file of files.sort()) {
        const filePath = path.join(scheduleDir, file);
        try {
            const raw = await fs.promises.readFile(filePath, 'utf-8');
            const parsed = yaml.load(raw);
            const override = overrides[repoScheduleId(file)];
            const loaded = repoScheduleFromFile(file, parsed, override?.status);
            if (loaded.kind === 'top-level-triggers') {
                getServerLogger().warn({ filePath }, '[RepoScheduleLoader] Skipping schedule with top-level cron/events; move them under on: (schedule, pull_request, ...)');
                continue;
            }
            if (loaded.kind === 'invalid-on') {
                getServerLogger().warn({ filePath, error: loaded.error }, '[RepoScheduleLoader] Skipping schedule with an invalid on: block');
                continue;
            }
            if (loaded.kind !== 'entry') continue;
            const { entry } = loaded;
            result.push({
                id: entry.id,
                name: entry.name,
                target: entry.target,
                cron: entry.cron,
                api: override?.api,
                ...(entry.events ? { events: entry.events as unknown as ScheduleEntry['events'] } : {}),
                params: entry.params as Record<string, string>,
                onFailure: entry.onFailure as ScheduleEntry['onFailure'],
                status: entry.status as ScheduleEntry['status'],
                createdAt: entry.createdAt,
                targetType: entry.targetType as ScheduleEntry['targetType'],
                outputFolder: entry.outputFolder,
                model: entry.model,
                mode: entry.mode as ScheduleEntry['mode'],
                provider: entry.provider as ScheduleEntry['provider'],
                ...(entry.chatPolicy ? { chatPolicy: entry.chatPolicy } : {}),
                source: 'repo',
            });
        } catch (err) {
            getServerLogger().warn(
                { err, filePath },
                '[RepoScheduleLoader] Failed to parse repo schedule YAML',
            );
        }
    }

    return result;
}

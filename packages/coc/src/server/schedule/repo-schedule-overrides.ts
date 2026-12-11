/**
 * Persists machine-local state for repo-sourced schedules (from .github/schedules/).
 * Repo schedules are git-managed, so the status (active/paused) and the API
 * trigger's token hash live here instead of in the checked-in YAML.
 *
 * Storage: ~/.coc/repos/<workspaceId>/repo-schedule-overrides.json
 */

import * as fs from 'fs';
import { atomicWriteJson } from '../shared/fs-utils';
import { getRepoDataPath } from '../paths';
import type { ScheduleApiTrigger, ScheduleStatus } from './schedule-manager-types';

// ============================================================================
// Types
// ============================================================================

export interface RepoScheduleOverride {
    status?: ScheduleStatus;
    api?: ScheduleApiTrigger;
}

export interface RepoScheduleOverrides {
    [scheduleId: string]: RepoScheduleOverride;
}

// ============================================================================
// RepoScheduleOverrideStore
// ============================================================================

export class RepoScheduleOverrideStore {
    private readonly dataDir: string;

    constructor(dataDir: string) {
        this.dataDir = dataDir;
    }

    load(repoId: string): RepoScheduleOverrides {
        const filePath = getRepoDataPath(this.dataDir, repoId, 'repo-schedule-overrides.json');
        try {
            if (!fs.existsSync(filePath)) return {};
            const raw = fs.readFileSync(filePath, 'utf-8');
            return JSON.parse(raw) as RepoScheduleOverrides;
        } catch {
            return {};
        }
    }

    save(repoId: string, overrides: RepoScheduleOverrides): void {
        const filePath = getRepoDataPath(this.dataDir, repoId, 'repo-schedule-overrides.json');
        atomicWriteJson(filePath, overrides);
    }

    setStatus(repoId: string, scheduleId: string, status: ScheduleStatus): void {
        this.patch(repoId, scheduleId, { status });
    }

    /** Store or clear (`undefined`) the API trigger for a repo schedule. */
    setApi(repoId: string, scheduleId: string, api: ScheduleApiTrigger | undefined): void {
        this.patch(repoId, scheduleId, { api });
    }

    remove(repoId: string, scheduleId: string): void {
        const overrides = this.load(repoId);
        if (!(scheduleId in overrides)) return;
        delete overrides[scheduleId];
        this.save(repoId, overrides);
    }

    private patch(repoId: string, scheduleId: string, changes: RepoScheduleOverride): void {
        const overrides = this.load(repoId);
        const next: RepoScheduleOverride = { ...overrides[scheduleId], ...changes };
        if (!next.api) delete next.api;
        if (!next.status) delete next.status;
        if (Object.keys(next).length === 0) delete overrides[scheduleId];
        else overrides[scheduleId] = next;
        this.save(repoId, overrides);
    }
}

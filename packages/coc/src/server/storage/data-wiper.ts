/**
 * Wipes all runtime/persistent data while preserving system configuration
 * files. Dry-run and execution share the same storage-domain wipe plan.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import {
    applyStorageWipePlanSummary,
    buildStorageWipePlan,
    executeStorageWipePlan,
} from './storage-snapshot-domains';

// ============================================================================
// Types
// ============================================================================

export interface WipeOptions {
    /** Dry-run mode: compute summary without actually deleting data. */
    dryRun?: boolean;
}

export interface WipeResult {
    deletedProcesses: number;
    deletedWorkspaces: number;
    deletedQueues: number;
    deletedSchedules: number;
    deletedGitOps: number;
    deletedRepoPreferences: number;
    deletedPreferences: boolean;
    deletedSandboxLocalFiles: boolean;
    preservedFiles: string[];
    errors: string[];
}

// ============================================================================
// DataWiper
// ============================================================================

export class DataWiper {
    constructor(
        private readonly dataDir: string,
        private readonly store: ProcessStore,
        private readonly beforeWipe?: () => Promise<void | (() => void)>,
    ) {}

    /**
     * Get a dry-run summary of what would be deleted.
     */
    async getDryRunSummary(): Promise<WipeResult> {
        return this.doWipe({ dryRun: true });
    }

    /**
     * Wipe all runtime data. Returns a summary of what was deleted.
     */
    async wipeData(options: WipeOptions = {}): Promise<WipeResult> {
        return this.doWipe(options);
    }

    private async doWipe(options: WipeOptions): Promise<WipeResult> {
        const { dryRun = false } = options;
        const plan = await buildStorageWipePlan({
            dataDir: this.dataDir,
            store: this.store,
        });
        const result = createEmptyWipeResult();
        applyStorageWipePlanSummary(result, plan);
        const sandboxLocalFiles = path.join(this.dataDir, 'sandbox-local-files');
        result.deletedSandboxLocalFiles = fs.existsSync(sandboxLocalFiles);

        if (!dryRun) {
            const release = await this.beforeWipe?.();
            try {
                await executeStorageWipePlan({
                    dataDir: this.dataDir,
                    store: this.store,
                }, plan, result);
                try {
                    await fs.promises.rm(sandboxLocalFiles, { recursive: true, force: true });
                } catch {
                    result.errors.push('Failed to delete private sandbox local files');
                }
                try {
                    // The chats as they were before coc-server took the database over.
                    for (const backup of ['processes.db.before-rust', 'processes.db.before-postgres']) {
                        await fs.promises.rm(path.join(this.dataDir, backup), { force: true });
                    }
                } catch {
                    result.errors.push('Failed to delete the chat database backup');
                }
            } finally { if (typeof release === 'function') release(); }
        }

        return result;
    }
}

function createEmptyWipeResult(): WipeResult {
    return {
        deletedProcesses: 0,
        deletedWorkspaces: 0,
        deletedQueues: 0,
        deletedSchedules: 0,
        deletedGitOps: 0,
        deletedRepoPreferences: 0,
        deletedPreferences: false,
        deletedSandboxLocalFiles: false,
        preservedFiles: [],
        errors: [],
    };
}

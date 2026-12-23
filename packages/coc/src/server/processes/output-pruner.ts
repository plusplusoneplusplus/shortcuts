/**
 * Cleans up orphaned output files under per-repo outputs/ directories when
 * processes are removed, cleared, or pruned. Also purges stale queue.json entries.
 * The file work runs natively (`cleanupOrphanOutputs`, `cleanupStaleQueueEntries`).
 */

import * as fs from 'fs/promises';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { ProcessChangeCallback } from '@plusplusoneplusplus/forge';
import { cleanupOrphanOutputs, cleanupStaleQueueEntries } from '@plusplusoneplusplus/coc-native';

async function getAllProcessIds(store: ProcessStore): Promise<Set<string>> {
    return new Set(await store.getProcessIds());
}

export class OutputPruner {
    private readonly store: ProcessStore;
    private readonly dataDir: string;
    private previousChangeCallback?: ProcessChangeCallback;
    private listening = false;

    constructor(store: ProcessStore, dataDir: string) {
        this.store = store;
        this.dataDir = dataDir;
    }

    /**
     * Scan all per-repo outputs/ directories, delete files not matching any
     * process ID in the store. Returns the number of orphaned files deleted.
     */
    async cleanupOrphans(): Promise<number> {
        return cleanupOrphanOutputs(this.dataDir, await getAllProcessIds(this.store));
    }

    /**
     * Delete the output file for a single process.
     * Uses the stored rawStdoutFilePath if available, otherwise no-op.
     */
    async deleteOutputFile(processId: string): Promise<void> {
        try {
            const proc = await this.store.getProcess(processId);
            if (proc?.rawStdoutFilePath) {
                await fs.unlink(proc.rawStdoutFilePath);
            }
        } catch {
            // Ignore if already deleted or process not found
        }
    }

    /**
     * Purge stale entries from queue.json whose process IDs no longer exist in the store.
     * Returns the number of stale entries removed.
     */
    async cleanupStaleQueueEntries(): Promise<number> {
        return cleanupStaleQueueEntries(this.dataDir, await getAllProcessIds(this.store));
    }

    /**
     * Subscribe to store events for automatic cleanup.
     * Wraps any existing onProcessChange callback.
     */
    startListening(): void {
        if (this.listening) { return; }
        this.listening = true;
        this.previousChangeCallback = this.store.onProcessChange;

        this.store.onProcessChange = (event) => {
            this.previousChangeCallback?.(event);

            switch (event.type) {
                case 'process-removed':
                    if (event.process?.rawStdoutFilePath) {
                        fs.unlink(event.process.rawStdoutFilePath).catch(() => {});
                    }
                    break;
                case 'processes-cleared':
                    this.cleanupOrphans().catch(() => {});
                    break;
            }
        };
    }

    /**
     * Unsubscribe from store events, restoring the previous callback.
     */
    stopListening(): void {
        if (!this.listening) { return; }
        this.listening = false;
        this.store.onProcessChange = this.previousChangeCallback;
        this.previousChangeCallback = undefined;
    }
}

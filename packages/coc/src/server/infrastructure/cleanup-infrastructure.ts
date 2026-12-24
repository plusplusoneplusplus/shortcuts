/**
 * Creates and wires up the OutputPruner and StaleTaskDetector used by the
 * execution server.
 */

import { storeOwner } from '@plusplusoneplusplus/coc-native';
import { OutputPruner } from '../processes/output-pruner';
import { StaleTaskDetector } from '../processes/stale-task-detector';
import type { TaskWork } from '../processes/end-force-failed';
import { getServerLogger } from '../logging/server-logger';
import type { BackgroundScheduler } from '../schedule/background-scheduler';
import type { ProcessStore, TaskQueueManager } from '@plusplusoneplusplus/forge';

// ============================================================================
// Types
// ============================================================================

export interface CleanupInfrastructure {
    outputPruner: OutputPruner;
    staleDetector: StaleTaskDetector;
}

// ============================================================================
// Factory
// ============================================================================

/**
 * @param dataDir     - Root data directory (e.g. `~/.coc/`).
 */
export function createCleanupInfrastructure(
    store: ProcessStore,
    dataDir: string,
    queueFacade: TaskQueueManager,
    scheduler: BackgroundScheduler,
    work: TaskWork,
): CleanupInfrastructure {
    const outputPruner = new OutputPruner(store, dataDir);

    const staleDetector = new StaleTaskDetector(queueFacade, store, { work });
    // coc-server looks for tasks that hang itself.
    if (storeOwner('running_work') === 'node') {staleDetector.start(scheduler);}

    outputPruner.startListening();
    outputPruner.cleanupOrphans().catch((err) => {
        getServerLogger().warn({ err }, '[OutputPruner] orphan cleanup failed');
    });
    outputPruner.cleanupStaleQueueEntries().catch((err) => {
        getServerLogger().warn({ err }, '[OutputPruner] stale queue cleanup failed');
    });

    return { outputPruner, staleDetector };
}

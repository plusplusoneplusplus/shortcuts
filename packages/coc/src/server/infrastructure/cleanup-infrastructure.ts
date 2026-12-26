/**
 * Creates and wires up the OutputPruner used by the execution server.
 */

import { OutputPruner } from '../processes/output-pruner';
import { getServerLogger } from '../logging/server-logger';
import type { ProcessStore } from '@plusplusoneplusplus/forge';

// ============================================================================
// Types
// ============================================================================

export interface CleanupInfrastructure {
    outputPruner: OutputPruner;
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
): CleanupInfrastructure {
    const outputPruner = new OutputPruner(store, dataDir);

    outputPruner.startListening();
    outputPruner.cleanupOrphans().catch((err) => {
        getServerLogger().warn({ err }, '[OutputPruner] orphan cleanup failed');
    });
    outputPruner.cleanupStaleQueueEntries().catch((err) => {
        getServerLogger().warn({ err }, '[OutputPruner] stale queue cleanup failed');
    });

    return { outputPruner };
}

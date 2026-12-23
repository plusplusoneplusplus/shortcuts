/**
 * Creates the {@link TurnPerformanceStore} against the process store's shared
 * SQLite database.
 */

import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { TurnPerformanceStore } from '@plusplusoneplusplus/coc-native';

// ============================================================================
// Types
// ============================================================================

export interface TurnPerformanceInfrastructure {
    turnPerformanceStore: TurnPerformanceStore;
    /** Close owned resources. Call on server shutdown. */
    dispose: () => void;
}

// ============================================================================
// Factory
// ============================================================================

/**
 * @param dataDir - Root data directory (e.g. `~/.coc/`).
 * @param store   - Process store whose SQLite database holds the table.
 */
export function createTurnPerformanceInfrastructure(
    dataDir: string,
    store: ProcessStore,
): TurnPerformanceInfrastructure {
    const db = store.getDatabase();

    const turnPerformanceStore = new TurnPerformanceStore(db, (event, err) => getLogger().warn(
        LogCategory.AI,
        `[TurnPerformanceStore] Failed to record turn event ${event.id}: ${err instanceof Error ? err.message : String(err)}`,
    ));

    // The process store owns the shared database; nothing to close here.
    const dispose = (): void => {};

    return { turnPerformanceStore, dispose };
}

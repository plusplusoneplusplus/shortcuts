/**
 * Creates the schedule-related objects (ScheduleYamlPersistence,
 * SqliteScheduleRunPersistence, RepoScheduleOverrideStore, ScheduleManager)
 * used by the execution server and returns them as a plain object.
 */

import type { TaskQueueManager } from '@plusplusoneplusplus/forge';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { ScheduleYamlPersistence } from '../schedule/schedule-yaml-persistence';
import { SqliteScheduleRunPersistence } from '../schedule/sqlite-schedule-run-persistence';
import { ScheduleManager } from '../schedule/schedule-manager';
import { RepoScheduleOverrideStore } from '../schedule/repo-schedule-overrides';
import type { BackgroundScheduler } from '../schedule/background-scheduler';
import type { NativeWatchServiceLike } from '../shared/native-watch-service';

// ============================================================================
// Types
// ============================================================================

export interface ScheduleInfrastructure {
    scheduleManager: ScheduleManager;
    scheduleRunPersistence: SqliteScheduleRunPersistence;
    /** Close owned resources. Call on server shutdown. */
    dispose: () => void;
}

// ============================================================================
// Factory
// ============================================================================

/**
 * Creates and wires up the schedule infrastructure required by the execution
 * server. Persisted schedule state is restored before returning.
 *
 * @param dataDir     - Root data directory (e.g. `~/.coc/`).
 * @param queueFacade - Aggregate queue facade used by the schedule manager to
 *                      enqueue triggered jobs.
 * @param store       - Process store instance (its SQLite database is shared).
 */
export async function createScheduleInfrastructure(
    dataDir: string,
    queueFacade: TaskQueueManager,
    store: ProcessStore,
    watchService?: NativeWatchServiceLike,
    scheduler?: BackgroundScheduler,
): Promise<ScheduleInfrastructure> {
    const db = store.getDatabase();

    const schedulePersistence = new ScheduleYamlPersistence(dataDir);
    await schedulePersistence.migrateAllFromJson(); // non-destructive, idempotent
    const scheduleRunPersistence = new SqliteScheduleRunPersistence(db);
    const scheduleOverrideStore = new RepoScheduleOverrideStore(dataDir);
    const scheduleManager = new ScheduleManager(
        schedulePersistence,
        queueFacade,
        scheduleOverrideStore,
        dataDir,
        watchService,
        scheduler,
    );
    await scheduleManager.restore();
    scheduleManager.restoreRunHistory(scheduleRunPersistence);

    // The process store owns the shared database; nothing to close here.
    const dispose = (): void => {};

    return { scheduleManager, scheduleRunPersistence, dispose };
}

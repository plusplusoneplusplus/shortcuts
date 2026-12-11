/**
 * Creates the schedule-related objects (ScheduleYamlPersistence,
 * SqliteScheduleRunPersistence, RepoScheduleOverrideStore, ScheduleManager,
 * the repo-event poller) used by the execution server and returns them as a
 * plain object.
 */

import type { TaskQueueManager } from '@plusplusoneplusplus/forge';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { ScheduleYamlPersistence } from '../schedule/schedule-yaml-persistence';
import { SqliteScheduleRunPersistence } from '../schedule/sqlite-schedule-run-persistence';
import { ScheduleManager } from '../schedule/schedule-manager';
import { RepoScheduleOverrideStore } from '../schedule/repo-schedule-overrides';
import { BackgroundScheduler } from '../schedule/background-scheduler';
import { RepoEventStore } from '../schedule/repo-events/repo-event-store';
import { createScheduleItemChats } from '../schedule/schedule-item-chats';
import { RepoEventPoller, type RepoResolution } from '../schedule/repo-events/repo-event-poller';
import { parseGitHubRemoteUrl, readGitOriginRemote } from '../work-items/work-item-sync-github-repo';
import { readProvidersConfig } from '../providers/providers-config';
import type { NativeWatchServiceLike } from '../shared/native-watch-service';

// ============================================================================
// Types
// ============================================================================

export interface ScheduleInfrastructure {
    scheduleManager: ScheduleManager;
    scheduleRunPersistence: SqliteScheduleRunPersistence;
    repoEventPoller: RepoEventPoller;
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
    const jobs = scheduler ?? new BackgroundScheduler();
    const scheduleManager = new ScheduleManager(
        schedulePersistence,
        queueFacade,
        scheduleOverrideStore,
        dataDir,
        watchService,
        jobs,
    );
    await scheduleManager.restore();
    scheduleManager.restoreRunHistory(scheduleRunPersistence);

    const repoEventStore = new RepoEventStore(db);
    scheduleManager.useItemChats(createScheduleItemChats({
        map: repoEventStore,
        processStore: store,
        queueManager: queueFacade,
    }));
    const repoEventPoller = new RepoEventPoller({
        scheduler: jobs,
        store: repoEventStore,
        listSchedules: () => scheduleManager.listAllSchedules(),
        fireEvent: (repoId, scheduleId, fire) => scheduleManager.fireEvent(repoId, scheduleId, fire),
        resolveRepo: repoId => resolveGitHubRepo(scheduleManager.getWorkspacePath(repoId)),
        getToken: async () => (await readProvidersConfig(dataDir)).providers.github?.token,
    });
    scheduleManager.on('change', event => {
        if (event.type === 'schedule-removed') repoEventStore.removeSchedule(event.repoId, event.scheduleId);
    });
    repoEventPoller.start();

    // The process store owns the shared database; only the poll job needs stopping.
    const dispose = (): void => repoEventPoller.stop();

    return { scheduleManager, scheduleRunPersistence, repoEventPoller, dispose };
}

/** The GitHub repo behind a workspace's origin remote. */
async function resolveGitHubRepo(rootPath: string | undefined): Promise<RepoResolution> {
    if (!rootPath) return { ok: false, reason: 'Workspace folder is not known yet' };
    const remote = await readGitOriginRemote(rootPath);
    if (!remote) return { ok: false, reason: 'This repo has no origin remote' };
    const parsed = parseGitHubRemoteUrl(remote);
    if (!parsed) return { ok: false, reason: 'Repo events need a github.com origin remote' };
    return { ok: true, ref: { owner: parsed.owner, repo: parsed.repo } };
}

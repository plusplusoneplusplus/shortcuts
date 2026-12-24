/**
 * Creates the schedule-related objects (ScheduleYamlPersistence,
 * the schedule run store, the repo schedule override store, ScheduleManager,
 * the repo-event poller) used by the execution server and returns them as a
 * plain object.
 */

import type { TaskQueueManager } from '@plusplusoneplusplus/forge';
import { resolveAdoAccessTokenValue } from '@plusplusoneplusplus/coc-native';
import { ProviderFactory } from '@plusplusoneplusplus/coc-native';
import { getServerLogger } from '../logging/server-logger';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { ScheduleYamlPersistence } from '../schedule/schedule-yaml-persistence';
import { NativeRepoScheduleOverrideStore, NativeScheduleRunStore, storeOwner } from '@plusplusoneplusplus/coc-native';
import { FrontScheduleManager } from '../schedule/front-schedules';
import { ScheduleManager } from '../schedule/schedule-manager';
import type {
    RepoScheduleOverrideStore, ScheduleApiTrigger, ScheduleRunRecord, ScheduleRunStore, ScheduleStatus,
} from '../schedule/schedule-manager-types';
import { BackgroundScheduler } from '../schedule/background-scheduler';
import { parseGitHubOrigin, RepoEventStore, type RepoEventSource } from '@plusplusoneplusplus/coc-native';
import type { RepoEventSkip } from '@plusplusoneplusplus/coc-shared/coc';
import { createScheduleItemChats } from '../schedule/schedule-item-chats';
import { RepoEventPoller, type RepoResolution } from '../schedule/repo-events/repo-event-poller';
import { readGitOriginRemote } from '../git/github-remote';
import { getAccountsService, githubTokenFor } from '../accounts/accounts-service';
import type { NativeWatchServiceLike } from '../shared/native-watch-service';

// ============================================================================
// Types
// ============================================================================

export interface ScheduleInfrastructure {
    scheduleManager: ScheduleManager;
    scheduleRunPersistence: ScheduleRunStore;
    repoEventPoller: Pick<RepoEventPoller, 'status' | 'skips'>;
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
    await schedulePersistence.store.open()
        .catch(error => getServerLogger().warn({ err: error }, 'coc-server did not open the schedules store'));
    await schedulePersistence.migrateAllFromJson(); // non-destructive, idempotent
    const scheduleRunPersistence: ScheduleRunStore = new NativeScheduleRunStore<ScheduleRunRecord>(db);
    const scheduleOverrideStore: RepoScheduleOverrideStore = new NativeRepoScheduleOverrideStore<ScheduleStatus, ScheduleApiTrigger>(dataDir);
    const jobs = scheduler ?? new BackgroundScheduler();
    const parts: ConstructorParameters<typeof ScheduleManager> = [
        schedulePersistence,
        queueFacade,
        scheduleOverrideStore,
        dataDir,
        watchService,
        jobs,
    ];
    const scheduleManager = storeOwner('schedule_runs') === 'server'
        ? new FrontScheduleManager(parts, dataDir)
        : new ScheduleManager(...parts);
    await scheduleManager.restore();
    scheduleManager.restoreRunHistory(scheduleRunPersistence);

    const repoEventStore = new RepoEventStore<RepoEventSkip>(db);
    scheduleManager.useItemChats(createScheduleItemChats({
        map: repoEventStore,
        processStore: store,
        queueManager: queueFacade,
    }));
    scheduleManager.on('change', event => {
        if (event.type === 'schedule-removed') repoEventStore.removeSchedule(event.repoId, event.scheduleId);
    });
    if (scheduleManager instanceof FrontScheduleManager) {
        // coc-server watches the repos.
        const repoEventPoller = {
            status: (repoId: string) => scheduleManager.repoEventStatus(repoId),
            skips: (repoId: string, scheduleId: string) => repoEventStore.listSkips(repoId, scheduleId),
        };
        return { scheduleManager, scheduleRunPersistence, repoEventPoller, dispose: () => {} };
    }
    const repoEventPoller = new RepoEventPoller({
        scheduler: jobs,
        store: repoEventStore,
        listSchedules: () => scheduleManager.listAllSchedules(),
        fireEvent: (repoId, scheduleId, fire) => scheduleManager.fireEvent(repoId, scheduleId, fire),
        resolveRepo: repoId => resolveRepoSource(scheduleManager.getWorkspacePath(repoId)),
        getToken: (source, repoId) => readRepoToken(dataDir, source, repoId),
    });
    repoEventPoller.start();

    // The process store owns the shared database; only the poll job needs stopping.
    const dispose = (): void => repoEventPoller.stop();

    return { scheduleManager, scheduleRunPersistence, repoEventPoller, dispose };
}

/** The GitHub or Azure DevOps repo behind a workspace's origin remote. */
async function resolveRepoSource(rootPath: string | undefined): Promise<RepoResolution> {
    if (!rootPath) return { ok: false, reason: 'Workspace folder is not known yet' };
    const remote = await readGitOriginRemote(rootPath);
    if (!remote) return { ok: false, reason: 'This repo has no origin remote' };
    const github = parseGitHubOrigin(remote);
    if (github) return { ok: true, source: { provider: 'github', owner: github.owner, repo: github.repo } };
    const ado = ProviderFactory.parseAdoRemote(remote);
    if (ado) return { ok: true, source: { provider: 'ado', ...ado } };
    return { ok: false, reason: 'Repo events need a github.com or Azure DevOps origin remote' };
}

/** The token of the account connected for this repo; undefined when there is none. */
async function readRepoToken(dataDir: string, source: RepoEventSource, repoId: string): Promise<string | undefined> {
    const remoteUrl = source.provider === 'github'
        ? `https://github.com/${source.owner}/${source.repo}`
        : `${source.orgUrl.replace(/\/+$/, '')}/${source.project}/_git/${source.repo}`;
    try {
        if (source.provider === 'github') return await githubTokenFor(dataDir, { remoteUrl, repoId });
        const { adoAccount } = await getAccountsService(dataDir).credentialsFor({ remoteUrl, repoId });
        return await resolveAdoAccessTokenValue({ dataDir, account: adoAccount }) || undefined;
    } catch (err) {
        getServerLogger().debug({ err }, `[RepoEventPoller] No ${source.provider} token`);
        return undefined;
    }
}

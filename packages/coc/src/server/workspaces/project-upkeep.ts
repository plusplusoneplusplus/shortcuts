/**
 * What keeps projects tidy without anyone asking: moving repo chats into their
 * project, archiving resolved threads, and thread reminders. This process runs
 * the jobs, or `coc-server` does with `COC_STORE_OWNER_PROJECTS=server`
 * (`rust/server/src/services/project_upkeep.rs`, which also resolves the threads
 * of `processes/thread-auto-resolve.ts`); then this process only says
 * when projects changed and answers what coc-server asks.
 */

import { internalChannel, storeOwner, type StoreOwner } from '@plusplusoneplusplus/coc-native';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { BackgroundScheduler } from '../schedule/background-scheduler';
import type { FrontRegistration } from '../front-events';
import { createProjectChatReconciler, PROJECT_CHATS_RECONCILE_MS, type ProjectChatOwnershipDeps, type ReconcileResult } from './project-chat-ownership';
import {
    archiveResolvedThreads, pullRequestTaskIdsFromDatabase, RESOLVED_THREAD_ARCHIVE_EVERY_MS, type ResolvedThreadArchiverDeps,
} from './resolved-thread-archiver';
import { threadReminderJob, type ThreadReminderSweepDeps } from './thread-reminders';

/** Longer than moving every chat of a large database takes. */
const RECONCILE_TIMEOUT_MS = 10 * 60 * 1000;

export interface ProjectUpkeepDeps {
    dataDir: string;
    store: ProcessStore;
    canvasStore: NonNullable<ProjectChatOwnershipDeps['canvasStore']>;
    scheduler: Pick<BackgroundScheduler, 'register'> | undefined;
    /** Live `chat.resolvedThreadArchive` settings. */
    archiveSettings: ResolvedThreadArchiverDeps['settings'];
    /** The chats running or waiting in a project's queue. */
    activeChats: NonNullable<ResolvedThreadArchiverDeps['readActiveIds']>;
    /** Threads whose reminder was due came back. */
    onRemindersDue: NonNullable<ThreadReminderSweepDeps['onDue']>;
    log(message: string): void;
}

export interface ProjectUpkeep {
    /** Bring chat ownership in line with the projects; errors are logged. */
    reconcileChats(): Promise<void>;
    /** What `coc-server` asks and tells while it runs the jobs. */
    front: FrontRegistration;
}

/** Starts the jobs where they belong, and moves the chats once now. */
export function startProjectUpkeep(deps: ProjectUpkeepDeps, owner: StoreOwner = storeOwner('projects')): ProjectUpkeep {
    const { dataDir, store, canvasStore, scheduler, log } = deps;
    const reconcileChats = createProjectChatReconciler({ dataDir, store, canvasStore, log }, owner === 'server'
        ? () => internalChannel().call<ReconcileResult>('projects', 'reconcile_chats', {}, RECONCILE_TIMEOUT_MS)
        : undefined);
    void reconcileChats();
    if (owner === 'node') {
        scheduler?.register(threadReminderJob({
            dataDir, store: store as unknown as ThreadReminderSweepDeps['store'], onDue: deps.onRemindersDue,
        }));
        scheduler?.register({
            id: 'project-chats:reconcile',
            when: { every: PROJECT_CHATS_RECONCILE_MS },
            enabled: () => true,
            run: async () => { await reconcileChats(); },
        });
        // Shortly after start, then daily.
        for (const when of [{ after: 60 * 1000 }, { every: RESOLVED_THREAD_ARCHIVE_EVERY_MS }]) {
            scheduler?.register({
                id: `project-threads:archive-resolved:${'after' in when ? 'start' : 'daily'}`,
                when,
                run: async signal => {
                    await archiveResolvedThreads({
                        dataDir,
                        store: store as unknown as ResolvedThreadArchiverDeps['store'],
                        settings: deps.archiveSettings,
                        readActiveIds: deps.activeChats,
                        pullRequestTaskIds: taskIds => pullRequestTaskIdsFromDatabase(store.getDatabase?.(), taskIds),
                        log,
                    }, signal);
                },
            });
        }
    }
    return {
        reconcileChats,
        front: {
            events: {
                /** Threads came back from a reminder; `threadIds` is a JSON list. */
                'thread-reminders-due': {
                    fields: ['projectId', 'threadIds'],
                    handle: ({ projectId, threadIds }) => deps.onRemindersDue(projectId, JSON.parse(threadIds) as string[]),
                },
            },
            queries: {
                /** When resolved threads are archived. */
                'thread-archive-settings': async () => deps.archiveSettings(),
                /** The chats running or waiting in a project's queue, which are never archived. */
                'active-chats': async ({ projectId }) =>
                    typeof projectId === 'string' && projectId ? [...await deps.activeChats(projectId)] : undefined,
            },
        },
    };
}

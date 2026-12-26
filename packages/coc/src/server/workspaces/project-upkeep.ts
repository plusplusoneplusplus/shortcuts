/**
 * What keeps projects tidy without anyone asking: moving repo chats into their
 * project, archiving and resolving threads, and thread reminders. coc-server
 * runs the jobs (`rust/server/src/services/project_upkeep.rs`); this process
 * says when projects changed and answers what coc-server asks.
 */

import { internalChannel } from '@plusplusoneplusplus/coc-native';
import type { FrontRegistration } from '../front-events';

/** Longer than moving every chat of a large database takes. */
const RECONCILE_TIMEOUT_MS = 10 * 60 * 1000;

export interface ProjectUpkeepDeps {
    /** Live `chat.resolvedThreadArchive` settings. */
    archiveSettings: () => { enabled: boolean; days: number };
    /** The chats running or waiting in a project's queue. */
    activeChats: (projectId: string) => Promise<Iterable<string>> | Iterable<string>;
    /** Threads whose reminder was due came back. */
    onRemindersDue: (projectId: string, threadIds: string[]) => void;
    log(message: string): void;
}

export interface ProjectUpkeep {
    /** Bring chat ownership in line with the projects; errors are logged. */
    reconcileChats(): Promise<void>;
    /** What `coc-server` asks and tells while it runs the jobs. */
    front: FrontRegistration;
}

/** Moves the chats once now. */
export function startProjectUpkeep(deps: ProjectUpkeepDeps): ProjectUpkeep {
    let running: Promise<void> | undefined;
    let again = false;
    /** One at a time: a call while one runs queues a single follow-up, so a burst of project edits costs at most two. */
    const reconcileChats = () => {
        if (running) {
            again = true;
            return running;
        }
        running = (async () => {
            do {
                again = false;
                await internalChannel().call('projects', 'reconcile_chats', {}, RECONCILE_TIMEOUT_MS)
                    .catch((error: unknown) => deps.log(`[project-chats] reconcile failed: ${error instanceof Error ? error.message : String(error)}`));
            } while (again);
        })().finally(() => { running = undefined; });
        return running;
    };
    void reconcileChats();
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

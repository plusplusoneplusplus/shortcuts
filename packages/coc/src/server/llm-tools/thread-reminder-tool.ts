/**
 * A project orchestrator's tools over its project's threads. The project id
 * is bound by the server.
 *
 * `set_thread_reminder` sets a thread aside for some days ("park this for a
 * week"): it moves to the Threads tab's "Reminder set" group and comes back,
 * unread, when the days pass. `set_thread_resolved` resolves or reopens one
 * now; project threads get their own (processes/thread-auto-resolve.ts).
 */

import type { Tool } from '../../agents';
import { readRepoGroup, updateRepoGroupThreads } from '../workspaces/repo-group-workspace';
import { nativeTool } from './native-tool';

export interface ThreadReminderToolDeps {
    dataDir: string;
    projectId: string;
    now?: () => Date;
}

type ThreadMark = NonNullable<Parameters<typeof updateRepoGroupThreads>[2]['mark']>;

const setMark = ({ dataDir, projectId, now }: ThreadReminderToolDeps) =>
    async (mark: ThreadMark) => Boolean(await updateRepoGroupThreads(dataDir, projectId, { mark }, now));

export function createSetThreadReminderTool(deps: ThreadReminderToolDeps): Tool<{ thread_id?: string; days?: number }> {
    return nativeTool('set_thread_reminder', {
        served: true,
        context: () => ({ projectId: deps.projectId }),
        now: deps.now,
        host: {
            'threads.mark': (threadId: string) => readRepoGroup(deps.dataDir, deps.projectId)?.threadMarks?.[threadId],
            'threads.setMark': setMark(deps),
        },
    });
}

export function createResolveProjectThreadTool(deps: ThreadReminderToolDeps & {
    /** The project's sandbox thread links, to key their marks as the Threads tab does. */
    sandboxThreads?: () => Promise<ReadonlyArray<{ id: string; processId?: string }>>;
}): Tool<{ thread_id?: string; resolved?: boolean }> {
    return nativeTool('set_thread_resolved', {
        served: true,
        context: () => ({ projectId: deps.projectId }),
        host: { 'threads.sandboxLinks': () => deps.sandboxThreads?.(), 'threads.setMark': setMark(deps) },
    });
}

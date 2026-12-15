/**
 * Thread reminders: a project thread set aside with "Remind me" comes back
 * when its time is due. Once a minute the sweep clears due reminders in every
 * project on this server, marks the thread's chat unread so it shows a blue
 * dot, and tells the dashboard the project changed.
 */

import { clearDueThreadReminders, isRepoGroupWorkspaceId } from './repo-group-workspace';

export interface ThreadReminderSweepDeps {
    dataDir: string;
    store: {
        getWorkspaces(): Promise<Array<{ id: string }>>;
        markUnseen(processId: string): void;
    };
    onDue?: (projectId: string, threadIds: string[]) => void;
    now?: () => Date;
}

/** One pass over every project; returns the threads that came back, by project. */
export async function sweepThreadReminders(deps: ThreadReminderSweepDeps): Promise<Record<string, string[]>> {
    const now = deps.now?.() ?? new Date();
    const out: Record<string, string[]> = {};
    for (const ws of await deps.store.getWorkspaces()) {
        if (!isRepoGroupWorkspaceId(ws.id)) continue;
        const due = await clearDueThreadReminders(deps.dataDir, ws.id, now);
        if (due.length === 0) continue;
        out[ws.id] = due;
        // Sandbox threads (`sandbox:...`) keep their seen state on their own server.
        for (const threadId of due) {
            if (threadId.startsWith('sandbox:')) continue;
            try { deps.store.markUnseen(threadId); } catch { /* chat deleted since */ }
        }
        deps.onDue?.(ws.id, due);
    }
    return out;
}

/** The sweep as a recurring BackgroundScheduler job (once a minute). */
export function threadReminderJob(deps: ThreadReminderSweepDeps, everyMs = 60_000) {
    return {
        id: 'projects:thread-reminders',
        when: { every: everyMs },
        run: async () => { await sweepThreadReminders(deps); },
        backoff: { baseMs: everyMs, maxMs: 15 * 60_000 },
    };
}

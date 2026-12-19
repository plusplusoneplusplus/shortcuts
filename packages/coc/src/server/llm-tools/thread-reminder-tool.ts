/**
 * `set_thread_reminder` — lets a project orchestrator set a thread aside for
 * some days ("park this for a week"). The thread moves to the Threads tab's
 * "Reminder set" group and comes back, unread, when the days pass. 0 days
 * cancels a reminder. The project id is bound by the server.
 */

import { defineTool, type Tool } from '@plusplusoneplusplus/coc-agent-sdk';
import { readRepoGroup, updateRepoGroupThreads } from '../workspaces/repo-group-workspace';

export const SET_THREAD_REMINDER_TOOL_NAME = 'set_thread_reminder';
/** Longest reminder accepted, in days. */
export const THREAD_REMINDER_MAX_DAYS = 30;

export interface ThreadReminderToolDeps {
    dataDir: string;
    projectId: string;
    now?: () => Date;
}

export interface SetThreadReminderArgs {
    thread_id?: string;
    days?: number;
}

export function createSetThreadReminderTool(deps: ThreadReminderToolDeps): Tool<SetThreadReminderArgs> {
    return defineTool<SetThreadReminderArgs>(SET_THREAD_REMINDER_TOOL_NAME, {
        description: 'Set one of this project\'s threads aside until a number of days pass, when the user asks to park it or be reminded later. '
            + 'It leaves its group for "Reminder set" and comes back unread when due; new activity in it also brings it back. '
            + `days: 1 to ${THREAD_REMINDER_MAX_DAYS}; 0 cancels the reminder. thread_id is a processId from \`project_threads\` (or a sandbox thread's id).`,
        parameters: {
            type: 'object',
            properties: {
                thread_id: { type: 'string', description: 'The thread to set aside.' },
                days: { type: 'number', description: `Days until it comes back (0 cancels, max ${THREAD_REMINDER_MAX_DAYS}).` },
            },
            required: ['thread_id', 'days'],
        },
        handler: async (args): Promise<{ threadId: string; remindAt?: string; cancelled?: true } | { error: string }> => {
            const threadId = typeof args?.thread_id === 'string' ? args.thread_id.trim() : '';
            const days = typeof args?.days === 'number' && Number.isFinite(args.days) ? Math.floor(args.days) : NaN;
            if (!threadId) return { error: 'thread_id is required.' };
            if (!(days >= 0 && days <= THREAD_REMINDER_MAX_DAYS)) return { error: `days must be 0 to ${THREAD_REMINDER_MAX_DAYS}.` };
            const mark = readRepoGroup(deps.dataDir, deps.projectId)?.threadMarks?.[threadId];
            if (mark?.resolved) return { error: 'That thread is resolved; reopen it before setting a reminder.' };
            const now = deps.now?.() ?? new Date();
            const remindAt = days > 0 ? new Date(now.getTime() + days * 86_400_000).toISOString() : undefined;
            const saved = await updateRepoGroupThreads(deps.dataDir, deps.projectId, { mark: { threadId, resolved: false, ...(remindAt ? { remindAt } : {}) } }, () => now);
            if (!saved) return { error: 'This project no longer exists.' };
            return remindAt ? { threadId, remindAt } : { threadId, cancelled: true };
        },
    });
}

export interface ResolveProjectThreadArgs {
    thread_id?: string;
    resolved?: boolean;
}

/**
 * `set_thread_resolved` for a project orchestrator: resolve or reopen one of
 * the project's threads now (the Threads tab's Resolve / Reopen). Project
 * threads get their own `set_thread_resolved` (processes/thread-auto-resolve.ts).
 */
export function createResolveProjectThreadTool(deps: ThreadReminderToolDeps & {
    /** The project's sandbox thread links, to key their marks as the Threads tab does. */
    sandboxThreads?: () => Promise<ReadonlyArray<{ id: string; processId?: string }>>;
}): Tool<ResolveProjectThreadArgs> {
    return defineTool<ResolveProjectThreadArgs>('set_thread_resolved', {
        description: 'Resolve one of this project\'s threads (or reopen it with resolved: false), when the user asks or its work has clearly ended. '
            + 'A resolved thread leaves the open threads; new activity in it reopens it. '
            + 'thread_id is a processId or sandbox threadId from `project_threads`.',
        parameters: {
            type: 'object',
            properties: {
                thread_id: { type: 'string', description: 'The thread to resolve or reopen.' },
                resolved: { type: 'boolean', description: 'true (default) resolves, false reopens.' },
            },
            required: ['thread_id'],
        },
        handler: async (args): Promise<{ threadId: string; resolved: boolean } | { error: string }> => {
            const threadId = typeof args?.thread_id === 'string' ? args.thread_id.trim() : '';
            if (!threadId) return { error: 'thread_id is required.' };
            const resolved = args?.resolved !== false;
            const link = (await deps.sandboxThreads?.().catch(() => []) ?? [])
                .find(item => item.id === threadId || item.processId === threadId);
            const key = link ? `sandbox:${link.id}` : threadId;
            const saved = await updateRepoGroupThreads(deps.dataDir, deps.projectId, { mark: { threadId: key, resolved } }, deps.now);
            if (!saved) return { error: 'This project no longer exists.' };
            return { threadId, resolved };
        },
    });
}

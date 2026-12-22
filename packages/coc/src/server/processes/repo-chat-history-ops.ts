/**
 * Repo chat list reads and deletes behind ChatService.ListChats (repo_id) and
 * ChatService.DeleteChat: one repo's chats with their raw row data, its pinned
 * chats, and deleting a finished chat with its spawned subtree.
 */

import type { AIProcess, ProcessFilter, ProcessIndexEntry, ProcessStore } from '@plusplusoneplusplus/forge';
import type { BotControlPresentation } from '@plusplusoneplusplus/coc-shared/coc';
import { toProcessHistoryItem, type ProcessHistoryItem } from '../shared/process-history-item';
import { projectProcessIndexBotControl } from './bot-control-read-model';
import { projectQueueJobModes } from '../shared/queue-job-mode';
import type { MultiRepoQueueRouter } from '../queue/multi-repo-queue-router';
import { NoteChatBindingStore } from '../notes/note-chat-binding-store';
import { isQueueProcessId, toTaskId } from '@plusplusoneplusplus/forge';
import { collectDescendantProcessIds } from '../routes/process-subtree';

const MAX_LIMIT = 200;

export type DeleteOutcome = 'deleted' | 'notFound' | 'conflict';

/**
 * Attempt to delete a single history entry identified by processId.
 * Returns a status string instead of writing to `res`, so the bulk handler
 * can aggregate results without short-circuiting.
 */
export async function tryDeleteHistoryEntry(
    processId: string,
    store: ProcessStore,
    bridge: MultiRepoQueueRouter,
    workspaceId: string | undefined,
    bindingStore: NoteChatBindingStore | undefined,
): Promise<DeleteOutcome> {
    let removedAnything = false;
    const active = bridge.findTaskByProcessId(processId);
    if (active && (active.status === 'queued' || active.status === 'running')) {return 'conflict';}

    // 1. Remove from in-memory queue if this is a queue process.
    if (isQueueProcessId(processId)) {
        const taskId = toTaskId(processId);
        const mgr = bridge.findManagerForTask(taskId);
        if (mgr) {
            const task = mgr.getTask(taskId);
            if (task) {
                const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
                if (!TERMINAL.has(task.status)) {
                    return 'conflict';
                }
                while (mgr.removeHistoryEntry(taskId)) {removedAnything = true;}
            }
        }
    }
    for (const mgr of bridge.registry.getAllQueues().values()) {
        for (const task of mgr.getHistory()) {
            if ((task.processId ?? task.payload.processId) === processId) {
                if (mgr.removeHistoryEntry(task.id)) {removedAnything = true;}
            }
        }
    }

    // 2. Remove from process store (children first, then parent).
    try {
        const proc = await store.getProcess(processId);
        if (proc) {
            // Recursively remove the entire spawned subtree (all descendants),
            // then the parent, so no grandchild is orphaned pointing at a
            // deleted parent.
            const descendants = await collectDescendantProcessIds(store, processId);
            for (const id of descendants) {
                await store.removeProcess(id);
            }
            await store.removeProcess(processId);
            removedAnything = true;
        }
    } catch (error) {
        process.stderr.write(`[History] error removing processId=${processId} from store\n`);
        throw error;
    }

    if (removedAnything) {
        const taskId = isQueueProcessId(processId) ? toTaskId(processId) : processId;
        store.getDatabase().prepare(`
            DELETE FROM queue_tasks
            WHERE status IN ('completed', 'failed', 'cancelled')
              AND (COALESCE(process_id, json_extract(payload, '$.processId')) = ?
                OR (id = ? AND COALESCE(process_id, json_extract(payload, '$.processId'), ?) = ?))
        `).run(processId, taskId, processId, processId);
    }

    // 3. Drop any per-note binding pointing at this task so the Notes view
    //    doesn't resolve to a deleted chat next time it loads.
    if (removedAnything && bindingStore && workspaceId && isQueueProcessId(processId)) {
        try {
            bindingStore.unbindByTask(workspaceId, toTaskId(processId));
        } catch {
            // Non-fatal.
        }
    }

    return removedAnything ? 'deleted' : 'notFound';
}

export interface ChatListQuery {
    limit: number;
    offset: number;
    /** Only finished chats whose seen stamp differs from their completion time. */
    unseenOnly?: boolean;
    /** Raw process statuses; empty = all. */
    statuses?: string[];
}

export interface ChatListRow {
    process: AIProcess;
    item: ProcessHistoryItem;
}

export type PinnedChatEntry = Omit<ProcessIndexEntry, 'botControl'> & { botControl?: BotControlPresentation; executionMode?: string | null };

export interface RepoChatHistoryOps {
    /** One repo's chats, most recent activity first, without conversation turns. */
    list(workspaceId: string, query: ChatListQuery): Promise<{ rows: ChatListRow[]; hasMore: boolean }>;
    /** One repo's pinned chats, newest pin first. */
    pinned(workspaceId: string): Promise<PinnedChatEntry[]>;
    /** Delete a chat, its spawned subtree, its finished queue entry and note binding. */
    delete(processId: string, workspaceId?: string): Promise<DeleteOutcome>;
}

type ChatListStore = ProcessStore & {
    getSeenMap?: (workspaceId: string) => Record<string, string>;
    getPinnedProcesses?: (workspaceId: string) => ProcessIndexEntry[];
};

export function createRepoChatHistoryOps(deps: {
    store: ProcessStore;
    bridge: MultiRepoQueueRouter;
    botManagedConversationsEnabled?: () => boolean;
}): RepoChatHistoryOps {
    const store = deps.store as ChatListStore;
    const botControl = () => deps.botManagedConversationsEnabled?.() === true;
    let bindings: NoteChatBindingStore | undefined;
    const bindingStore = () => {
        try { return (bindings ??= new NoteChatBindingStore(store.getDatabase())); } catch { return undefined; }
    };

    return {
        async list(workspaceId, query) {
            const limit = Math.max(0, Math.min(query.limit, MAX_LIMIT));
            const offset = Math.max(0, query.offset);
            const seenMap = store.getSeenMap?.(workspaceId) ?? {};
            // Turns are left out: loading them for every row (N+1 reads) was the
            // main cost of scrolling the list.
            const filter: ProcessFilter = {
                workspaceId,
                exclude: ['conversation'],
                ...(query.statuses?.length ? { status: query.statuses as ProcessFilter['status'] } : {}),
            };
            const processes = query.unseenOnly
                ? (await store.getAllProcesses(filter))
                    .filter(proc => proc.endTime && seenMap[proc.id] !== new Date(proc.endTime).toISOString())
                    .slice(offset, offset + limit + 1)
                : await store.getAllProcesses({ ...filter, limit: limit + 1, offset });
            const enabled = botControl();
            const rows = processes.slice(0, limit).map(process => ({ process, item: toProcessHistoryItem(process, seenMap[process.id], enabled) }));
            return { rows, hasMore: processes.length > limit };
        },

        async pinned(workspaceId) {
            const entries = store.getPinnedProcesses?.(workspaceId) ?? [];
            const jobs = entries.map(entry => ({ ...entry, repoId: workspaceId, processId: entry.id, payload: { mode: entry.mode } }));
            const modes = projectQueueJobModes(store, jobs);
            const enabled = botControl();
            return entries.map((entry, index) => ({
                ...projectProcessIndexBotControl(entry, enabled),
                ...(entry.type === 'chat' ? { executionMode: modes.get(jobs[index]) ?? null } : {}),
            }));
        },

        async delete(processId, workspaceId) {
            const ws = workspaceId ?? ((await store.getProcess(processId))?.metadata?.workspaceId as string | undefined);
            return tryDeleteHistoryEntry(processId, store, deps.bridge, ws, bindingStore());
        },
    };
}

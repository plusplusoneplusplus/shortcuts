/**
 * Repo-group chat feed — read-only aggregation of the chats owned by a repo
 * group and by each of its explicit members, all from the one server whose
 * registry owns the group.
 *
 * Discovery only: rows keep their owner's native shape and gain
 * `ownerWorkspaceId`. Nothing here enqueues, moves or re-owns work. Each
 * source is read through the same queue snapshot and terminal-history query
 * its own repo list uses, so visibility rules are unchanged.
 *
 * This file reads the sources and builds the rows. coc-native's
 * `ProjectChatFeed` decides what is listed, in which order, the cursors and
 * the counts (`project_activity/feed.rs`).
 */

import type { AIProcess, ProcessStore } from '@plusplusoneplusplus/forge';
import {
    InvalidRepoGroupChatQueryError, parseRepoGroupChatFeedQuery, ProjectChatFeed, ProjectChatsStore, StaleRepoGroupCursorError,
    type FeedQueueTask, type ProjectChatFeedQuery,
} from '@plusplusoneplusplus/coc-native';
import { getProcessInfo, toQueueProcessId } from '@plusplusoneplusplus/forge';
import type { RepoGroupChatFeedResponse, RepoGroupChatSource } from '@plusplusoneplusplus/coc-shared/coc';
import { toProcessHistoryItem, type ProcessHistoryItem } from '../shared/process-history-item';
import type { RepoGroupMember } from './repo-group-workspace';

export { InvalidRepoGroupChatQueryError, parseRepoGroupChatFeedQuery, StaleRepoGroupCursorError };
export type NormalizedFeedQuery = ProjectChatFeedQuery;

const LISTED_STATUSES: AIProcess['status'][] = ['running', 'queued', 'completed', 'failed', 'cancelled'];

type FeedStore = ProcessStore & {
    getSeenMap?: (workspaceId: string) => Record<string, string>;
};

export interface RepoGroupChatFeedDeps {
    store: FeedStore;
    /** One workspace's queue in `GET /api/queue?repoId=` shape; absent ⇒ no active rows. */
    readQueue?: (workspaceId: string) => Promise<{ running: Record<string, unknown>[]; queued: Record<string, unknown>[] }>;
    botControlEnabled?: boolean;
}

type OwnedTask = Record<string, unknown> & { ownerWorkspaceId: string };
type OwnedItem = ProcessHistoryItem & { ownerWorkspaceId: string };

function activeProcessId(task: Record<string, unknown>): string | undefined {
    if (typeof task.processId === 'string') return task.processId;
    return typeof task.id === 'string' ? toQueueProcessId(task.id) : undefined;
}

function activeActivityMs(task: Record<string, unknown>): number {
    const value = task.lastActivityAt ?? task.endTime ?? task.completedAt
        ?? task.startedAt ?? task.startTime ?? task.createdAt;
    const ms = typeof value === 'number' ? value
        : typeof value === 'string' || value instanceof Date ? new Date(value).getTime() : 0;
    return Number.isFinite(ms) ? ms : 0;
}

function searchText(...values: unknown[]): string {
    return values.filter((value): value is string => typeof value === 'string').join('\n');
}

function feedTask(task: Record<string, unknown>, withText: boolean): FeedQueueTask {
    const payload = task.payload && typeof task.payload === 'object' ? task.payload as Record<string, unknown> : {};
    return {
        id: activeProcessId(task),
        type: task.type,
        hidden: !!task.metadata && typeof task.metadata === 'object' && 'dreamStep' in task.metadata,
        ms: activeActivityMs(task),
        text: withText ? searchText(task.title, task.promptPreview, task.fullPrompt, payload.prompt, payload.promptContent) : '',
    };
}

const iso = (date: Date | string | undefined) => {
    const ms = date === undefined ? NaN : new Date(date).getTime();
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};

/** One source's chats in the given statuses, as the rows native code reads (`ProcessStore.processHeadsJson`). */
async function readHeads(store: FeedStore, workspaceId: string, status: AIProcess['status'][]): Promise<string> {
    if (store.processHeadsJson) return store.processHeadsJson({ workspaceId, status });
    const processes = await store.getAllProcesses({ workspaceId, status, exclude: ['conversation'] });
    return JSON.stringify(processes.map(p => [
        p.id, p.type, p.status, p.archived === true, p.pinnedAt ?? null, iso(p.startTime), iso(p.endTime), iso(p.lastEventAt),
        !!p.metadata && 'dreamStep' in p.metadata,
    ]));
}

function errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

/**
 * Build one page of the group's aggregated chat list. `members` comes from
 * the owning server's registry (`resolveRepoGroupMembers`); the group's own
 * workspace is always the first source.
 */
export async function buildRepoGroupChatFeed(
    deps: RepoGroupChatFeedDeps,
    groupId: string,
    members: readonly RepoGroupMember[],
    query: NormalizedFeedQuery,
): Promise<RepoGroupChatFeedResponse<Record<string, unknown>, ProcessHistoryItem>> {
    const allSources: RepoGroupChatSource[] = [
        { workspaceId: groupId, role: 'group', available: true },
        ...members
            .filter(member => member.workspaceId !== groupId)
            .map((member): RepoGroupChatSource => ({
                workspaceId: member.workspaceId,
                role: 'member',
                ...(member.name ? { name: member.name } : {}),
                ...(member.stale ? { stale: true, staleReason: member.staleReason } : {}),
                available: true,
            })),
    ];
    const { store } = deps;
    const db = store.getDatabase?.();
    const chats = db && new ProjectChatsStore(db);
    const feed = new ProjectChatFeed(allSources.map(source => source.workspaceId), query);
    /** Each source's active rows, by the record number the feed names them with. */
    const records: OwnedTask[][] = allSources.map(() => []);
    const loaded = allSources.map(() => new Map<string, AIProcess>());
    const snippetsOf = new Map<number, Map<string, string>>();

    const attempt = async (at: number, read: () => Promise<void> | void): Promise<void> => {
        const source = allSources[at];
        if (!source.available) return;
        try {
            await read();
        } catch (err) {
            source.available = false;
            source.error = errorMessage(err);
            feed.fail(at);
        }
    };
    /** The chat (no turns), read once; undefined when it was deleted meanwhile. */
    const load = async (at: number, id: string): Promise<AIProcess | undefined> => {
        const proc = loaded[at].get(id) ?? await getProcessInfo(store, id);
        if (proc) loaded[at].set(id, proc);
        return proc;
    };

    // Active rows from each source's own queue. Reading them is needed even when
    // running/queued are filtered out, so a re-queued follow-up never also
    // appears as a history row.
    await Promise.all(allSources.map((source, at) => attempt(at, async () => {
        const snapshot = await deps.readQueue?.(source.workspaceId);
        if (!snapshot) return;
        // Pause markers are queue controls, which stay owner-specific.
        const queued = snapshot.queued.filter(item => item.kind !== 'pause-marker');
        records[at] = [...snapshot.running, ...queued].map(task => ({
            ...task, ownerWorkspaceId: source.workspaceId,
            queueTaskId: typeof task.id === 'string' ? task.id : undefined,
        }));
        const tasks = (list: Record<string, unknown>[]) => list.map(task => feedTask(task, !!query.q));
        feed.addQueue(at, { running: tasks(snapshot.running), queued: tasks(queued) });
    })));

    for (const [at, source] of allSources.entries()) {
        if (!feed.isSelected(at)) continue;
        await attempt(at, async () => {
            const active: Array<{ id: string; at: number; text: string }> = [];
            for (const [id, known] of feed.addChats(at, await readHeads(store, source.workspaceId, LISTED_STATUSES))) {
                const proc = await load(at, id);
                const item = proc && toProcessHistoryItem(proc, undefined, deps.botControlEnabled);
                if (typeof known === 'number') {
                    // Follow-ups can still have terminal durable status; queue identity/status stay authoritative.
                    const task = records[at][known];
                    task.lastActivityAt = item?.lastActivityAt ?? item?.startTime ?? task.lastActivityAt;
                    for (const field of ['parentProcessId', 'ralph', 'taskGroup'] as const) {
                        if (item?.[field] !== undefined) task[field] = item[field];
                    }
                } else if (item) {
                    active.push({ id, at: records[at].length, text: searchText(item.title, item.promptPreview) });
                    records[at].push({ ...item, processId: id, ownerWorkspaceId: source.workspaceId });
                }
            }
            feed.addActive(at, active);
            if (query.q) {
                if (!chats) throw new Error('Conversation search requires the process search index.');
                snippetsOf.set(at, chats.search(source.workspaceId, query.q));
            }
            feed.finish(at, snippetsOf.get(at)?.keys());
        });
    }

    const page = feed.page();
    // One seen-map read per owner workspace per request; rows look up in it.
    const seenMaps = new Map<number, Record<string, string>>();
    const seenMapOf = (at: number) => {
        const seen = seenMaps.get(at) ?? store.getSeenMap?.(allSources[at].workspaceId) ?? {};
        seenMaps.set(at, seen);
        return seen;
    };
    const itemsOf = async (rows: Array<[number, string]>): Promise<OwnedItem[]> => {
        const items: OwnedItem[] = [];
        for (const [at, id] of rows) {
            const proc = await load(at, id);
            if (proc) {
                const item = toProcessHistoryItem(proc, seenMapOf(at)[id], deps.botControlEnabled);
                items.push({ ...item, ownerWorkspaceId: allSources[at].workspaceId });
            }
        }
        return items;
    };
    const running = page.running.map(([at, record]) => records[at][record]);
    const queued = page.queued.map(([at, record]) => records[at][record]);
    const history = [...await itemsOf(page.pinned), ...await itemsOf(page.history)];

    // Parent links cross sources: say which one lists the parent.
    const rows: Array<OwnedTask | OwnedItem> = [...history, ...running, ...queued];
    const parentOwners = feed.ownersOf(rows.map(row => (typeof row.parentProcessId === 'string' ? row.parentProcessId : '')));
    rows.forEach((row, i) => {
        if (parentOwners[i]) Object.assign(row, { parentOwnerWorkspaceId: parentOwners[i], groupWorkspaceId: groupId });
    });

    const chatIds = [...history.map(row => row.id), ...[...running, ...queued].map(task => activeProcessId(task) ?? '')];
    const snippets: Record<string, Record<string, string>> = {};
    for (const [at, { workspaceId }] of allSources.entries()) {
        if (!feed.isSelected(at)) continue;
        const folders = chats?.folders(workspaceId);
        const visible = new Set<string>();
        rows.forEach((row, i) => {
            if (row.ownerWorkspaceId !== workspaceId) return;
            visible.add(chatIds[i]);
            Object.assign(row, folders?.get(chatIds[i]));
        });
        if (query.q) snippets[workspaceId] = Object.fromEntries([...snippetsOf.get(at) ?? []].filter(([id]) => visible.has(id)));
    }

    // The group badge: unread chats across the group and its current members,
    // independent of the list filters, in each owner's own read state.
    let unread: number | undefined;
    if (store.getSeenMap) {
        unread = 0;
        for (const [at, source] of allSources.entries()) {
            await attempt(at, async () => {
                const heads = feed.isSelected(at) ? undefined : await readHeads(store, source.workspaceId, ['completed', 'failed']);
                unread! += feed.unread(at, seenMapOf(at), heads);
            });
        }
    }
    return {
        groupId,
        membershipKey: page.membershipKey,
        sources: allSources,
        running,
        queued,
        history,
        ...(query.q ? { snippets } : {}),
        hasMore: page.hasMore,
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        counts: feed.counts(unread),
    };
}

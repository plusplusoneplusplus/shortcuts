import { clone, create, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    RunState, WorkItemAction, WorkItemListView, WorkItemPriority, WorkItemSchema, WorkItemService, WorkItemStatus, WorkItemType, type WorkItem,
} from '../gen/coc/v1/work_item_pb';

const MINUTE = 60_000;

/** Work items keyed by repo id, newest first. */
export function defaultMockWorkItems(now: Date = new Date()): Record<string, WorkItem[]> {
    const at = (minutesAgo: number) => timestampFromDate(new Date(now.getTime() - minutesAgo * MINUTE));
    const item = (number: number, title: string, type: WorkItemType, status: WorkItemStatus, minutesAgo: number, extra: MessageInitShape<typeof WorkItemSchema> = {}) =>
        create(WorkItemSchema, {
            id: `wi-${number}`, number, repoId: 'repo-shortcuts', title, description: `${title}.`, type, status,
            priority: WorkItemPriority.NORMAL, createdAt: at(minutesAgo), updatedAt: at(minutesAgo / 2), ...extra,
        });
    return {
        'repo-shortcuts': [
            item(4, 'Pull requests over Connect', WorkItemType.TASK, WorkItemStatus.RUNNING, 30, {
                plan: '1. Proto\n2. Handler\n3. Mock', pinned: true, parentId: 'wi-1', tags: ['api'],
                runs: [{ state: RunState.RUNNING, chatId: 'chat-thread-1', startedAt: at(10) }],
            }),
            item(3, 'Windows path join breaks', WorkItemType.BUG, WorkItemStatus.CREATED, 120, { priority: WorkItemPriority.HIGH }),
            item(2, 'Ship the iOS app', WorkItemType.GOAL, WorkItemStatus.DONE, 600, { successCriteria: 'On the phone.', completedAt: at(60) }),
            item(1, 'API migration', WorkItemType.EPIC, WorkItemStatus.PLANNING, 2000),
        ],
    };
}

const UPDATABLE = ['title', 'description', 'status', 'priority', 'tags', 'parent_id', 'plan', 'success_criteria', 'pinned', 'archived', 'details'] as const;
const STATUS_NAME: Partial<Record<WorkItemStatus, string>> = {
    [WorkItemStatus.CREATED]: 'created', [WorkItemStatus.DRAFTING]: 'drafting', [WorkItemStatus.PLANNING]: 'planning',
    [WorkItemStatus.READY]: 'readyToExecute', [WorkItemStatus.RUNNING]: 'executing', [WorkItemStatus.AI_DONE]: 'aiDone',
    [WorkItemStatus.AI_FAILED]: 'aiFailed', [WorkItemStatus.DONE]: 'done', [WorkItemStatus.FAILED]: 'failed',
};
const TYPE_NAME: Partial<Record<WorkItemType, string>> = {
    [WorkItemType.TASK]: 'work-item', [WorkItemType.BUG]: 'bug', [WorkItemType.GOAL]: 'goal',
    [WorkItemType.EPIC]: 'epic', [WorkItemType.FEATURE]: 'feature', [WorkItemType.PBI]: 'pbi',
};

/** The stored-record JSON a real server puts in `details`, rebuilt from the typed fields. */
function withDetails(w: WorkItem): WorkItem {
    const iso = (t: WorkItem['createdAt']) => (t ? new Date(Number(t.seconds) * 1000).toISOString() : undefined);
    const record = {
        ...(w.details ?? {}),
        id: w.id, workItemNumber: w.number, repoId: w.repoId, title: w.title, description: w.description,
        type: TYPE_NAME[w.type] ?? 'work-item', status: STATUS_NAME[w.status] ?? 'created',
        priority: ['', 'low', 'normal', 'high'][w.priority] || 'normal', tags: w.tags,
        ...(w.parentId ? { parentId: w.parentId } : {}),
        ...(w.plan ? { plan: { content: w.plan } } : {}),
        ...(w.pinned ? { pinnedAt: iso(w.updatedAt) } : {}),
        ...(w.archived ? { archivedAt: iso(w.updatedAt) } : {}),
        createdAt: iso(w.createdAt), updatedAt: iso(w.updatedAt),
    };
    w.details = JSON.parse(JSON.stringify(record));
    return w;
}
const FIELD: Record<(typeof UPDATABLE)[number], keyof WorkItem> = {
    title: 'title', description: 'description', status: 'status', priority: 'priority', tags: 'tags', parent_id: 'parentId',
    plan: 'plan', success_criteria: 'successCriteria', pinned: 'pinned', archived: 'archived', details: 'details',
};

/**
 * `startRun` starts the chat a run works in and returns its id; the mock server
 * passes one that creates a real chat, so a run's chat opens like any other.
 */
export function createMockWorkItemService(
    repos: Record<string, WorkItem[]>,
    startRun: (repoId: string, item: WorkItem) => string = (_repoId, item) => `chat-run-${item.id}-${item.runs.length + 1}`,
): ServiceImpl<typeof WorkItemService> {
    const list = (repoId: string) => {
        const found = repos[repoId];
        if (!found) {throw new ConnectError(`repo ${repoId} not found`, Code.NotFound);}
        return found;
    };
    const one = (repoId: string, id: string) => {
        const found = list(repoId).find(w => w.id === id);
        if (!found) {throw new ConnectError(`work item ${id} not found`, Code.NotFound);}
        return found;
    };
    const touch = (w: WorkItem) => { w.updatedAt = timestampFromDate(new Date()); return w; };
    return {
        listWorkItems(req) {
            const needle = req.query.trim().toLowerCase();
            const all = list(req.repoId || req.originId)
                .filter(w => !w.archived)
                .filter(w => req.statuses.length === 0 || req.statuses.includes(w.status))
                .filter(w => !req.type || w.type === req.type)
                .filter(w => !needle || `${w.title}\n${w.description}`.toLowerCase().includes(needle))
                .sort((a, b) => Number(b.pinned) - Number(a.pinned));
            all.forEach(withDetails);
            const size = Math.min(req.pageSize > 0 ? req.pageSize : 50, 200);
            if (req.view === WorkItemListView.GROUPED) {
                const byStatus = new Map<string, WorkItem[]>();
                for (const w of all) {
                    const name = STATUS_NAME[w.status] ?? 'created';
                    byStatus.set(name, [...(byStatus.get(name) ?? []), w]);
                }
                return { groups: [...byStatus].map(([status, items]) => ({ status, workItems: items.slice(0, size), total: items.length, hasMore: items.length > size })) };
            }
            if (req.view === WorkItemListView.TREE) {
                const node = (w: WorkItem): Record<string, unknown> => ({ item: w.details, children: all.filter(c => c.parentId === w.id).map(node) });
                return { tree: JSON.parse(JSON.stringify({ roots: all.filter(w => !w.parentId || !all.some(p => p.id === w.parentId)).map(node), total: all.length })) };
            }
            if (req.view === WorkItemListView.SYNC_STATUS) {
                return { syncStatus: { enabled: false, maxItems: 0, providers: [] } };
            }
            const start = Number.parseInt(req.pageToken || '0', 10) || 0;
            const end = start + size;
            return { workItems: all.slice(start, end), nextPageToken: end < all.length ? String(end) : '', total: all.length };
        },
        getWorkItem(req) {
            return { workItem: withDetails(one(req.repoId || req.originId, req.id)), planVersions: [] };
        },
        createWorkItem(req) {
            const items = list(req.repoId || req.originId);
            if (req.source) {throw new ConnectError('the mock server only creates items from fields', Code.FailedPrecondition);}
            const details = req.details ?? {};
            const title = req.title || (typeof details.title === 'string' ? details.title : '');
            if (!title.trim()) {throw new ConnectError('title is required', Code.InvalidArgument);}
            const number = Math.max(0, ...items.map(w => w.number)) + 1;
            const now = timestampFromDate(new Date());
            const made = create(WorkItemSchema, {
                id: `wi-${number}`, number, repoId: req.repoId || req.originId, title,
                description: req.description || (typeof details.description === 'string' ? details.description : ''),
                type: req.type || WorkItemType.TASK, status: WorkItemStatus.CREATED, priority: req.priority || WorkItemPriority.NORMAL,
                tags: req.tags, parentId: req.parentId, createdAt: now, updatedAt: now,
            });
            items.unshift(made);
            return { workItem: withDetails(made) };
        },
        updateWorkItem(req) {
            if (!req.workItem) {throw new ConnectError('work_item is required', Code.InvalidArgument);}
            const paths = req.updateMask?.paths ?? [];
            if (paths.length === 0) {throw new ConnectError('update_mask names no fields', Code.InvalidArgument);}
            const unknown = paths.filter(p => !(UPDATABLE as readonly string[]).includes(p));
            if (unknown.length) {throw new ConnectError(`can't update ${unknown.join(', ')}`, Code.InvalidArgument);}
            const target = one(req.repoId || req.originId, req.workItem.id);
            const from = clone(WorkItemSchema, req.workItem) as unknown as Record<string, unknown>;
            for (const p of paths as (typeof UPDATABLE)[number][]) {
                if (p === 'details') {
                    const patch = req.workItem.details ?? {};
                    if (typeof patch.title === 'string') {target.title = patch.title;}
                    if (typeof patch.description === 'string') {target.description = patch.description;}
                    target.details = { ...(target.details ?? {}), ...patch };
                    continue;
                }
                (target as unknown as Record<string, unknown>)[FIELD[p]] = from[FIELD[p]];
            }
            return { workItem: withDetails(touch(target)) };
        },
        deleteWorkItem(req) {
            const items = list(req.repoId || req.originId);
            items.splice(items.indexOf(one(req.repoId || req.originId, req.id)), 1);
            return {};
        },
        runWorkItem(req) {
            if (req.action !== WorkItemAction.UNSPECIFIED) {
                throw new ConnectError('the mock server only runs work items', Code.FailedPrecondition);
            }
            const target = one(req.repoId || req.originId, req.id);
            if ([WorkItemType.EPIC, WorkItemType.FEATURE, WorkItemType.PBI].includes(target.type)) {
                throw new ConnectError(`${target.id} is a planning container and doesn't run`, Code.FailedPrecondition);
            }
            target.status = WorkItemStatus.RUNNING;
            target.runs.unshift({ $typeName: 'coc.v1.WorkItemRun', state: RunState.RUNNING, chatId: startRun(req.repoId, target), startedAt: timestampFromDate(new Date()) });
            return { workItem: withDetails(touch(target)) };
        },
    };
}

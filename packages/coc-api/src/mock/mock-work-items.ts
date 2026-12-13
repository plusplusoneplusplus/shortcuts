import { clone, create, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    RunState, WorkItemPriority, WorkItemSchema, WorkItemService, WorkItemStatus, WorkItemType, type WorkItem,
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

const UPDATABLE = ['title', 'description', 'status', 'priority', 'tags', 'parent_id', 'plan', 'success_criteria', 'pinned', 'archived'] as const;
const FIELD: Record<(typeof UPDATABLE)[number], keyof WorkItem> = {
    title: 'title', description: 'description', status: 'status', priority: 'priority', tags: 'tags', parent_id: 'parentId',
    plan: 'plan', success_criteria: 'successCriteria', pinned: 'pinned', archived: 'archived',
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
            const all = list(req.repoId)
                .filter(w => !w.archived)
                .filter(w => req.statuses.length === 0 || req.statuses.includes(w.status))
                .filter(w => !req.type || w.type === req.type)
                .filter(w => !needle || `${w.title}\n${w.description}`.toLowerCase().includes(needle))
                .sort((a, b) => Number(b.pinned) - Number(a.pinned));
            const start = Number.parseInt(req.pageToken || '0', 10) || 0;
            const end = start + Math.min(req.pageSize > 0 ? req.pageSize : 50, 200);
            return { workItems: all.slice(start, end), nextPageToken: end < all.length ? String(end) : '', total: all.length };
        },
        getWorkItem(req) {
            return { workItem: one(req.repoId, req.id) };
        },
        createWorkItem(req) {
            const items = list(req.repoId);
            if (!req.title.trim()) {throw new ConnectError('title is required', Code.InvalidArgument);}
            const number = Math.max(0, ...items.map(w => w.number)) + 1;
            const now = timestampFromDate(new Date());
            const made = create(WorkItemSchema, {
                id: `wi-${number}`, number, repoId: req.repoId, title: req.title, description: req.description,
                type: req.type || WorkItemType.TASK, status: WorkItemStatus.CREATED, priority: req.priority || WorkItemPriority.NORMAL,
                tags: req.tags, parentId: req.parentId, createdAt: now, updatedAt: now,
            });
            items.unshift(made);
            return { workItem: made };
        },
        updateWorkItem(req) {
            if (!req.workItem) {throw new ConnectError('work_item is required', Code.InvalidArgument);}
            const paths = req.updateMask?.paths ?? [];
            if (paths.length === 0) {throw new ConnectError('update_mask names no fields', Code.InvalidArgument);}
            const unknown = paths.filter(p => !(UPDATABLE as readonly string[]).includes(p));
            if (unknown.length) {throw new ConnectError(`can't update ${unknown.join(', ')}`, Code.InvalidArgument);}
            const target = one(req.repoId, req.workItem.id);
            const from = clone(WorkItemSchema, req.workItem) as unknown as Record<string, unknown>;
            for (const p of paths as (typeof UPDATABLE)[number][]) {(target as unknown as Record<string, unknown>)[FIELD[p]] = from[FIELD[p]];}
            return { workItem: touch(target) };
        },
        deleteWorkItem(req) {
            const items = list(req.repoId);
            items.splice(items.indexOf(one(req.repoId, req.id)), 1);
            return {};
        },
        runWorkItem(req) {
            const target = one(req.repoId, req.id);
            if ([WorkItemType.EPIC, WorkItemType.FEATURE, WorkItemType.PBI].includes(target.type)) {
                throw new ConnectError(`${target.id} is a planning container and doesn't run`, Code.FailedPrecondition);
            }
            target.status = WorkItemStatus.RUNNING;
            target.runs.unshift({ $typeName: 'coc.v1.WorkItemRun', state: RunState.RUNNING, chatId: startRun(req.repoId, target), startedAt: timestampFromDate(new Date()) });
            return { workItem: touch(target) };
        },
    };
}

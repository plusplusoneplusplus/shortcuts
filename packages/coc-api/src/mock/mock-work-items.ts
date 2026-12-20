import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import { WorkItemSchema, WorkItemService, WorkItemStatus, WorkItemType, type WorkItem } from '../gen/coc/v1/work_item_pb';
import { mockPage, typescriptMockCore, type MockApiCore } from './mock-core';

/** The My Work repo id; WorkItemService serves only these lists. */
export const MOCK_MY_WORK_ID = 'my_work';

/** My Work's action items and follow-ups. */
export function defaultMockWorkItems(now: Date = new Date()): WorkItem[] {
    const createdAt = timestampFromDate(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())));
    const item = (id: string, title: string, extra: MessageInitShape<typeof WorkItemSchema> = {}) =>
        create(WorkItemSchema, { id, repoId: MOCK_MY_WORK_ID, title, type: WorkItemType.TASK, status: WorkItemStatus.CREATED, createdAt, ...extra });
    return [
        item('mw-1', 'Review the iOS release notes', { due: '2026-12-20' }),
        item('mw-2', 'Reply about the API freeze', { person: 'Sam' }),
        item('mw-3', 'Update the status page', { status: WorkItemStatus.DONE }),
    ];
}

/** WorkItemService over `items` for repo id `my_work`; any other repo id answers NotFound. */
export function createMockWorkItemService(items: WorkItem[], core: MockApiCore = typescriptMockCore): ServiceImpl<typeof WorkItemService> {
    let next = items.length + 1;
    const check = (repoId: string) => {
        if (repoId !== MOCK_MY_WORK_ID) {throw new ConnectError(`no work items for ${repoId || 'an empty repo id'}`, Code.NotFound);}
    };
    const find = (id: string) => {
        const found = items.find(w => w.id === id);
        if (!found) {throw new ConnectError(`Task not found: ${id}`, Code.NotFound);}
        return found;
    };
    return {
        async listWorkItems(req) {
            check(req.repoId);
            const q = req.query.trim().toLowerCase();
            const matches = items.filter(w => (!req.statuses.length || req.statuses.includes(w.status)) && (!q || w.title.toLowerCase().includes(q)));
            const { items: page, next } = mockPage(core, matches, req.pageToken, Math.min(req.pageSize > 0 ? req.pageSize : 200, 200));
            return { workItems: page, nextPageToken: next, total: matches.length };
        },
        async getWorkItem(req) {
            check(req.repoId);
            return { workItem: find(req.id) };
        },
        async createWorkItem(req) {
            check(req.repoId);
            const title = req.title.trim();
            if (!title) {throw new ConnectError('title is required', Code.InvalidArgument);}
            const item = create(WorkItemSchema, {
                id: `mw-${next++}`, repoId: MOCK_MY_WORK_ID, title, type: WorkItemType.TASK, status: WorkItemStatus.CREATED,
                person: req.person.trim(), createdAt: timestampFromDate(new Date()),
            });
            items.push(item);
            return { workItem: item };
        },
        async updateWorkItem(req) {
            check(req.repoId);
            const w = req.workItem;
            const paths = req.updateMask?.paths ?? [];
            if (!w || paths.length === 0) {throw new ConnectError('work_item and update_mask are required', Code.InvalidArgument);}
            if (paths.includes('archived')) {
                const done = items.filter(i => i.status === WorkItemStatus.DONE && !i.person);
                for (const i of done) {items.splice(items.indexOf(i), 1);}
                return { archivedCount: done.length };
            }
            const unknown = paths.filter(p => !['title', 'status', 'due'].includes(p));
            if (unknown.length) {throw new ConnectError(`can't update ${unknown.join(', ')} on My Work items`, Code.InvalidArgument);}
            const item = find(w.id);
            if (paths.includes('title')) {item.title = w.title;}
            if (paths.includes('status')) {item.status = w.status === WorkItemStatus.DONE ? WorkItemStatus.DONE : WorkItemStatus.CREATED;}
            if (paths.includes('due')) {item.due = w.due;}
            return {};
        },
    };
}

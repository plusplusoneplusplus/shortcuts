/**
 * WorkItemService: the My Work lists (repo id `my_work`), the checkbox lines
 * of the My Work notes. Repo work items were removed; any other repo id
 * answers NotFound.
 */

import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import { WorkItemSchema, WorkItemService, WorkItemStatus, WorkItemType, type WorkItem } from '@plusplusoneplusplus/coc-api';
import { toConnectError } from './api-error';
import type { MyWorkOps } from '../workspaces/my-work-ops';
import type { Task as MyWorkTask } from '../workspaces/my-work-tasks';
import { MY_WORK_WORKSPACE_ID } from '../workspaces/my-work-workspace';

export interface WorkItemServiceDeps {
    /** The My Work lists; without them every call answers NotFound. */
    myWork?: MyWorkOps;
}

const ts = (value: string | undefined) => {
    const date = value ? new Date(value) : undefined;
    return date && Number.isFinite(date.getTime()) ? timestampFromDate(date) : undefined;
};

/** One My Work checkbox line as a work item. */
export function myWorkItem(task: MyWorkTask): WorkItem {
    return create(WorkItemSchema, {
        id: task.id, repoId: MY_WORK_WORKSPACE_ID, title: task.text, type: WorkItemType.TASK,
        status: task.checked ? WorkItemStatus.DONE : WorkItemStatus.CREATED,
        tags: task.tags ?? [], externalUrl: task.sourceUrl ?? '', due: task.due ?? '', person: task.person ?? '',
        createdAt: task.addedAt ? ts(`${task.addedAt}T00:00:00Z`) : undefined,
    });
}

const UPDATABLE = new Set(['title', 'status', 'due', 'archived']);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const required = (value: string, name: string) => {
    if (!value) {throw new ConnectError(`${name} is required`, Code.InvalidArgument);}
    return value;
};

/** Runs an op call, turning its APIErrors into ConnectErrors. */
async function connect<T>(work: () => T | Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (error) {
        throw toConnectError(error);
    }
}

export function createWorkItemService(deps: WorkItemServiceDeps): ServiceImpl<typeof WorkItemService> {
    const myWork = (repoId: string) => {
        if (repoId !== MY_WORK_WORKSPACE_ID) {
            throw new ConnectError(`no work items for ${repoId || 'an empty repo id'}: only "${MY_WORK_WORKSPACE_ID}" has them`, Code.NotFound);
        }
        if (!deps.myWork) {throw new ConnectError('My Work is not available on this server', Code.NotFound);}
        return deps.myWork;
    };
    const all = async (repoId: string) => {
        const { actionItems, followUps } = await myWork(repoId).listTasks();
        return [...actionItems, ...followUps].map(myWorkItem);
    };
    const find = async (repoId: string, id: string) => {
        const found = (await all(repoId)).find(w => w.id === required(id, 'id'));
        if (!found) {throw new ConnectError(`Task not found: ${id}`, Code.NotFound);}
        return found;
    };

    return {
        listWorkItems: req => connect(async () => {
            let items = await all(req.repoId);
            if (req.statuses.length) {items = items.filter(w => req.statuses.includes(w.status));}
            const q = req.query.trim().toLowerCase();
            if (q) {items = items.filter(w => w.title.toLowerCase().includes(q));}
            const size = Math.min(req.pageSize > 0 ? req.pageSize : 200, 200);
            const offset = Number.parseInt(req.pageToken || '0', 10) || 0;
            const page = items.slice(offset, offset + size);
            return { workItems: page, nextPageToken: offset + size < items.length ? String(offset + size) : '', total: items.length };
        }),

        getWorkItem: req => connect(async () => ({ workItem: await find(req.repoId, req.id) })),

        createWorkItem: req => connect(async () => {
            const text = req.title.trim();
            if (!text) {throw new ConnectError('title is required', Code.InvalidArgument);}
            const { id } = await myWork(req.repoId).addTask({ text, person: req.person.trim() || undefined });
            return { workItem: await find(req.repoId, id) };
        }),

        updateWorkItem: req => connect(async () => {
            const ops = myWork(req.repoId);
            const w = req.workItem;
            if (!w) {throw new ConnectError('work_item is required', Code.InvalidArgument);}
            const paths = req.updateMask?.paths ?? [];
            if (paths.length === 0) {throw new ConnectError('update_mask names no fields', Code.InvalidArgument);}
            const unknown = paths.filter(p => !UPDATABLE.has(p));
            if (unknown.length) {throw new ConnectError(`can't update ${unknown.join(', ')} on My Work items`, Code.InvalidArgument);}
            if (paths.includes('archived')) {
                if (w.id || paths.length > 1 || !w.archived) {
                    throw new ConnectError('archived on My Work takes an empty id and archived=true alone', Code.InvalidArgument);
                }
                return { archivedCount: await ops.archiveChecked() };
            }
            const patch: { checked?: boolean; text?: string; due?: string | null } = {};
            if (paths.includes('title')) {patch.text = required(w.title.trim(), 'title');}
            if (paths.includes('status')) {patch.checked = w.status === WorkItemStatus.DONE;}
            if (paths.includes('due')) {
                if (w.due && !ISO_DATE.test(w.due)) {throw new ConnectError('due must be a YYYY-MM-DD date or empty', Code.InvalidArgument);}
                patch.due = w.due || null;
            }
            if (!await ops.patchTask(required(w.id, 'id'), patch)) {
                throw new ConnectError(`Task not found: ${w.id}`, Code.NotFound);
            }
            // The id follows the line's content, so the written line may have a new one.
            return {};
        }),
    };
}

export function registerWorkItemService(router: ConnectRouter, deps: WorkItemServiceDeps): void {
    router.service(WorkItemService, createWorkItemService(deps));
}

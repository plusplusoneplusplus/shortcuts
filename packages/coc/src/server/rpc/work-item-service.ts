import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import {
    RunState, WorkItemPriority, WorkItemSchema, WorkItemService, WorkItemStatus, WorkItemType,
    type ModelChoice, type WorkItem,
} from '@plusplusoneplusplus/coc-api';
import { loopbackJson } from './loopback';

export interface WorkItemServiceDeps {
    /** This server's own REST base URL; every read and write goes through its work item routes. */
    getLocalBaseUrl: () => string;
}

interface RunJson { taskId: string; processId?: string; startedAt?: string; completedAt?: string; status?: string }
export interface WorkItemJson {
    id: string; workItemNumber?: number; repoId?: string; title: string; description?: string; type?: string; status?: string;
    priority?: string; tags?: string[]; parentId?: string; plan?: { content?: string } | null; successCriteria?: string;
    pinnedAt?: string; archivedAt?: string; createdAt?: string; updatedAt?: string; completedAt?: string;
    executionHistory?: RunJson[];
    githubMirror?: { issueUrl?: string }; azureBoardsMirror?: { workItemUrl?: string };
}

const TYPE: Record<string, WorkItemType> = {
    'work-item': WorkItemType.TASK, bug: WorkItemType.BUG, goal: WorkItemType.GOAL,
    epic: WorkItemType.EPIC, feature: WorkItemType.FEATURE, pbi: WorkItemType.PBI,
};
const STATUS: Record<string, WorkItemStatus> = {
    created: WorkItemStatus.CREATED, drafting: WorkItemStatus.DRAFTING, planning: WorkItemStatus.PLANNING,
    readyToExecute: WorkItemStatus.READY, executing: WorkItemStatus.RUNNING, aiDone: WorkItemStatus.AI_DONE,
    aiFailed: WorkItemStatus.AI_FAILED, done: WorkItemStatus.DONE, failed: WorkItemStatus.FAILED,
};
const PRIORITY: Record<string, WorkItemPriority> = { low: WorkItemPriority.LOW, normal: WorkItemPriority.NORMAL, high: WorkItemPriority.HIGH };
const RUN: Record<string, RunState> = {
    running: RunState.RUNNING, completed: RunState.COMPLETED, failed: RunState.FAILED, cancelled: RunState.CANCELLED,
};
const reverse = <T extends number>(map: Record<string, T>) => new Map(Object.entries(map).map(([k, v]) => [v, k]));
const TYPE_NAME = reverse(TYPE);
const STATUS_NAME = reverse(STATUS);
const PRIORITY_NAME = reverse(PRIORITY);

const ts = (value: string | undefined) => {
    const date = value ? new Date(value) : undefined;
    return date && Number.isFinite(date.getTime()) ? timestampFromDate(date) : undefined;
};

export function toWorkItem(w: WorkItemJson, repoId: string): WorkItem {
    const runs = [...(w.executionHistory ?? [])].sort((a, b) => (b.startedAt ?? '').localeCompare(a.startedAt ?? ''));
    return create(WorkItemSchema, {
        id: w.id, number: w.workItemNumber ?? 0, repoId, title: w.title, description: w.description ?? '',
        type: TYPE[w.type ?? 'work-item'] ?? WorkItemType.UNSPECIFIED,
        status: STATUS[w.status ?? ''] ?? WorkItemStatus.UNSPECIFIED,
        priority: PRIORITY[w.priority ?? ''] ?? WorkItemPriority.UNSPECIFIED,
        tags: w.tags ?? [], parentId: w.parentId ?? '', plan: w.plan?.content ?? '', successCriteria: w.successCriteria ?? '',
        pinned: !!w.pinnedAt, archived: !!w.archivedAt,
        createdAt: ts(w.createdAt), updatedAt: ts(w.updatedAt), completedAt: ts(w.completedAt),
        runs: runs.map(r => ({
            state: RUN[r.status ?? ''] ?? RunState.UNSPECIFIED, chatId: r.processId || r.taskId,
            startedAt: ts(r.startedAt), completedAt: ts(r.completedAt),
        })),
        externalUrl: w.githubMirror?.issueUrl ?? w.azureBoardsMirror?.workItemUrl ?? '',
    });
}

const UPDATABLE = new Set(['title', 'description', 'status', 'priority', 'tags', 'parent_id', 'plan', 'success_criteria', 'pinned', 'archived']);

const required = (value: string, name: string) => {
    if (!value) {throw new ConnectError(`${name} is required`, Code.InvalidArgument);}
    return value;
};

/** The run settings body the execute route reads, from a composer model choice. */
export function runSettings(model: ModelChoice | undefined): Record<string, unknown> {
    if (!model) {return {};}
    if (model.auto) {return { autoProviderRouting: true };}
    return {
        ...(model.provider ? { provider: model.provider } : {}),
        ...(model.model ? { model: model.model } : {}),
        ...(model.effort ? { reasoningEffort: model.effort } : {}),
    };
}

export function createWorkItemService(deps: WorkItemServiceDeps): ServiceImpl<typeof WorkItemService> {
    const call = <T>(pathname: string, method = 'GET', body?: unknown) => loopbackJson<T>(deps.getLocalBaseUrl(), pathname, method, body);
    const items = (repoId: string) => `/api/workspaces/${encodeURIComponent(required(repoId, 'repo_id'))}/work-items`;
    const item = (repoId: string, id: string) => `${items(repoId)}/${encodeURIComponent(required(id, 'id'))}`;
    const get = async (repoId: string, id: string) => toWorkItem(await call<WorkItemJson>(item(repoId, id)), repoId);

    return {
        async listWorkItems(req) {
            const size = Math.min(req.pageSize > 0 ? req.pageSize : 50, 200);
            const offset = Number.parseInt(req.pageToken || '0', 10) || 0;
            const q = new URLSearchParams({ offset: String(offset), limit: String(size) });
            const statuses = req.statuses.map(s => STATUS_NAME.get(s)).filter((s): s is string => !!s);
            if (statuses.length) {q.set('status', statuses.join(','));}
            const type = TYPE_NAME.get(req.type);
            if (type) {q.set('type', type);}
            if (req.query.trim()) {q.set('q', req.query.trim());}
            const result = await call<{ items: WorkItemJson[]; total: number; hasMore: boolean }>(`${items(req.repoId)}?${q}`);
            return {
                workItems: result.items.map(w => toWorkItem(w, req.repoId)),
                nextPageToken: result.hasMore ? String(offset + result.items.length) : '',
                total: result.total,
            };
        },

        async getWorkItem(req) {
            return { workItem: await get(req.repoId, req.id) };
        },

        async createWorkItem(req) {
            if (!req.title.trim()) {throw new ConnectError('title is required', Code.InvalidArgument);}
            const created = await call<WorkItemJson>(items(req.repoId), 'POST', {
                title: req.title, description: req.description,
                type: TYPE_NAME.get(req.type) ?? 'work-item',
                ...(PRIORITY_NAME.get(req.priority) ? { priority: PRIORITY_NAME.get(req.priority) } : {}),
                ...(req.tags.length ? { tags: req.tags } : {}),
                ...(req.parentId ? { parentId: req.parentId } : {}),
            });
            return { workItem: toWorkItem(created, req.repoId) };
        },

        async updateWorkItem(req) {
            const w = req.workItem;
            if (!w) {throw new ConnectError('work_item is required', Code.InvalidArgument);}
            const paths = req.updateMask?.paths ?? [];
            if (paths.length === 0) {throw new ConnectError('update_mask names no fields', Code.InvalidArgument);}
            const unknown = paths.filter(p => !UPDATABLE.has(p));
            if (unknown.length) {throw new ConnectError(`can't update ${unknown.join(', ')}`, Code.InvalidArgument);}
            const has = (p: string) => paths.includes(p);
            const path = item(req.repoId, w.id);

            const patch: Record<string, unknown> = {};
            if (has('title')) {patch.title = required(w.title.trim(), 'title');}
            if (has('description')) {patch.description = w.description;}
            if (has('status')) {
                const status = STATUS_NAME.get(w.status);
                if (!status) {throw new ConnectError('status is required', Code.InvalidArgument);}
                patch.status = status;
            }
            if (has('priority')) {patch.priority = PRIORITY_NAME.get(w.priority) ?? 'normal';}
            if (has('tags')) {patch.tags = w.tags;}
            if (has('parent_id')) {patch.parentId = w.parentId || null;}
            if (has('success_criteria')) {patch.successCriteria = w.successCriteria;}
            if (Object.keys(patch).length) {await call(path, 'PATCH', patch);}
            if (has('plan')) {await call(`${path}/plan`, 'PUT', { content: required(w.plan, 'plan'), resolvedBy: 'user' });}
            if (has('pinned')) {await call(`${path}/pin`, 'PATCH', { pinned: w.pinned });}
            if (has('archived')) {await call(`${path}/archive`, 'PATCH', { archived: w.archived });}
            return { workItem: await get(req.repoId, w.id) };
        },

        async deleteWorkItem(req) {
            await call(item(req.repoId, req.id), 'DELETE');
            return {};
        },

        async runWorkItem(req) {
            await call(`${item(req.repoId, req.id)}/execute`, 'POST', runSettings(req.model));
            return { workItem: await get(req.repoId, req.id) };
        },
    };
}

export function registerWorkItemService(router: ConnectRouter, deps: WorkItemServiceDeps): void {
    router.service(WorkItemService, createWorkItemService(deps));
}

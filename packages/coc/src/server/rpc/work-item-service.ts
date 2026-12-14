import { create, type JsonObject } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import {
    CreateWorkItemSource, RunState, WorkItemAction, WorkItemListView, WorkItemPriority, WorkItemSchema, WorkItemService,
    WorkItemStatus, WorkItemType,
    type ModelChoice, type WorkItem,
} from '@plusplusoneplusplus/coc-api';
import type { WorkItemOps } from '../routes/work-item-wiring';
import type { MyWorkOps } from '../workspaces/my-work-ops';
import type { Task as MyWorkTask } from '../workspaces/my-work-tasks';
import { MY_WORK_WORKSPACE_ID } from '../workspaces/my-work-workspace';

export interface WorkItemServiceDeps {
    /** The work item route handlers, run in process (they are not served over HTTP). */
    ops: WorkItemOps;
    /** The My Work lists, served under repo id `my_work`; that id answers NotFound without it. */
    myWork?: MyWorkOps;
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

/** JSON round trip, so `undefined` members drop out of a Struct. */
const json = (value: unknown): JsonObject => {
    const copy = JSON.parse(JSON.stringify(value ?? {})) as unknown;
    return copy && typeof copy === 'object' && !Array.isArray(copy) ? copy as JsonObject : { value: copy as JsonObject[string] };
};

export function toWorkItem(w: WorkItemJson, repoId: string): WorkItem {
    const runs = [...(w.executionHistory ?? [])].sort((a, b) => (b.startedAt ?? '').localeCompare(a.startedAt ?? ''));
    return create(WorkItemSchema, {
        id: w.id, number: w.workItemNumber ?? 0, repoId: repoId || w.repoId || '', title: w.title, description: w.description ?? '',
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
        details: json(w),
    });
}

/** One My Work checkbox line as a work item. */
export function myWorkItem(task: MyWorkTask): WorkItem {
    return create(WorkItemSchema, {
        id: task.id, repoId: MY_WORK_WORKSPACE_ID, title: task.text, type: WorkItemType.TASK,
        status: task.checked ? WorkItemStatus.DONE : WorkItemStatus.CREATED,
        tags: task.tags ?? [], externalUrl: task.sourceUrl ?? '', due: task.due ?? '', person: task.person ?? '',
        createdAt: task.addedAt ? ts(`${task.addedAt}T00:00:00Z`) : undefined,
    });
}

const MY_WORK_UPDATABLE = new Set(['title', 'status', 'due', 'archived']);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** WorkItemService for repo id `my_work`: the My Work task lines. */
function createMyWorkItems(ops: MyWorkOps | undefined): ServiceImpl<typeof WorkItemService> {
    const myWork = () => {
        if (!ops) {throw new ConnectError('My Work is not available on this server', Code.NotFound);}
        return ops;
    };
    const all = async () => {
        const { actionItems, followUps } = await myWork().listTasks();
        return [...actionItems, ...followUps].map(myWorkItem);
    };
    const find = async (id: string) => {
        const found = (await all()).find(w => w.id === required(id, 'id'));
        if (!found) {throw new ConnectError(`Task not found: ${id}`, Code.NotFound);}
        return found;
    };
    const unsupported = (): never => { throw new ConnectError('not supported for My Work items', Code.Unimplemented); };

    return {
        async listWorkItems(req) {
            let items = await all();
            if (req.statuses.length) {items = items.filter(w => req.statuses.includes(w.status));}
            const q = req.query.trim().toLowerCase();
            if (q) {items = items.filter(w => w.title.toLowerCase().includes(q));}
            const size = Math.min(req.pageSize > 0 ? req.pageSize : 200, 200);
            const offset = Number.parseInt(req.pageToken || '0', 10) || 0;
            const page = items.slice(offset, offset + size);
            return { workItems: page, nextPageToken: offset + size < items.length ? String(offset + size) : '', total: items.length };
        },

        async getWorkItem(req) {
            return { workItem: await find(req.id) };
        },

        async createWorkItem(req) {
            const text = req.title.trim();
            if (!text) {throw new ConnectError('title is required', Code.InvalidArgument);}
            const { id } = await myWork().addTask({ text, person: req.person.trim() || undefined });
            return { workItem: await find(id) };
        },

        async updateWorkItem(req) {
            const w = req.workItem;
            if (!w) {throw new ConnectError('work_item is required', Code.InvalidArgument);}
            const paths = req.updateMask?.paths ?? [];
            if (paths.length === 0) {throw new ConnectError('update_mask names no fields', Code.InvalidArgument);}
            const unknown = paths.filter(p => !MY_WORK_UPDATABLE.has(p));
            if (unknown.length) {throw new ConnectError(`can't update ${unknown.join(', ')} on My Work items`, Code.InvalidArgument);}
            if (paths.includes('archived')) {
                if (w.id || paths.length > 1 || !w.archived) {
                    throw new ConnectError('archived on My Work takes an empty id and archived=true alone', Code.InvalidArgument);
                }
                return { archivedCount: await myWork().archiveChecked() };
            }
            const patch: { checked?: boolean; text?: string; due?: string | null } = {};
            if (paths.includes('title')) {patch.text = required(w.title.trim(), 'title');}
            if (paths.includes('status')) {patch.checked = w.status === WorkItemStatus.DONE;}
            if (paths.includes('due')) {
                if (w.due && !ISO_DATE.test(w.due)) {throw new ConnectError('due must be a YYYY-MM-DD date or empty', Code.InvalidArgument);}
                patch.due = w.due || null;
            }
            if (!await myWork().patchTask(required(w.id, 'id'), patch)) {
                throw new ConnectError(`Task not found: ${w.id}`, Code.NotFound);
            }
            // The id follows the line's content, so the written line may have a new one.
            return {};
        },

        deleteWorkItem: unsupported,
        runWorkItem: unsupported,
    };
}

const UPDATABLE = new Set(['title', 'description', 'status', 'priority', 'tags', 'parent_id', 'plan', 'success_criteria', 'pinned', 'archived', 'details']);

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

/** Where a request's items live: the shared origin, or one repo checkout. */
interface Scope { repoId: string; originId: string }

/** Item-relative sub-path and method of each action, after `/work-items/<id>`. */
const ACTIONS: Partial<Record<WorkItemAction, { suffix: string; method?: string }>> = {
    [WorkItemAction.UNSPECIFIED]: { suffix: '/execute' },
    [WorkItemAction.SUBMIT_PULL_REQUEST]: { suffix: '/submit-pr' },
    [WorkItemAction.AI_REVIEW]: { suffix: '/ai-review' },
    [WorkItemAction.RESOLVE_COMMENTS]: { suffix: '/resolve-comments' },
    [WorkItemAction.REQUEST_CHANGES]: { suffix: '/request-changes' },
    [WorkItemAction.REFINE_PLAN]: { suffix: '/plan/refine' },
    [WorkItemAction.AI_IMPROVE]: { suffix: '/ai-draft' },
    [WorkItemAction.APPLY_AI_DRAFT]: { suffix: '/ai-draft/apply' },
    [WorkItemAction.CONVERT_TO_GITHUB]: { suffix: '/convert-to-github' },
    [WorkItemAction.CONVERT_TO_LOCAL]: { suffix: '/convert-to-local' },
};

export function createWorkItemService(deps: WorkItemServiceDeps): ServiceImpl<typeof WorkItemService> {
    const scopeOf = (req: { repoId: string; originId: string }): Scope => {
        if (!req.repoId && !req.originId) {throw new ConnectError('repo_id is required', Code.InvalidArgument);}
        return { repoId: req.repoId, originId: req.originId };
    };
    const root = (s: Scope, family = 'work-items') => s.originId
        ? `/api/origins/${encodeURIComponent(s.originId)}/${family}`
        : `/api/workspaces/${encodeURIComponent(s.repoId)}/${family}`;
    /** Adds the checkout to an origin-scoped call: query always, body for writes. */
    const call = <T>(s: Scope, method: string, pathname: string, query?: URLSearchParams, body?: Record<string, unknown>) => {
        const q = new URLSearchParams(query);
        if (s.originId && s.repoId) {q.set('workspaceId', s.repoId);}
        const target = q.size ? `${pathname}?${q}` : pathname;
        const withRepo = body && s.originId && s.repoId ? { ...body, workspaceId: s.repoId } : body;
        return deps.ops.json<T>(method, target, method === 'GET' || method === 'DELETE' ? undefined : (withRepo ?? {}));
    };
    const itemPath = (s: Scope, id: string) => `${root(s)}/${encodeURIComponent(required(id, 'id'))}`;
    const get = async (s: Scope, id: string) => toWorkItem(await call<WorkItemJson>(s, 'GET', itemPath(s, id)), s.repoId);
    const input = (value: JsonObject | undefined): Record<string, unknown> => ({ ...(value ?? {}) });
    const myWork = createMyWorkItems(deps.myWork);
    const isMyWork = (req: { repoId: string }) => req.repoId === MY_WORK_WORKSPACE_ID;

    const repoItems: ServiceImpl<typeof WorkItemService> = {
        async listWorkItems(req) {
            const s = scopeOf(req);
            const q = new URLSearchParams();
            const statuses = req.statuses.map(st => STATUS_NAME.get(st)).filter((st): st is string => !!st);
            const type = TYPE_NAME.get(req.type);
            if (type) {q.set('type', type);}
            if (req.query.trim()) {q.set('q', req.query.trim());}
            if (req.tracker) {q.set('tracker', req.tracker);}

            if (req.view === WorkItemListView.TREE) {
                if (statuses.length) {q.set('status', statuses.join(','));}
                if (req.includeArchived) {q.set('includeArchived', 'true');}
                if (req.includeDone) {q.set('includeDone', 'true');}
                const tree = await call<JsonObject>(s, 'GET', `${root(s)}/tree`, q);
                return { tree: json(tree) };
            }
            if (req.view === WorkItemListView.SYNC_STATUS) {
                const sq = new URLSearchParams(req.syncProvider ? { provider: req.syncProvider } : {});
                const status = await call<JsonObject>(s, 'GET', `${root(s)}/sync/status`, sq);
                return { syncStatus: json(status) };
            }

            if (req.source) {q.set('source', req.source);}
            const priority = PRIORITY_NAME.get(req.priority);
            if (priority) {q.set('priority', priority);}
            if (req.tags.length) {q.set('tags', req.tags.join(','));}
            if (req.refresh) {q.set('force', 'true');}
            const size = Math.min(req.pageSize > 0 ? req.pageSize : 50, 200);
            q.set('limit', String(size));

            if (req.view === WorkItemListView.GROUPED) {
                const result = await call<{ groups: Record<string, { items: WorkItemJson[]; total: number; hasMore: boolean }> }>(s, 'GET', `${root(s)}/grouped`, q);
                return {
                    groups: Object.entries(result.groups ?? {}).map(([status, group]) => ({
                        status,
                        workItems: group.items.map(w => toWorkItem(w, s.repoId)),
                        total: group.total,
                        hasMore: group.hasMore,
                    })),
                };
            }

            const offset = Number.parseInt(req.pageToken || '0', 10) || 0;
            q.set('offset', String(offset));
            if (statuses.length) {q.set('status', statuses.join(','));}
            const result = await call<{ items: WorkItemJson[]; total: number; hasMore: boolean }>(s, 'GET', root(s), q);
            return {
                workItems: result.items.map(w => toWorkItem(w, s.repoId)),
                nextPageToken: result.hasMore ? String(offset + result.items.length) : '',
                total: result.total,
            };
        },

        async getWorkItem(req) {
            const s = scopeOf(req);
            const path = itemPath(s, req.id);
            const [workItem, planVersion, planVersions, planComparison, chatBinding] = await Promise.all([
                get(s, req.id),
                req.planVersion > 0 && !req.comparePlanVersion
                    ? call<JsonObject>(s, 'GET', `${path}/plan/versions/${req.planVersion}`) : undefined,
                req.includePlanVersions ? call<JsonObject[]>(s, 'GET', `${path}/plan/versions`) : undefined,
                req.planVersion > 0 && req.comparePlanVersion > 0
                    ? call<JsonObject>(s, 'GET', `${path}/plan/versions/compare`,
                        new URLSearchParams({ base: String(req.planVersion), target: String(req.comparePlanVersion) }))
                    : undefined,
                req.includeChatBinding
                    ? call<JsonObject>(s, 'GET', `${root(s, 'work-item-chat-bindings')}/${encodeURIComponent(req.id)}`)
                        .catch((error: unknown) => {
                            if (error instanceof ConnectError && error.code === Code.NotFound) {return undefined;}
                            throw error;
                        })
                    : undefined,
            ]);
            return {
                workItem,
                ...(planVersion ? { planVersion: json(planVersion) } : {}),
                planVersions: (planVersions ?? []).map(json),
                ...(planComparison ? { planComparison: json(planComparison) } : {}),
                ...(chatBinding ? { chatBinding: json(chatBinding) } : {}),
            };
        },

        async createWorkItem(req) {
            const s = scopeOf(req);
            const details = input(req.details);
            const fields: Record<string, unknown> = {
                ...(req.title ? { title: req.title } : {}),
                ...(req.description ? { description: req.description } : {}),
                ...(TYPE_NAME.get(req.type) ? { type: TYPE_NAME.get(req.type) } : {}),
                ...(PRIORITY_NAME.get(req.priority) ? { priority: PRIORITY_NAME.get(req.priority) } : {}),
                ...(req.tags.length ? { tags: req.tags } : {}),
                ...(req.parentId ? { parentId: req.parentId } : {}),
                ...details,
            };
            let created: WorkItemJson;
            switch (req.source) {
                case CreateWorkItemSource.CHAT:
                    created = await call<WorkItemJson>({ repoId: required(s.repoId, 'repo_id'), originId: '' }, 'POST', `${root({ repoId: s.repoId, originId: '' })}/from-chat`, undefined, fields);
                    break;
                case CreateWorkItemSource.GITHUB_ISSUE:
                    created = await call<WorkItemJson>(s, 'POST', `${root(s)}/import-from-github`, undefined, fields);
                    break;
                case CreateWorkItemSource.AZURE_BOARDS:
                    created = await call<WorkItemJson>(s, 'POST', `${root(s)}/import-from-azure-boards`, undefined, fields);
                    break;
                default:
                    if (typeof fields.title !== 'string' || !fields.title.trim()) {throw new ConnectError('title is required', Code.InvalidArgument);}
                    created = await call<WorkItemJson>(s, 'POST', root(s), undefined, { type: 'work-item', ...fields });
            }
            return { workItem: toWorkItem(created, s.repoId) };
        },

        async updateWorkItem(req) {
            const s = scopeOf(req);
            const w = req.workItem;
            if (!w) {throw new ConnectError('work_item is required', Code.InvalidArgument);}
            const paths = req.updateMask?.paths ?? [];
            if (paths.length === 0) {throw new ConnectError('update_mask names no fields', Code.InvalidArgument);}
            const unknown = paths.filter(p => !UPDATABLE.has(p));
            if (unknown.length) {throw new ConnectError(`can't update ${unknown.join(', ')}`, Code.InvalidArgument);}
            const has = (p: string) => paths.includes(p);
            const path = itemPath(s, w.id);

            const patch: Record<string, unknown> = has('details') ? input(w.details) : {};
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
            if (Object.keys(patch).length) {await call(s, 'PATCH', path, undefined, patch);}
            if (has('plan')) {await call(s, 'PUT', `${path}/plan`, undefined, { content: required(w.plan, 'plan'), resolvedBy: 'user' });}
            if (has('pinned')) {await call(s, 'PATCH', `${path}/pin`, undefined, { pinned: w.pinned });}
            if (has('archived')) {await call(s, 'PATCH', `${path}/archive`, undefined, { archived: w.archived });}
            return { workItem: await get(s, w.id) };
        },

        async deleteWorkItem(req) {
            const s = scopeOf(req);
            await call(s, 'DELETE', itemPath(s, req.id));
            return {};
        },

        async runWorkItem(req) {
            const s = scopeOf(req);
            const body = input(req.input);
            const aiAction = req.action === WorkItemAction.AI_DRAFT || req.action === WorkItemAction.AI_IMPROVE || req.action === WorkItemAction.APPLY_AI_DRAFT;
            if (aiAction && (!s.originId || !s.repoId)) {throw new ConnectError('AI drafts need origin_id and repo_id', Code.InvalidArgument);}
            const changeAction = req.action === WorkItemAction.CREATE_CHANGE || req.action === WorkItemAction.UPDATE_CHANGE;
            if (changeAction && !s.originId) {throw new ConnectError('changes need origin_id', Code.InvalidArgument);}
            let result: unknown;
            switch (req.action) {
                case WorkItemAction.AI_DRAFT:
                    result = await call(s, 'POST', `${root(s)}/ai-draft`, undefined, body);
                    return { result: json(result) };
                case WorkItemAction.RESTORE_PLAN_VERSION: {
                    const version = Number(body.version);
                    if (!Number.isInteger(version) || version < 1) {throw new ConnectError('input.version is required', Code.InvalidArgument);}
                    delete body.version;
                    result = await call(s, 'POST', `${itemPath(s, req.id)}/plan/versions/${version}/restore`, undefined, body);
                    break;
                }
                case WorkItemAction.CREATE_CHANGE:
                    result = await call(s, 'POST', `${itemPath(s, req.id)}/changes`, undefined, body);
                    break;
                case WorkItemAction.UPDATE_CHANGE: {
                    const changeId = typeof body.changeId === 'string' ? body.changeId : '';
                    delete body.changeId;
                    result = await call(s, 'PATCH', `${itemPath(s, req.id)}/changes/${encodeURIComponent(required(changeId, 'input.changeId'))}`, undefined, body);
                    break;
                }
                case WorkItemAction.BIND_CHAT:
                    result = await call(s, 'POST', root(s, 'work-item-chat-bindings'), undefined, { ...body, workItemId: required(req.id, 'id') });
                    return { result: json(result) };
                case WorkItemAction.UNBIND_CHAT:
                    await call(s, 'DELETE', `${root(s, 'work-item-chat-bindings')}/${encodeURIComponent(required(req.id, 'id'))}`);
                    return {};
                case WorkItemAction.START_FRESH_CHAT:
                    result = await call(s, 'POST', `${root(s, 'work-item-chat-bindings')}/${encodeURIComponent(required(req.id, 'id'))}/fresh`, undefined, body);
                    return { result: json(result) };
                default: {
                    const action = ACTIONS[req.action];
                    if (!action) {throw new ConnectError(`unknown action ${req.action}`, Code.InvalidArgument);}
                    const payload = req.action === WorkItemAction.UNSPECIFIED ? { ...runSettings(req.model), ...body } : body;
                    result = await call(s, action.method ?? 'POST', `${itemPath(s, req.id)}${action.suffix}`, undefined, payload);
                }
            }
            return { workItem: await get(s, req.id), result: json(result) };
        },
    };

    return {
        listWorkItems: (req, ctx) => (isMyWork(req) ? myWork : repoItems).listWorkItems(req, ctx),
        getWorkItem: (req, ctx) => (isMyWork(req) ? myWork : repoItems).getWorkItem(req, ctx),
        createWorkItem: (req, ctx) => (isMyWork(req) ? myWork : repoItems).createWorkItem(req, ctx),
        updateWorkItem: (req, ctx) => (isMyWork(req) ? myWork : repoItems).updateWorkItem(req, ctx),
        deleteWorkItem: (req, ctx) => (isMyWork(req) ? myWork : repoItems).deleteWorkItem(req, ctx),
        runWorkItem: (req, ctx) => (isMyWork(req) ? myWork : repoItems).runWorkItem(req, ctx),
    };
}

export function registerWorkItemService(router: ConnectRouter, deps: WorkItemServiceDeps): void {
    router.service(WorkItemService, createWorkItemService(deps));
}

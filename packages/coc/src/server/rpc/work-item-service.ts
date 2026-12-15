import { create, type JsonObject } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import {
    CreateWorkItemSource, RunState, WorkItemAction, WorkItemListView, WorkItemPriority, WorkItemSchema, WorkItemService,
    WorkItemStatus, WorkItemType,
    type ModelChoice, type WorkItem,
} from '@plusplusoneplusplus/coc-api';
import type { WorkItemOps, WorkItemOpScope } from '../work-items/work-item-ops';
import { bodyWorkspaceId } from '../work-items/work-item-scope';
import { toConnectError } from './api-error';
import type { MyWorkOps } from '../workspaces/my-work-ops';
import type { Task as MyWorkTask } from '../workspaces/my-work-tasks';
import { MY_WORK_WORKSPACE_ID } from '../workspaces/my-work-workspace';

export interface WorkItemServiceDeps {
    /** The work item operations. */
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

/** The run settings body the execute op reads, from a composer model choice. */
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

/** The ops each plain item action calls, as (scope, id, input). */
type ItemAction = (ops: WorkItemOps, op: WorkItemOpScope, id: string, body: Record<string, any>) => Promise<unknown>;
const ACTIONS: Partial<Record<WorkItemAction, ItemAction>> = {
    [WorkItemAction.UNSPECIFIED]: (ops, op, id, body) => ops.execute(op, id, body),
    [WorkItemAction.SUBMIT_PULL_REQUEST]: (ops, op, id, body) => ops.submitPr(op, id, body),
    [WorkItemAction.AI_REVIEW]: (ops, op, id, body) => ops.aiReview(op, id, body),
    [WorkItemAction.RESOLVE_COMMENTS]: (ops, op, id, body) => ops.resolveComments(op, id, body),
    [WorkItemAction.REQUEST_CHANGES]: (ops, op, id, body) => ops.requestChanges(op, id, body),
    [WorkItemAction.REFINE_PLAN]: (ops, op, id, body) => ops.refinePlan(op, id, body),
    [WorkItemAction.AI_IMPROVE]: (ops, op, id, body) => ops.draftImprovement(op, id, body as never),
    [WorkItemAction.APPLY_AI_DRAFT]: (ops, op, id, body) => ops.applyDraft(op, id, body as never),
    [WorkItemAction.CONVERT_TO_GITHUB]: (ops, op, id) => ops.convertToGitHub(op, id),
    [WorkItemAction.CONVERT_TO_LOCAL]: (ops, op, id) => ops.convertToLocal(op, id),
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
    const { ops } = deps;
    const scopeOf = (req: { repoId: string; originId: string }): Scope => {
        if (!req.repoId && !req.originId) {throw new ConnectError('repo_id is required', Code.InvalidArgument);}
        return { repoId: req.repoId, originId: req.originId };
    };
    /** The ops scope: an origin (with its checkout, when named) or a workspace. */
    const opScope = (s: Scope, body?: Record<string, unknown>): WorkItemOpScope => s.originId
        ? { kind: 'origins', scopeId: s.originId, workspaceId: s.repoId || bodyWorkspaceId(body) }
        : { kind: 'workspaces', scopeId: s.repoId };
    const itemId = (id: string) => required(id, 'id');
    const get = async (s: Scope, id: string) => toWorkItem(await ops.getWorkItem(opScope(s), itemId(id)) as WorkItemJson, s.repoId);
    const input = (value: JsonObject | undefined): Record<string, any> => ({ ...(value ?? {}) });
    const myWork = createMyWorkItems(deps.myWork);
    const isMyWork = (req: { repoId: string }) => req.repoId === MY_WORK_WORKSPACE_ID;

    const repoItems: ServiceImpl<typeof WorkItemService> = {
        async listWorkItems(req) {
            const s = scopeOf(req);
            const op = opScope(s);
            const statuses = req.statuses.map(st => STATUS_NAME.get(st)).filter((st): st is string => !!st);
            const query: Record<string, string> = {};
            const type = TYPE_NAME.get(req.type);
            if (type) {query.type = type;}
            if (req.query.trim()) {query.q = req.query.trim();}
            if (req.tracker) {query.tracker = req.tracker;}

            if (req.view === WorkItemListView.TREE) {
                if (statuses.length) {query.status = statuses.join(',');}
                if (req.includeArchived) {query.includeArchived = 'true';}
                if (req.includeDone) {query.includeDone = 'true';}
                return { tree: json(await ops.getWorkItemTree(op, query)) };
            }
            if (req.view === WorkItemListView.SYNC_STATUS) {
                return { syncStatus: json(await ops.getSyncStatus(op, req.syncProvider ? { provider: req.syncProvider } : {})) };
            }

            if (req.source) {query.source = req.source;}
            const priority = PRIORITY_NAME.get(req.priority);
            if (priority) {query.priority = priority;}
            if (req.tags.length) {query.tags = req.tags.join(',');}
            if (req.refresh) {query.force = 'true';}
            const size = Math.min(req.pageSize > 0 ? req.pageSize : 50, 200);
            query.limit = String(size);

            if (req.view === WorkItemListView.GROUPED) {
                const result = await ops.listWorkItemsGrouped(op, query);
                return {
                    groups: Object.entries(result.groups ?? {}).map(([status, group]) => ({
                        status,
                        workItems: group.items.map(w => toWorkItem(w as WorkItemJson, s.repoId)),
                        total: group.total,
                        hasMore: group.hasMore,
                    })),
                };
            }

            const offset = Number.parseInt(req.pageToken || '0', 10) || 0;
            query.offset = String(offset);
            if (statuses.length) {query.status = statuses.join(',');}
            const result = await ops.listWorkItems(op, query);
            return {
                workItems: result.items.map(w => toWorkItem(w as WorkItemJson, s.repoId)),
                nextPageToken: result.hasMore ? String(offset + result.items.length) : '',
                total: result.total,
            };
        },

        async getWorkItem(req) {
            const s = scopeOf(req);
            const op = opScope(s);
            const id = itemId(req.id);
            const [workItem, planVersion, planVersions, planComparison, chatBinding] = await Promise.all([
                get(s, id),
                req.planVersion > 0 && !req.comparePlanVersion
                    ? ops.getPlanVersion(op, id, req.planVersion) : undefined,
                req.includePlanVersions ? ops.listPlanVersions(op, id) : undefined,
                req.planVersion > 0 && req.comparePlanVersion > 0
                    ? ops.comparePlanVersions(op, id, { base: String(req.planVersion), target: String(req.comparePlanVersion) })
                    : undefined,
                req.includeChatBinding
                    ? ops.getChatBinding(op, id).catch((error: unknown) => {
                        if (toConnectError(error).code === Code.NotFound) {return undefined;}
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
            const fields: Record<string, any> = {
                ...(req.title ? { title: req.title } : {}),
                ...(req.description ? { description: req.description } : {}),
                ...(TYPE_NAME.get(req.type) ? { type: TYPE_NAME.get(req.type) } : {}),
                ...(PRIORITY_NAME.get(req.priority) ? { priority: PRIORITY_NAME.get(req.priority) } : {}),
                ...(req.tags.length ? { tags: req.tags } : {}),
                ...(req.parentId ? { parentId: req.parentId } : {}),
                ...details,
            };
            let created: unknown;
            switch (req.source) {
                case CreateWorkItemSource.CHAT:
                    created = await ops.createFromChat(required(s.repoId, 'repo_id'), fields);
                    break;
                case CreateWorkItemSource.GITHUB_ISSUE:
                    created = await ops.importFromGitHub(opScope(s, fields), fields);
                    break;
                case CreateWorkItemSource.AZURE_BOARDS:
                    created = await ops.importFromAzureBoards(opScope(s, fields), fields);
                    break;
                default:
                    if (typeof fields.title !== 'string' || !fields.title.trim()) {throw new ConnectError('title is required', Code.InvalidArgument);}
                    created = await ops.createWorkItem(opScope(s, fields), { type: 'work-item', ...fields });
            }
            return { workItem: toWorkItem(created as WorkItemJson, s.repoId) };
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
            const id = itemId(w.id);

            const patch: Record<string, any> = has('details') ? input(w.details) : {};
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
            if (Object.keys(patch).length) {await ops.updateWorkItem(opScope(s, patch), id, patch);}
            if (has('plan')) {await ops.updatePlan(opScope(s), id, { content: required(w.plan, 'plan'), resolvedBy: 'user' });}
            if (has('pinned')) {await ops.setPinned(opScope(s), id, { pinned: w.pinned });}
            if (has('archived')) {await ops.setArchived(opScope(s), id, { archived: w.archived });}
            return { workItem: await get(s, id) };
        },

        async deleteWorkItem(req) {
            const s = scopeOf(req);
            await ops.deleteWorkItem(opScope(s), itemId(req.id));
            return {};
        },

        async runWorkItem(req) {
            const s = scopeOf(req);
            const body = input(req.input);
            const op = opScope(s, body);
            const aiAction = req.action === WorkItemAction.AI_DRAFT || req.action === WorkItemAction.AI_IMPROVE || req.action === WorkItemAction.APPLY_AI_DRAFT;
            if (aiAction && (!s.originId || !s.repoId)) {throw new ConnectError('AI drafts need origin_id and repo_id', Code.InvalidArgument);}
            const changeAction = req.action === WorkItemAction.CREATE_CHANGE || req.action === WorkItemAction.UPDATE_CHANGE;
            if (changeAction && !s.originId) {throw new ConnectError('changes need origin_id', Code.InvalidArgument);}
            let result: unknown;
            switch (req.action) {
                case WorkItemAction.AI_DRAFT:
                    result = await ops.draftNewItem(op, body as never);
                    return { result: json(result) };
                case WorkItemAction.RESTORE_PLAN_VERSION: {
                    const version = Number(body.version);
                    if (!Number.isInteger(version) || version < 1) {throw new ConnectError('input.version is required', Code.InvalidArgument);}
                    delete body.version;
                    result = await ops.restorePlanVersion(op, itemId(req.id), version, body);
                    break;
                }
                case WorkItemAction.CREATE_CHANGE:
                    result = await ops.createChange(op, itemId(req.id), body);
                    break;
                case WorkItemAction.UPDATE_CHANGE: {
                    const changeId = typeof body.changeId === 'string' ? body.changeId : '';
                    delete body.changeId;
                    result = await ops.updateChange(op, itemId(req.id), required(changeId, 'input.changeId'), body);
                    break;
                }
                case WorkItemAction.BIND_CHAT:
                    result = await ops.bindChat(op, { ...body, workItemId: itemId(req.id) });
                    return { result: json(result) };
                case WorkItemAction.UNBIND_CHAT:
                    await ops.unbindChat(op, itemId(req.id));
                    return {};
                case WorkItemAction.START_FRESH_CHAT:
                    result = await ops.startFreshChat(op, itemId(req.id));
                    return { result: json(result) };
                default: {
                    const action = ACTIONS[req.action];
                    if (!action) {throw new ConnectError(`unknown action ${req.action}`, Code.InvalidArgument);}
                    const payload = req.action === WorkItemAction.UNSPECIFIED ? { ...runSettings(req.model), ...body } : body;
                    result = await action(ops, op, itemId(req.id), payload);
                }
            }
            return { workItem: await get(s, req.id), result: json(result) };
        },
    };

    const pick = (req: { repoId: string }) => isMyWork(req) ? myWork : repoItems;
    return {
        listWorkItems: (req, ctx) => connect(() => pick(req).listWorkItems(req, ctx)),
        getWorkItem: (req, ctx) => connect(() => pick(req).getWorkItem(req, ctx)),
        createWorkItem: (req, ctx) => connect(() => pick(req).createWorkItem(req, ctx)),
        updateWorkItem: (req, ctx) => connect(() => pick(req).updateWorkItem(req, ctx)),
        deleteWorkItem: (req, ctx) => connect(() => pick(req).deleteWorkItem(req, ctx)),
        runWorkItem: (req, ctx) => connect(() => pick(req).runWorkItem(req, ctx)),
    } as ServiceImpl<typeof WorkItemService>;
}

export function registerWorkItemService(router: ConnectRouter, deps: WorkItemServiceDeps): void {
    router.service(WorkItemService, createWorkItemService(deps));
}

/**
 * The REST work items client's calls (`client.workItems.<op>ForOrigin` in
 * coc-client) over WorkItemService, keeping the REST answers: every item is
 * its stored record (`WorkItem.details`), lists keep `{ items, total, hasMore }`,
 * grouped lists keep `{ groups: { <status>: {...} } }`, and action answers are
 * the action's own JSON. Lets the dashboard move onto the RPC without changing
 * its work item shapes. Browser-safe.
 */
import { Code, ConnectError, type Client } from '@connectrpc/connect';
import type { JsonObject } from '@bufbuild/protobuf';
import {
    CreateWorkItemSource,
    WorkItemAction,
    WorkItemListView,
    WorkItemPriority,
    WorkItemStatus,
    WorkItemType,
    type WorkItem,
    type WorkItemService,
} from './gen/coc/v1/work_item_pb';

/** Any JSON answer; the dashboard types them with its own contracts. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

export interface WorkItemScopeOptions {
    /** The checkout an origin-scoped call runs against. */
    workspaceId?: string;
}

export interface WorkItemListFilter {
    status?: string | string[];
    source?: string;
    priority?: string;
    tags?: string[];
    type?: string;
    tracker?: string;
    q?: string;
    offset?: number;
    limit?: number;
    force?: boolean;
}

export interface WorkItemTreeListFilter {
    q?: string;
    type?: string;
    status?: string;
    tracker?: string;
    includeArchived?: boolean;
    includeDone?: boolean;
}

/** An RPC failure with the old REST status, so `err.status === 404` checks keep working. */
export class WorkItemRequestError extends Error {
    constructor(message: string, readonly status: number, readonly code: Code) {
        super(message);
        this.name = 'WorkItemRequestError';
    }
}

const STATUS_OF_CODE: Partial<Record<Code, number>> = {
    [Code.NotFound]: 404,
    [Code.InvalidArgument]: 400,
    [Code.PermissionDenied]: 403,
    [Code.FailedPrecondition]: 409,
    [Code.Unimplemented]: 501,
    [Code.Unavailable]: 503,
};

const WORK_ITEM_STATUS: Record<string, WorkItemStatus> = {
    created: WorkItemStatus.CREATED, drafting: WorkItemStatus.DRAFTING, planning: WorkItemStatus.PLANNING,
    readyToExecute: WorkItemStatus.READY, executing: WorkItemStatus.RUNNING, aiDone: WorkItemStatus.AI_DONE,
    aiFailed: WorkItemStatus.AI_FAILED, done: WorkItemStatus.DONE, failed: WorkItemStatus.FAILED,
};
const WORK_ITEM_TYPE: Record<string, WorkItemType> = {
    'work-item': WorkItemType.TASK, bug: WorkItemType.BUG, goal: WorkItemType.GOAL,
    epic: WorkItemType.EPIC, feature: WorkItemType.FEATURE, pbi: WorkItemType.PBI,
};
const WORK_ITEM_PRIORITY: Record<string, WorkItemPriority> = {
    low: WorkItemPriority.LOW, normal: WorkItemPriority.NORMAL, high: WorkItemPriority.HIGH,
};

const statusesOf = (status: string | string[] | undefined) =>
    (Array.isArray(status) ? status : status ? status.split(',') : [])
        .map(s => WORK_ITEM_STATUS[s])
        .filter((s): s is WorkItemStatus => s !== undefined);

/** The stored record behind an RPC work item. */
export const workItemRecord = (w: WorkItem | undefined): Json => (w ? { ...(w.details ?? {}) } : undefined);

const jsonOf = (value: unknown): JsonObject => JSON.parse(JSON.stringify(value ?? {})) as JsonObject;

export function createWorkItemsFacade(rpc: Client<typeof WorkItemService>) {
    const call = async <T>(run: () => Promise<T>): Promise<T> => {
        try {
            return await run();
        } catch (error) {
            if (error instanceof ConnectError) {
                throw new WorkItemRequestError(error.rawMessage || error.message, STATUS_OF_CODE[error.code] ?? 500, error.code);
            }
            throw error;
        }
    };
    const scope = (originId: string, o?: WorkItemScopeOptions) => ({ originId, repoId: o?.workspaceId ?? '' });
    const run = async (originId: string, id: string, action: WorkItemAction, input: unknown, o?: WorkItemScopeOptions, signal?: AbortSignal) => {
        const res = await call(() => rpc.runWorkItem(
            { ...scope(originId, o), id, action, input: jsonOf(input) },
            signal ? { signal } : undefined,
        ));
        return (res.result ?? {}) as Json;
    };
    const update = async (originId: string, id: string, request: Record<string, unknown>, o?: WorkItemScopeOptions): Promise<Json> => {
        const res = await call(() => rpc.updateWorkItem({
            ...scope(originId, o),
            workItem: { id, details: jsonOf(request) },
            updateMask: { paths: ['details'] },
        }));
        return workItemRecord(res.workItem);
    };
    const listFilter = (f: WorkItemListFilter | undefined) => ({
        statuses: statusesOf(f?.status),
        type: (f?.type && WORK_ITEM_TYPE[f.type]) || WorkItemType.UNSPECIFIED,
        query: f?.q ?? '',
        source: f?.source ?? '',
        priority: (f?.priority && WORK_ITEM_PRIORITY[f.priority]) || WorkItemPriority.UNSPECIFIED,
        tags: f?.tags ?? [],
        tracker: f?.tracker ?? '',
        refresh: f?.force === true,
        ...(f?.limit ? { pageSize: f.limit } : {}),
    });

    return {
        async listForOrigin(originId: string, filter?: WorkItemListFilter, o?: WorkItemScopeOptions): Promise<Json> {
            const res = await call(() => rpc.listWorkItems({
                ...scope(originId, o), ...listFilter(filter), pageToken: filter?.offset ? String(filter.offset) : '',
            }));
            return { items: res.workItems.map(workItemRecord), total: res.total, hasMore: res.nextPageToken !== '' };
        },

        async groupedForOrigin(originId: string, filter?: Omit<WorkItemListFilter, 'status' | 'offset'>, o?: WorkItemScopeOptions): Promise<Json> {
            const res = await call(() => rpc.listWorkItems({ ...scope(originId, o), ...listFilter(filter), view: WorkItemListView.GROUPED }));
            return {
                groups: Object.fromEntries(res.groups.map(g => [g.status, { items: g.workItems.map(workItemRecord), total: g.total, hasMore: g.hasMore }])),
            };
        },

        async treeForOrigin(originId: string, filter?: WorkItemTreeListFilter, o?: WorkItemScopeOptions): Promise<Json> {
            const res = await call(() => rpc.listWorkItems({
                ...scope(originId, o),
                view: WorkItemListView.TREE,
                statuses: statusesOf(filter?.status),
                type: (filter?.type && WORK_ITEM_TYPE[filter.type]) || WorkItemType.UNSPECIFIED,
                query: filter?.q ?? '',
                tracker: filter?.tracker ?? '',
                includeArchived: filter?.includeArchived === true,
                includeDone: filter?.includeDone === true,
            }));
            return res.tree ?? { roots: [], total: 0 };
        },

        async syncStatusForOrigin(originId: string, o: WorkItemScopeOptions, provider?: string): Promise<Json> {
            const res = await call(() => rpc.listWorkItems({ ...scope(originId, o), view: WorkItemListView.SYNC_STATUS, syncProvider: provider ?? '' }));
            return res.syncStatus ?? {};
        },

        async getForOrigin(originId: string, id: string, o?: WorkItemScopeOptions): Promise<Json> {
            const res = await call(() => rpc.getWorkItem({ ...scope(originId, o), id }));
            return workItemRecord(res.workItem);
        },

        async createForOrigin(originId: string, request: Record<string, unknown>, o?: WorkItemScopeOptions): Promise<Json> {
            const res = await call(() => rpc.createWorkItem({ ...scope(originId, o), details: jsonOf(request) }));
            return workItemRecord(res.workItem);
        },

        async createFromChat(workspaceId: string, request: Record<string, unknown>): Promise<Json> {
            const res = await call(() => rpc.createWorkItem({ repoId: workspaceId, source: CreateWorkItemSource.CHAT, details: jsonOf(request) }));
            return workItemRecord(res.workItem);
        },

        async importFromGitHubForOrigin(originId: string, request: Record<string, unknown>, o: WorkItemScopeOptions): Promise<Json> {
            const res = await call(() => rpc.createWorkItem({ ...scope(originId, o), source: CreateWorkItemSource.GITHUB_ISSUE, details: jsonOf(request) }));
            return workItemRecord(res.workItem);
        },

        async importFromAzureBoardsForOrigin(originId: string, request: Record<string, unknown>, o: WorkItemScopeOptions): Promise<Json> {
            const res = await call(() => rpc.createWorkItem({ ...scope(originId, o), source: CreateWorkItemSource.AZURE_BOARDS, details: jsonOf(request) }));
            return workItemRecord(res.workItem);
        },

        updateForOrigin: update,

        updateStatusForOrigin(originId: string, id: string, status: string, request?: { completedAt?: string }, o?: WorkItemScopeOptions): Promise<Json> {
            return update(originId, id, { status, ...request }, o);
        },

        async deleteForOrigin(originId: string, id: string, o?: WorkItemScopeOptions): Promise<void> {
            await call(() => rpc.deleteWorkItem({ ...scope(originId, o), id }));
        },

        async pinForOrigin(originId: string, id: string, pinned: boolean, o?: WorkItemScopeOptions): Promise<Json> {
            const res = await call(() => rpc.updateWorkItem({ ...scope(originId, o), workItem: { id, pinned }, updateMask: { paths: ['pinned'] } }));
            return workItemRecord(res.workItem);
        },

        async archiveForOrigin(originId: string, id: string, archived: boolean, o?: WorkItemScopeOptions): Promise<Json> {
            const res = await call(() => rpc.updateWorkItem({ ...scope(originId, o), workItem: { id, archived }, updateMask: { paths: ['archived'] } }));
            return workItemRecord(res.workItem);
        },

        executeForOrigin: (originId: string, id: string, request: Record<string, unknown> = {}, o?: WorkItemScopeOptions) =>
            run(originId, id, WorkItemAction.UNSPECIFIED, request, o),
        requestChangesForOrigin: (originId: string, id: string, request: Record<string, unknown>, o?: WorkItemScopeOptions) =>
            run(originId, id, WorkItemAction.REQUEST_CHANGES, request, o),
        submitPullRequestForOrigin: (originId: string, id: string, request: Record<string, unknown> = {}, o?: WorkItemScopeOptions) =>
            run(originId, id, WorkItemAction.SUBMIT_PULL_REQUEST, request, o),
        startAiReviewForOrigin: (originId: string, id: string, request: Record<string, unknown> = {}, o?: WorkItemScopeOptions) =>
            run(originId, id, WorkItemAction.AI_REVIEW, request, o),
        resolveCommentsForOrigin: (originId: string, id: string, request: Record<string, unknown>, o?: WorkItemScopeOptions) =>
            run(originId, id, WorkItemAction.RESOLVE_COMMENTS, request, o),
        refinePlanForOrigin: (originId: string, id: string, request: Record<string, unknown> = {}, o?: WorkItemScopeOptions) =>
            run(originId, id, WorkItemAction.REFINE_PLAN, request, o),
        restorePlanVersionForOrigin: (originId: string, id: string, version: number, request: Record<string, unknown> = {}, o?: WorkItemScopeOptions) =>
            run(originId, id, WorkItemAction.RESTORE_PLAN_VERSION, { ...request, version }, o),
        convertLocalEpicToGitHubForOrigin: (originId: string, id: string, o: WorkItemScopeOptions) =>
            run(originId, id, WorkItemAction.CONVERT_TO_GITHUB, {}, o),
        convertGitHubEpicToLocalForOrigin: (originId: string, id: string, o: WorkItemScopeOptions) =>
            run(originId, id, WorkItemAction.CONVERT_TO_LOCAL, {}, o),
        aiDraftForOrigin: (originId: string, request: Record<string, unknown>, o: WorkItemScopeOptions) =>
            run(originId, '', WorkItemAction.AI_DRAFT, request, o),
        aiImproveForOrigin: (originId: string, id: string, request: Record<string, unknown>, o: WorkItemScopeOptions) =>
            run(originId, id, WorkItemAction.AI_IMPROVE, request, o),
        applyAiDraftForOrigin: (originId: string, id: string, request: Record<string, unknown>, o: WorkItemScopeOptions, options: { signal?: AbortSignal } = {}) =>
            run(originId, id, WorkItemAction.APPLY_AI_DRAFT, request, o, options.signal),

        async planVersionsForOrigin(originId: string, id: string, o?: WorkItemScopeOptions): Promise<Json[]> {
            const res = await call(() => rpc.getWorkItem({ ...scope(originId, o), id, includePlanVersions: true }));
            return res.planVersions;
        },

        async getPlanVersionForOrigin(originId: string, id: string, version: number, o?: WorkItemScopeOptions): Promise<Json> {
            const res = await call(() => rpc.getWorkItem({ ...scope(originId, o), id, planVersion: version }));
            return res.planVersion ?? {};
        },

        async comparePlanVersionsForOrigin(originId: string, id: string, baseVersion: number, targetVersion: number, o?: WorkItemScopeOptions): Promise<Json> {
            const res = await call(() => rpc.getWorkItem({ ...scope(originId, o), id, planVersion: baseVersion, comparePlanVersion: targetVersion }));
            return res.planComparison ?? {};
        },

        async getChatBindingForOrigin(originId: string, id: string): Promise<Json> {
            const res = await call(() => rpc.getWorkItem({ originId, id, includeChatBinding: true }));
            if (!res.chatBinding) {throw new WorkItemRequestError('No chat binding for this work item', 404, Code.NotFound);}
            return res.chatBinding;
        },

        createChatBindingForOrigin: (originId: string, id: string, taskId: string) =>
            run(originId, id, WorkItemAction.BIND_CHAT, { taskId }),

        async deleteChatBindingForOrigin(originId: string, id: string): Promise<void> {
            await run(originId, id, WorkItemAction.UNBIND_CHAT, {});
        },

        startFreshChatForOrigin: (originId: string, id: string, workspaceId: string) =>
            run(originId, id, WorkItemAction.START_FRESH_CHAT, {}, { workspaceId }),
    };
}

export type WorkItemsFacade = ReturnType<typeof createWorkItemsFacade>;

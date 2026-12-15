/**
 * CRUD operations for CoC work items, called by WorkItemService. Create and
 * update operations delegate to the shared work-item command service
 * (`work-item-commands.ts`) for hierarchy validation, provider sync, cache
 * invalidation, and broadcast behavior.
 *
 * Items are stored per origin; a workspace scope resolves to the workspace's
 * canonical origin for shared storage/cache keys.
 */

import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { notFound, badRequest } from '../errors';
import {
    resolveWorkItemScope,
    type ResolvedWorkItemScope,
    type WorkItemOpScope,
} from './work-item-scope';
import type {
    WorkItemStore,
    WorkItemFilter,
    WorkItemStatus,
    WorkItemSource,
    WorkItemPriority,
    WorkItemType,
    WorkItem,
    WorkItemTrackerKind,
    WorkItemIndexEntry,
} from './types';
import { WORK_ITEM_TYPES, WORK_ITEM_TRACKER_KINDS, isKnownWorkItemStatus } from './types';
import type { GitHubWorkItemIssueTransport } from './work-item-sync-github-provider';
import type { AzureBoardsWorkItemTransport } from './work-item-sync-azure-boards-provider';
import type { WorkItemSyncProviderAdapter } from './work-item-sync-provider';
import type { EnqueueFunction } from './work-item-executor';
import {
    createWorkItemCommand,
    updateWorkItemCommand,
    type UpdateWorkItemCommandInput,
    type WorkItemCommandContext,
} from './work-item-commands';
import type { ProcessWebSocketServer } from '../streaming/websocket';
import {
    clearWorkItemResponseCacheForWorkspace,
    getOrRefreshWorkItemResponseCacheEntry,
    makeWorkItemGroupedResponseCacheKey,
    makeWorkItemListResponseCacheKey,
} from './work-item-response-cache';

const VALID_SOURCES: Set<string> = new Set(['manual', 'chat', 'schedule']);
const VALID_PRIORITIES: Set<string> = new Set(['high', 'normal', 'low']);
const VALID_TRACKER_KINDS: Set<string> = new Set(WORK_ITEM_TRACKER_KINDS);
export interface WorkItemCrudOpsContext {
    workItemStore: WorkItemStore;
    processStore: ProcessStore;
    enqueue?: EnqueueFunction;
    getWsServer?: () => ProcessWebSocketServer;
    /** Returns true when the workItems.hierarchy feature flag is enabled. */
    getHierarchyEnabled?: () => boolean;
    /** Returns true when remote work-item provider integration is enabled. */
    getSyncEnabled?: () => boolean;
    /** Base CoC data directory, required to resolve workspace GitHub preferences for GitHub-backed child creation. */
    dataDir?: string;
    /** Override GitHub transport for testing. Defaults to AccountsGitHubWorkItemIssueTransport. */
    githubTransport?: GitHubWorkItemIssueTransport;
    /** Override Azure Boards transport for testing. Defaults to AzureBoardsRestWorkItemTransport. */
    azureBoardsTransport?: AzureBoardsWorkItemTransport;
    /** Override Azure Boards status adapter for testing. Defaults to the Azure CLI-backed adapter. */
    azureBoardsProvider?: WorkItemSyncProviderAdapter;
}

export interface WorkItemListRouteResponse {
    items: WorkItemIndexEntry[];
    total: number;
    hasMore: boolean;
}

export interface WorkItemGroupedRouteResponse {
    groups: Record<string, { items: WorkItemIndexEntry[]; total: number; hasMore: boolean }>;
}

export async function buildWorkItemListRouteResponse(
    workItemStore: WorkItemStore,
    filter: WorkItemFilter,
): Promise<WorkItemListRouteResponse> {
    const result = await workItemStore.listWorkItems(filter);
    const hasMore = (filter.offset ?? 0) + result.items.length < result.total;
    return { items: result.items, total: result.total, hasMore };
}

export async function buildWorkItemGroupedRouteResponse(
    workItemStore: WorkItemStore,
    filter: WorkItemFilter,
): Promise<WorkItemGroupedRouteResponse> {
    const result = await workItemStore.listWorkItemsGrouped(filter);
    const groups: WorkItemGroupedRouteResponse['groups'] = {};
    for (const [status, group] of Object.entries(result.groups)) {
        groups[status] = {
            items: group.items,
            total: group.total,
            hasMore: group.items.length < group.total,
        };
    }
    return { groups };
}

/** List filters, as query-string values. */
export interface WorkItemListQuery {
    status?: string;
    source?: string;
    priority?: string;
    tags?: string;
    type?: string;
    tracker?: string;
    q?: string;
    offset?: string;
    limit?: string;
    /** `'true'` skips the response cache. */
    force?: string;
}

/** Free-form JSON body of a create/update call; the command service validates it. */
export type WorkItemBody = Record<string, any>;

function invalidateAndBroadcastRemoval(
    scope: ResolvedWorkItemScope,
    getWsServer: WorkItemCrudOpsContext['getWsServer'],
    workItemId: string,
): void {
    clearWorkItemResponseCacheForWorkspace(scope.storageRepoId);
    getWsServer?.()?.broadcastProcessEvent({
        type: 'work-item-removed',
        workspaceId: scope.storageRepoId,
        itemId: workItemId,
    });
}

export function createWorkItemCrudOps(ctx: WorkItemCrudOpsContext) {
    const { workItemStore, getWsServer } = ctx;
    // All valid types when hierarchy is enabled
    const ALL_VALID_TYPES = new Set<string>(WORK_ITEM_TYPES);
    const resolve = (op: WorkItemOpScope) => resolveWorkItemScope(ctx, op.kind, op.scopeId, op.workspaceId);

    const commandCtx: WorkItemCommandContext = {
        workItemStore,
        processStore: ctx.processStore,
        dataDir: ctx.dataDir,
        enqueue: ctx.enqueue,
        getHierarchyEnabled: ctx.getHierarchyEnabled,
        getSyncEnabled: ctx.getSyncEnabled,
        githubTransport: ctx.githubTransport,
        azureBoardsTransport: ctx.azureBoardsTransport,
        azureBoardsProvider: ctx.azureBoardsProvider,
        broadcast: event => getWsServer?.()?.broadcastProcessEvent(event),
    };

    /** Filters shared by the list and grouped views. */
    function commonFilter(scope: ResolvedWorkItemScope, query: WorkItemListQuery): WorkItemFilter {
        const filter: WorkItemFilter = { repoId: scope.storageRepoId };
        if (typeof query.source === 'string' && VALID_SOURCES.has(query.source)) {
            filter.source = query.source as WorkItemSource;
        }
        if (typeof query.priority === 'string' && VALID_PRIORITIES.has(query.priority)) {
            filter.priority = query.priority as WorkItemPriority;
        }
        if (typeof query.tags === 'string' && query.tags) {
            filter.tags = query.tags.split(',');
        }
        if (typeof query.type === 'string' && ALL_VALID_TYPES.has(query.type)) {
            filter.type = query.type as WorkItemType;
        }
        if (typeof query.tracker === 'string' && VALID_TRACKER_KINDS.has(query.tracker)) {
            filter.tracker = query.tracker as WorkItemTrackerKind;
        }
        if (typeof query.q === 'string' && query.q.trim()) {
            filter.search = query.q.trim();
        }
        if (typeof query.limit === 'string') {
            const n = parseInt(query.limit, 10);
            if (!isNaN(n) && n > 0) filter.limit = n;
        }
        return filter;
    }

    async function updateFlag(
        op: WorkItemOpScope,
        workItemId: string,
        body: WorkItemBody,
        field: 'pinned' | 'archived',
        set: (id: string, on: boolean) => Promise<WorkItem | undefined>,
    ): Promise<WorkItem> {
        const scope = await resolve(op);
        const value = body[field];
        if (typeof value !== 'boolean') {
            throw badRequest(`Missing or invalid "${field}" field (boolean)`);
        }
        const updated = await set(workItemId, value);
        if (!updated) {
            throw notFound('Work item');
        }
        clearWorkItemResponseCacheForWorkspace(scope.storageRepoId);
        getWsServer?.()?.broadcastProcessEvent({ type: 'work-item-updated', workspaceId: scope.storageRepoId, item: updated });
        return updated;
    }

    return {
        /** Lists work items with optional filters and offset/limit paging. */
        async listWorkItems(op: WorkItemOpScope, query: WorkItemListQuery = {}): Promise<WorkItemListRouteResponse> {
            const scope = await resolve(op);
            const filter = commonFilter(scope, query);
            if (typeof query.status === 'string' && query.status) {
                const statuses = query.status.split(',').filter(isKnownWorkItemStatus);
                if (statuses.length === 1) {
                    filter.status = statuses[0] as WorkItemStatus;
                } else if (statuses.length > 1) {
                    filter.status = statuses as WorkItemStatus[];
                }
            }
            if (typeof query.offset === 'string') {
                const n = parseInt(query.offset, 10);
                if (!isNaN(n) && n >= 0) filter.offset = n;
            }
            return getOrRefreshWorkItemResponseCacheEntry(
                makeWorkItemListResponseCacheKey(filter),
                scope.storageRepoId,
                'list',
                query.force === 'true',
                () => buildWorkItemListRouteResponse(workItemStore, filter),
            );
        },

        /** Lists work items grouped by status with per-group paging. */
        async listWorkItemsGrouped(op: WorkItemOpScope, query: WorkItemListQuery = {}): Promise<WorkItemGroupedRouteResponse> {
            const scope = await resolve(op);
            const filter = commonFilter(scope, query);
            return getOrRefreshWorkItemResponseCacheEntry(
                makeWorkItemGroupedResponseCacheKey(filter),
                scope.storageRepoId,
                'grouped',
                query.force === 'true',
                () => buildWorkItemGroupedRouteResponse(workItemStore, filter),
            );
        },

        async createWorkItem(op: WorkItemOpScope, body: WorkItemBody): Promise<WorkItem> {
            const scope = await resolve(op);
            return createWorkItemCommand(commandCtx, scope.commandRepoId, {
                id: body.id,
                title: body.title,
                syncLinks: body.syncLinks,
                description: body.description,
                type: body.type,
                parentId: body.parentId,
                tracker: body.tracker,
                source: body.source,
                sourceId: body.sourceId,
                priority: body.priority,
                tags: body.tags,
                autoExecute: body.autoExecute,
                successCriteria: body.successCriteria,
                storageRepoId: scope.storageRepoId,
                plan: body.plan,
            });
        },

        async getWorkItem(op: WorkItemOpScope, workItemId: string): Promise<WorkItem> {
            const scope = await resolve(op);
            const item = await workItemStore.getWorkItem(workItemId, scope.storageRepoId);
            if (!item) {
                throw notFound('Work item');
            }
            return item;
        },

        async updateWorkItem(op: WorkItemOpScope, workItemId: string, body: WorkItemBody): Promise<WorkItem> {
            const scope = await resolve(op);
            const input: UpdateWorkItemCommandInput = {};
            if (body.title !== undefined) input.title = body.title;
            if (body.description !== undefined) input.description = body.description;
            if (body.status !== undefined) input.status = body.status;
            if (body.priority !== undefined) input.priority = body.priority;
            if (body.tags !== undefined) input.tags = body.tags;
            if (body.autoExecute !== undefined) input.autoExecute = body.autoExecute;
            if (body.completedAt !== undefined) input.completedAt = body.completedAt;
            if (body.reviewComments !== undefined) input.reviewComments = body.reviewComments;
            if (body.successCriteria !== undefined) input.successCriteria = body.successCriteria;
            if (body.grillSessionId !== undefined) input.grillSessionId = body.grillSessionId;
            if (body.syncLinks !== undefined) input.syncLinks = body.syncLinks;
            if (body.plan !== undefined) input.plan = body.plan;
            if (body.tracker !== undefined) input.tracker = body.tracker;
            if ('parentId' in body) input.parentId = body.parentId;
            if (body.syncConflictResolution !== undefined) input.syncConflictResolution = body.syncConflictResolution;
            input.storageRepoId = scope.storageRepoId;
            return updateWorkItemCommand(commandCtx, scope.commandRepoId, workItemId, input);
        },

        /** Incorporates review comments into the plan and moves the item back to readyToExecute. */
        async requestChanges(op: WorkItemOpScope, workItemId: string, body: WorkItemBody) {
            const scope = await resolve(op);
            const comments = body.comments;
            if (!Array.isArray(comments) || comments.length === 0) {
                throw badRequest('At least one comment is required');
            }

            const item = await workItemStore.getWorkItem(workItemId, scope.storageRepoId);
            if (!item) {
                throw notFound('Work item');
            }

            if (item.status !== 'aiDone') {
                throw badRequest(
                    `Cannot request changes in status '${item.status}'. Work item must be in 'aiDone' status.`
                );
            }

            // Build new plan version incorporating the comments
            const now = new Date().toISOString();
            const currentPlan = item.plan?.content || '';
            const source: string | undefined = body.source; // 'diff-comments' | undefined
            const commentBlock = comments.map((c: string, i: number) => `${i + 1}. ${c}`).join('\n');
            const heading = source === 'diff-comments'
                ? '## Diff Review Comments (to address)'
                : '## Review Comments (to address)';
            const newContent = currentPlan + '\n\n' + heading + '\n\n' + commentBlock;
            const newVersion = (item.plan?.version ?? 0) + 1;

            const planVersion = {
                version: newVersion,
                content: newContent,
                createdAt: now,
                resolvedBy: 'user' as const,
                source: 'user' as const,
                authorType: 'user' as const,
                reason: source === 'diff-comments'
                    ? `Incorporated ${comments.length} diff review comment(s)`
                    : `Incorporated ${comments.length} review comment(s)`,
                summary: source === 'diff-comments'
                    ? `Incorporated ${comments.length} diff review comment(s)`
                    : `Incorporated ${comments.length} review comment(s)`,
            };

            await workItemStore.savePlanVersion(workItemId, planVersion, scope.storageRepoId);
            const updated = await workItemStore.updateWorkItem(workItemId, {
                status: 'readyToExecute',
                currentContentVersion: newVersion,
                plan: {
                    version: newVersion,
                    currentVersion: newVersion,
                    content: newContent,
                    updatedAt: now,
                    resolvedBy: 'user',
                    source: 'user',
                    reason: planVersion.reason,
                },
                reviewComments: [],
            }, scope.storageRepoId);

            if (updated) {
                clearWorkItemResponseCacheForWorkspace(scope.storageRepoId);
                getWsServer?.()?.broadcastProcessEvent({ type: 'work-item-updated', workspaceId: scope.storageRepoId, item: updated });
            }

            return { plan: planVersion, newVersion };
        },

        async deleteWorkItem(op: WorkItemOpScope, workItemId: string): Promise<void> {
            const scope = await resolve(op);
            const removed = await workItemStore.removeWorkItem(workItemId);
            if (!removed) {
                throw notFound('Work item');
            }
            invalidateAndBroadcastRemoval(scope, getWsServer, workItemId);
        },

        /** Pins (`{ pinned: true }`) or unpins a work item. */
        setPinned(op: WorkItemOpScope, workItemId: string, body: WorkItemBody): Promise<WorkItem> {
            return updateFlag(op, workItemId, body, 'pinned', (id, on) => on
                ? workItemStore.pinWorkItem(id, new Date().toISOString())
                : workItemStore.unpinWorkItem(id));
        },

        /** Archives (`{ archived: true }`) or unarchives a work item. */
        setArchived(op: WorkItemOpScope, workItemId: string, body: WorkItemBody): Promise<WorkItem> {
            return updateFlag(op, workItemId, body, 'archived', (id, on) => on
                ? workItemStore.archiveWorkItem(id, new Date().toISOString())
                : workItemStore.unarchiveWorkItem(id));
        },
    };
}

export type WorkItemCrudOps = ReturnType<typeof createWorkItemCrudOps>;

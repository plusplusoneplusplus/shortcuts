/**
 * A "Change" bundles a plan version with the git commits produced during
 * the corresponding execution cycle. Called by WorkItemService: list, create
 * and update the changes of an origin's work item.
 */

import * as crypto from 'crypto';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { notFound, badRequest } from '../errors';
import type { WorkItemStore, WorkItemChange } from './types';
import type { ProcessWebSocketServer } from '../streaming/websocket';
import { clearWorkItemResponseCacheForWorkspace } from './work-item-response-cache';
import {
    resolveWorkItemScope,
    type ResolvedWorkItemScope,
    type WorkItemOpScope,
} from './work-item-scope';

export interface WorkItemChangesOpsContext {
    workItemStore: WorkItemStore;
    processStore?: Pick<ProcessStore, 'getWorkspaces' | 'updateWorkspace'>;
    getWsServer?: () => ProcessWebSocketServer;
}

/** Free-form JSON body of a change write. */
export type WorkItemChangeBody = Record<string, any>;

/** Changes live on origin-scoped items only. */
async function resolveChangesScope(
    ctx: WorkItemChangesOpsContext,
    op: WorkItemOpScope,
): Promise<ResolvedWorkItemScope> {
    if (op.kind !== 'origins') {
        throw badRequest('Work item changes are origin-scoped');
    }
    const originId = op.scopeId;
    const workspaceId = op.workspaceId;
    if (ctx.processStore) {
        return resolveWorkItemScope(
            { processStore: ctx.processStore as ProcessStore },
            'origins',
            originId,
            workspaceId,
        );
    }

    return {
        kind: 'origins',
        scopeId: originId,
        storageRepoId: originId,
        commandRepoId: workspaceId ?? originId,
        workspaceId,
    };
}

export function createWorkItemChangesOps(ctx: WorkItemChangesOpsContext) {
    const { workItemStore } = ctx;

    async function requireItem(scope: ResolvedWorkItemScope, workItemId: string) {
        const item = await workItemStore.getWorkItem(workItemId, scope.storageRepoId);
        if (!item) throw notFound('Work item');
        return item;
    }

    return {
        async listChanges(op: WorkItemOpScope, workItemId: string): Promise<WorkItemChange[]> {
            const scope = await resolveChangesScope(ctx, op);
            await requireItem(scope, workItemId);
            return workItemStore.getChanges(workItemId, scope.storageRepoId);
        },

        /** Opens a change (e.g. on a plan save). */
        async createChange(op: WorkItemOpScope, workItemId: string, body: WorkItemChangeBody = {}): Promise<WorkItemChange> {
            const scope = await resolveChangesScope(ctx, op);
            const item = await requireItem(scope, workItemId);

            const now = new Date().toISOString();
            const change: WorkItemChange = {
                id: crypto.randomUUID(),
                planVersion: typeof body.planVersion === 'number' ? body.planVersion : (item.plan?.version ?? 0),
                commits: [],
                startedAt: now,
                status: 'open',
                ...(body.taskId ? { taskId: body.taskId } : {}),
                ...(body.headBefore ? { headBefore: body.headBefore } : {}),
            };

            await workItemStore.addChange(workItemId, change, scope.storageRepoId);
            clearWorkItemResponseCacheForWorkspace(scope.storageRepoId);
            return change;
        },

        /** Updates a change (attach commits, close). */
        async updateChange(op: WorkItemOpScope, workItemId: string, changeId: string, body: WorkItemChangeBody = {}): Promise<WorkItemChange> {
            const scope = await resolveChangesScope(ctx, op);
            await requireItem(scope, workItemId);

            const changes = await workItemStore.getChanges(workItemId, scope.storageRepoId);
            const existing = changes.find(c => c.id === changeId);
            if (!existing) throw notFound('Change');

            const updates: Partial<WorkItemChange> = {};
            if (body.commits !== undefined) updates.commits = body.commits;
            if (body.status !== undefined) {
                if (body.status !== 'open' && body.status !== 'closed') {
                    throw badRequest('status must be "open" or "closed"');
                }
                updates.status = body.status;
            }
            if (body.completedAt !== undefined) updates.completedAt = body.completedAt;
            if (body.taskId !== undefined) updates.taskId = body.taskId;
            if (body.headBefore !== undefined) updates.headBefore = body.headBefore;

            await workItemStore.updateChange(workItemId, changeId, updates, scope.storageRepoId);
            clearWorkItemResponseCacheForWorkspace(scope.storageRepoId);

            const updatedItem = await workItemStore.getWorkItem(workItemId, scope.storageRepoId);
            const updatedChange = updatedItem?.changes?.find(c => c.id === changeId);
            return updatedChange ?? { ...existing, ...updates };
        },
    };
}

export type WorkItemChangesOps = ReturnType<typeof createWorkItemChangesOps>;

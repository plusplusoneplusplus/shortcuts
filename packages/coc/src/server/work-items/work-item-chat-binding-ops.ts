/**
 * CRUD operations on origin + workItemId -> chat task bindings, called by
 * WorkItemService. A workspace scope resolves its workspace to an origin.
 */

import type { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { notFound, badRequest } from '../errors';
import { WorkItemChatBindingStore } from '../processes/work-item-chat-binding-store';
import { startFreshLensChat } from '../processes/fresh-lens-chat-binding';
import {
    legacyWorkspaceIdsForWorkItemOrigin,
    workspaceOriginId,
    type WorkItemOpScope,
} from './work-item-scope';

const MAX_WORK_ITEM_ID_LENGTH = 512;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

export interface WorkItemChatBindingOpsContext {
    store: ProcessStore;
    db: NativeDatabase;
}

interface ResolvedWorkItemChatBindingScope {
    scopeId: string;
    legacyScopeIds: string[];
    workspace?: WorkspaceInfo;
}

function isValidWorkItemId(value: unknown): value is string {
    return typeof value === 'string'
        && value.trim().length > 0
        && value.length <= MAX_WORK_ITEM_ID_LENGTH
        && !CONTROL_CHAR_RE.test(value);
}

function requireWorkItemId(value: unknown): string {
    if (!isValidWorkItemId(value)) {
        throw badRequest('Missing or invalid field: workItemId');
    }
    return value;
}

async function resolveWorkItemChatBindingScope(
    store: ProcessStore,
    op: WorkItemOpScope,
    requireWorkspace: boolean,
): Promise<ResolvedWorkItemChatBindingScope> {
    const { kind, scopeId: routeScopeId, workspaceId } = op;
    const workspaces = await store.getWorkspaces();
    if (kind === 'workspaces') {
        const workspace = workspaces.find(entry => entry.id === routeScopeId);
        if (!workspace) {
            throw notFound('Workspace');
        }
        const originId = await workspaceOriginId(workspace, store);
        return {
            scopeId: originId,
            legacyScopeIds: await legacyWorkspaceIdsForWorkItemOrigin(store, originId),
            workspace,
        };
    }

    if (workspaceId) {
        const workspace = workspaces.find(entry => entry.id === workspaceId);
        if (!workspace) {
            throw badRequest(`workspaceId '${workspaceId}' is not registered`);
        }
        const resolvedOriginId = await workspaceOriginId(workspace, store);
        if (resolvedOriginId !== routeScopeId) {
            throw badRequest(`workspaceId '${workspaceId}' resolves to origin '${resolvedOriginId}', not '${routeScopeId}'`);
        }
        return {
            scopeId: routeScopeId,
            legacyScopeIds: await legacyWorkspaceIdsForWorkItemOrigin(store, routeScopeId),
            workspace,
        };
    }

    if (requireWorkspace) {
        throw badRequest('workspaceId is required for origin-scoped fresh work item chat bindings');
    }

    return {
        scopeId: routeScopeId,
        legacyScopeIds: await legacyWorkspaceIdsForWorkItemOrigin(store, routeScopeId),
    };
}

export function createWorkItemChatBindingOps(ctx: WorkItemChatBindingOpsContext) {
    const { store, db } = ctx;
    const bindingStore = new WorkItemChatBindingStore(db);

    return {
        /** Archives the bound chat and clears the binding. */
        async startFreshChat(op: WorkItemOpScope, workItemId: string) {
            requireWorkItemId(workItemId);
            const scope = await resolveWorkItemChatBindingScope(store, op, true);
            if (!scope.workspace) {
                throw badRequest('workspaceId is required for origin-scoped fresh work item chat bindings');
            }
            const archivedTaskId = await startFreshLensChat({
                store,
                workspaceId: scope.workspace.id,
                binding: bindingStore.get(scope.scopeId, workItemId, scope.legacyScopeIds),
                unbind: () => bindingStore.unbind(scope.scopeId, workItemId, scope.legacyScopeIds),
            });
            return { workItemId, archivedTaskId };
        },

        async listChatBindings(op: WorkItemOpScope) {
            const scope = await resolveWorkItemChatBindingScope(store, op, false);
            return { bindings: bindingStore.list(scope.scopeId, scope.legacyScopeIds) };
        },

        async getChatBinding(op: WorkItemOpScope, workItemId: string) {
            requireWorkItemId(workItemId);
            const scope = await resolveWorkItemChatBindingScope(store, op, false);
            const binding = bindingStore.get(scope.scopeId, workItemId, scope.legacyScopeIds);
            if (!binding) {
                throw notFound('Binding');
            }
            return { workItemId, taskId: binding.taskId };
        },

        /** Binds `workItemId` to chat task `taskId`. */
        async bindChat(op: WorkItemOpScope, body: { workItemId?: unknown; taskId?: unknown }) {
            const { workItemId, taskId } = body;
            const boundId = requireWorkItemId(workItemId);
            if (typeof taskId !== 'string' || taskId.length === 0) {
                throw badRequest('Missing or invalid field: taskId');
            }
            const scope = await resolveWorkItemChatBindingScope(store, op, false);
            bindingStore.bind(scope.scopeId, boundId, taskId, scope.legacyScopeIds);
            return { workItemId: boundId, taskId };
        },

        async unbindChat(op: WorkItemOpScope, workItemId: string): Promise<void> {
            requireWorkItemId(workItemId);
            const scope = await resolveWorkItemChatBindingScope(store, op, false);
            bindingStore.unbind(scope.scopeId, workItemId, scope.legacyScopeIds);
        },
    };
}

export type WorkItemChatBindingOps = ReturnType<typeof createWorkItemChatBindingOps>;

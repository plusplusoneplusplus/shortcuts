import {
    type ProcessStore,
    type WorkspaceInfo,
} from '@plusplusoneplusplus/forge';
import {
    resolveWorkspaceOriginId,
    sameOriginWorkspaceIds,
} from '../repos/origin-scope';
import { badRequest } from '../errors';

export type WorkItemScopeKind = 'workspaces' | 'origins';

/**
 * The scope a work item operation is called with: the item family's owner
 * (a workspace id, or an origin id) and, for an origin, the checkout to run
 * commands in.
 */
export interface WorkItemOpScope {
    kind: WorkItemScopeKind;
    scopeId: string;
    workspaceId?: string;
}

export interface ResolvedWorkItemScope {
    kind: WorkItemScopeKind;
    scopeId: string;
    storageRepoId: string;
    commandRepoId: string;
    workspaceId?: string;
}

export function bodyWorkspaceId(body: unknown): string | undefined {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
    const raw = (body as Record<string, unknown>).workspaceId;
    return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

/**
 * Resolve a workspace record to its canonical origin id. Thin facade over the
 * shared origin-scope resolver so route handlers and the binding store keep one
 * import surface.
 */
export async function workspaceOriginId(
    workspace: WorkspaceInfo,
    processStore?: Pick<ProcessStore, 'updateWorkspace'>,
): Promise<string> {
    return resolveWorkspaceOriginId(workspace, processStore);
}

export async function resolveWorkspaceWorkItemOriginId(
    processStore: Pick<ProcessStore, 'getWorkspaces' | 'updateWorkspace'>,
    workspaceId: string,
): Promise<string> {
    const workspaces = await processStore.getWorkspaces();
    const workspace = workspaces.find(entry => entry.id === workspaceId);
    return workspace ? resolveWorkspaceOriginId(workspace, processStore) : workspaceId;
}

export async function legacyWorkspaceIdsForWorkItemOrigin(
    processStore: Pick<ProcessStore, 'getWorkspaces' | 'updateWorkspace'>,
    originId: string,
): Promise<string[]> {
    return sameOriginWorkspaceIds(processStore, originId);
}

export async function resolveWorkItemScope(
    ctx: Pick<{ processStore: ProcessStore }, 'processStore'>,
    kind: WorkItemScopeKind,
    scopeId: string,
    workspaceId?: string,
): Promise<ResolvedWorkItemScope> {
    if (kind === 'origins') {
        if (!workspaceId) {
            return {
                kind,
                scopeId,
                storageRepoId: scopeId,
                commandRepoId: scopeId,
            };
        }

        const workspaces = await ctx.processStore?.getWorkspaces?.() ?? [];
        const workspace = workspaces.find(entry => entry.id === workspaceId);
        if (!workspace) {
            throw badRequest(`workspaceId '${workspaceId}' is not registered`);
        }
        const resolvedOriginId = await workspaceOriginId(workspace, ctx.processStore);
        if (resolvedOriginId !== scopeId) {
            throw badRequest(`workspaceId '${workspaceId}' resolves to origin '${resolvedOriginId}', not '${scopeId}'`);
        }
        return {
            kind,
            scopeId,
            storageRepoId: scopeId,
            commandRepoId: workspaceId,
            workspaceId,
        };
    }

    const workspaces = await ctx.processStore?.getWorkspaces?.() ?? [];
    const workspace = workspaces.find(entry => entry.id === scopeId);
    const storageRepoId = workspace
        ? await workspaceOriginId(workspace, ctx.processStore)
        : scopeId;
    return {
        kind,
        scopeId,
        storageRepoId,
        commandRepoId: scopeId,
        workspaceId: scopeId,
    };
}

/**
 * Repo-group routes that are still HTTP: Pull all, the aggregated chat feed
 * and the project files bytes route. Group file and content search are
 * FileService on a project root (`workspaces/project-search-ops.ts`). Create, read, edit, delete, thread marks and the access snapshot
 * are ProjectService (`rpc/project-service.ts`); `addMember` stays here for
 * the add-project-repo tool.
 */

import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { sendJSON } from '../core/api-handler';
import { APIError, handleAPIError, badRequest, notFound } from '../errors';
import type { Route } from '../types';
import { mapBounded } from './repo-group-search';
import {
    readRepoGroup,
    resolveRepoGroupMembers,
    updateRepoGroup,
    RepoGroupValidationError,
    type RepoGroupMember,
} from './repo-group-workspace';
import { registerProjectFilesRoutes } from './project-files-handler';
import { startSafePull, type SafePullDepsFactory, type SafePullResult } from '../git/safe-pull';
import {
    buildRepoGroupChatFeed,
    InvalidRepoGroupChatQueryError,
    parseRepoGroupChatFeedQuery,
    StaleRepoGroupCursorError,
    type RepoGroupChatFeedDeps,
} from './repo-group-chat-feed';

/** Minimal broadcast surface of the process WebSocket server. */
interface TopologyBroadcaster {
    broadcastProcessEvent(event: {
        type: 'workspace-topology-changed';
        workspaceId: string;
        action: 'added' | 'updated' | 'removed';
        timestamp: number;
    }): void;
}

export interface RepoGroupRouteDeps {
    /** Live owning-server policy; missing means disabled. */
    getExclusiveWriterEnabled?: () => boolean;
    /** Broadcast workspace topology changes to connected dashboard clients. */
    getWsServer?: () => TopologyBroadcaster | undefined;
    /**
     * Called after a new group workspace is registered so the server can wire
     * runtime services (queue-bridge repo-id map, schedule manager) the same
     * way the startup workspace sweep does for pre-existing workspaces.
     */
    onGroupRegistered?: (ws: WorkspaceInfo) => void | Promise<void>;
    /** One workspace's queue snapshot for the aggregated chat feed; absent ⇒ history only. */
    readQueue?: RepoGroupChatFeedDeps['readQueue'];
    /** Live bot-managed-conversations flag for history row projection. */
    getBotControlEnabled?: () => boolean;
    /** Binds unattended-pull deps for one member; absent ⇒ Pull all is unavailable. */
    safePullDeps?: SafePullDepsFactory;
    /** A project was created, edited or deleted: re-run chat ownership (`project-chat-ownership.ts`). */
    onProjectsChanged?: () => void;
}

/** Project membership changes other server code makes through the same path as `PATCH /api/repo-groups/:id`. */
export interface RepoGroupMembership {
    /**
     * Add an already-registered repo to a project and return the new members.
     * Throws `RepoGroupValidationError` for an unknown, virtual or existing member,
     * and an Error when the project does not exist.
     */
    addMember(groupId: string, workspaceId: string, options?: { readOnly?: boolean; description?: string }): Promise<RepoGroupMember[]>;
}

/** Members pulled at once by Pull all — bounds SSH/credential prompts and disk load. */
export const REPO_GROUP_PULL_ALL_CONCURRENCY = 3;

/** One member's Pull all result, in member order. */
export interface RepoGroupPullAllResult extends Omit<SafePullResult, 'outcome'> {
    workspaceId: string;
    name?: string;
    outcome: SafePullResult['outcome'] | 'skipped-stale';
}


export function registerRepoGroupRoutes(
    routes: Route[],
    store: ProcessStore,
    dataDir: string,
    deps: RepoGroupRouteDeps = {},
): RepoGroupMembership {

    function broadcast(workspaceId: string, action: 'added' | 'updated' | 'removed'): void {
        deps.getWsServer?.()?.broadcastProcessEvent({
            type: 'workspace-topology-changed',
            workspaceId,
            action,
            timestamp: Date.now(),
        });
    }

    /** Shared by `PATCH /api/repo-groups/:id` and {@link RepoGroupMembership}: save, notify, return resolved members. */
    async function applyUpdate(id: string, updates: Parameters<typeof updateRepoGroup>[3]) {
        const updated = await updateRepoGroup(dataDir, store, id, updates, { exclusiveWriter: deps.getExclusiveWriterEnabled?.() === true });
        if (!updated) return undefined;
        broadcast(id, 'updated');
        deps.onProjectsChanged?.();
        return { updated, members: await resolveRepoGroupMembers(dataDir, store, id) };
    }

    // ------------------------------------------------------------------
    // POST /api/repo-groups/:id/git/pull-all — unattended pull --rebase of
    // every live member, current branch only. Waits for every pull to finish.
    // ------------------------------------------------------------------
    routes.push({
        method: 'POST',
        pattern: /^\/api\/repo-groups\/([^/]+)\/git\/pull-all$/,
        handler: async (_req, res, match) => {
            try {
                const id = decodeURIComponent(match![1]);
                if (!readRepoGroup(dataDir, id)) {
                    return handleAPIError(res, notFound('Project'));
                }
                const safePullDeps = deps.safePullDeps;
                if (!safePullDeps) throw new Error('Project pull is unavailable');
                const members = await resolveRepoGroupMembers(dataDir, store, id);
                const results = await mapBounded(members, REPO_GROUP_PULL_ALL_CONCURRENCY,
                    async (member): Promise<RepoGroupPullAllResult> => {
                        const base = { workspaceId: member.workspaceId, ...(member.name ? { name: member.name } : {}) };
                        if (member.stale || !member.rootPath) {
                            return { ...base, outcome: 'skipped-stale', message: member.staleReason ?? 'workspace-removed' };
                        }
                        const { result } = await startSafePull(safePullDeps(member.workspaceId, member.rootPath));
                        return { ...base, ...(await result) };
                    });
                sendJSON(res, 200, { results });
            } catch (err) {
                handleAPIError(res, err);
            }
        },
    });

    // ------------------------------------------------------------------
    // GET /api/repo-groups/:id/chats — read-only aggregated chat feed
    // ------------------------------------------------------------------
    routes.push({
        method: 'GET',
        pattern: /^\/api\/repo-groups\/([^/]+)\/chats$/,
        handler: async (req, res, match) => {
            try {
                const id = decodeURIComponent(match![1]);
                if (!readRepoGroup(dataDir, id)) {
                    return handleAPIError(res, notFound('Project'));
                }
                const query = parseRepoGroupChatFeedQuery(new URL(req.url ?? '', 'http://localhost').searchParams);
                const members = await resolveRepoGroupMembers(dataDir, store, id);
                sendJSON(res, 200, await buildRepoGroupChatFeed(
                    { store, readQueue: deps.readQueue, botControlEnabled: deps.getBotControlEnabled?.() === true },
                    id,
                    members,
                    query,
                ));
            } catch (err) {
                if (err instanceof InvalidRepoGroupChatQueryError) return handleAPIError(res, badRequest(err.message));
                if (err instanceof StaleRepoGroupCursorError) return handleAPIError(res, new APIError(409, err.message, err.code));
                handleAPIError(res, err);
            }
        },
    });

    registerProjectFilesRoutes(routes, dataDir);
    return {
        async addMember(groupId, workspaceId, options = {}) {
            const current = readRepoGroup(dataDir, groupId);
            if (!current) throw new Error('Project not found');
            if (current.members.includes(workspaceId)) {
                throw new RepoGroupValidationError(`"${workspaceId}" is already a member of this project`);
            }
            const result = await applyUpdate(groupId, {
                members: [...current.members, workspaceId],
                ...(options.readOnly !== undefined ? { readOnly: { [workspaceId]: options.readOnly } } : {}),
                ...(options.description ? { descriptions: { [workspaceId]: options.description } } : {}),
            });
            if (!result) throw new Error('Project not found');
            return result.members;
        },
    };
}

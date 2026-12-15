/**
 * Repo-group routes that are still HTTP: the project files bytes route. Group
 * file and content search are FileService on a project root
 * (`workspaces/project-search-ops.ts`); Pull all and the aggregated chat feed
 * are GitService.Run `pull_all` and ChatService.ListChats `project_feed`
 * (`workspaces/project-activity-ops.ts`). Create, read, edit, delete, thread marks and the access snapshot
 * are ProjectService (`rpc/project-service.ts`); `addMember` stays here for
 * the add-project-repo tool.
 */

import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import type { Route } from '../types';
import {
    readRepoGroup,
    resolveRepoGroupMembers,
    updateRepoGroup,
    RepoGroupValidationError,
    type RepoGroupMember,
} from './repo-group-workspace';
import { registerProjectFilesRoutes } from './project-files-handler';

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

/**
 * Repo-group routes that are still HTTP: the project files bytes route. Group
 * file and content search are FileService on a project root
 * (`workspaces/project-search-ops.ts`); Pull all and the aggregated chat feed
 * are GitService.Run `pull_all` and ChatService.ListChats `project_feed`
 * (`workspaces/project-activity-ops.ts`). Create, read, edit, delete, thread marks and the access snapshot
 * are ProjectService (`rpc/project-service.ts`); the {@link RepoGroupMembership}
 * calls stay here for the add-project-repo tool.
 */

import * as path from 'path';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import type { Route } from '../types';
import {
    readRepoGroup,
    resolveRepoGroupMembers,
    updateRepoGroup,
    RepoGroupValidationError,
    type RepoGroupMember,
} from './repo-group-workspace';
import { addProjectRepos, type AddProjectRepoInput } from '@plusplusoneplusplus/coc-native';
import { registerProjectFilesRoutes } from './project-files-handler';
import { registerRepoFolder } from './repo-registration';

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

interface MemberOptions {
    readOnly?: boolean;
    description?: string;
}

/** Project membership changes other server code makes through the same path as `PATCH /api/repo-groups/:id`. */
export interface RepoGroupMembership {
    /**
     * Add an already-registered repo to a project and return the new members.
     * Throws `RepoGroupValidationError` for an unknown, virtual or existing member,
     * and an Error when the project does not exist.
     */
    addMember(groupId: string, workspaceId: string, options?: MemberOptions): Promise<RepoGroupMember[]>;
    /** Register a folder on this computer as a repo and add it to a project. */
    addFolder(groupId: string, rootPath: string, options?: MemberOptions): Promise<RepoGroupMember[]>;
    /** Add a repo to a project by URL; it is cloned when a chat first needs it. */
    addRepo(groupId: string, repo: AddProjectRepoInput): Promise<void>;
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
    const membership: RepoGroupMembership = {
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
        async addFolder(groupId, rootPath, options) {
            if (!readRepoGroup(dataDir, groupId)) throw new Error('Project not found');
            // Registered since the caller looked: keep that registration's name and color.
            const known = (await store.getWorkspaces()).find(ws => !ws.virtual && ws.rootPath && path.resolve(ws.rootPath) === path.resolve(rootPath));
            const ws = known ?? await registerRepoFolder(store, { name: path.basename(rootPath) || rootPath, rootPath });
            if (!known) broadcast(ws.id, 'added');
            return membership.addMember(groupId, ws.id, options);
        },
        async addRepo(groupId, repo) {
            if (!await addProjectRepos(dataDir, store, groupId, [repo])) throw new Error('Project not found');
            broadcast(groupId, 'updated');
            deps.onProjectsChanged?.();
        },
    };
    return membership;
}

/**
 * CoC-created git worktrees: list and remove, over coc-native's
 * `GitWorktrees`. Behind GitService (ListWorktrees, Run remove_worktree)
 * while the opt-in execution setting is on.
 */

import { GitWorktrees, WorktreeError } from '@plusplusoneplusplus/coc-native';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { WorktreeMetadata } from '@plusplusoneplusplus/coc-shared/coc';
import { badRequest, conflict, APIError } from '../errors';

export interface WorktreeOpsDeps {
    store?: ProcessStore;
    dataDir?: string;
    /** Whether the opt-in Git worktree execution feature flag is on. */
    getGitWorktreeExecutionEnabled?: () => boolean;
}

export interface WorktreeOps {
    /** Newest first; empty while the feature is off. */
    list(workspaceId: string): Promise<WorktreeMetadata[]>;
    remove(workspaceId: string, id: string): Promise<{ worktree: WorktreeMetadata; alreadyCleaned: boolean }>;
}

export function createWorktreeOps(deps: WorktreeOpsDeps): WorktreeOps {
    const { store, dataDir } = deps;
    const enabled = () => deps.getGitWorktreeExecutionEnabled?.() === true;
    return {
        async list(workspaceId) {
            if (!enabled() || !dataDir || !store) {return [];}
            return new GitWorktrees(store.getDatabase(), dataDir).list(workspaceId);
        },
        async remove(workspaceId, id) {
            if (!id) {throw badRequest('Missing worktree ID');}
            if (!enabled()) {throw badRequest('Git worktree execution is not enabled');}
            if (!dataDir || !store) {throw badRequest('Git worktree execution is not available on this server');}
            const root = (await store.getWorkspaces()).find(w => w.id === workspaceId)?.rootPath;
            try {
                return await new GitWorktrees(store.getDatabase(), dataDir).remove(workspaceId, id, root);
            } catch (err) {
                if (!(err instanceof WorktreeError)) {throw err;}
                throw err.status === 409 ? conflict(err.message)
                    : new APIError(err.status, err.message, err.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST');
            }
        },
    };
}

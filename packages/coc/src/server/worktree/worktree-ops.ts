/**
 * CoC-created git worktrees: list and remove. Shared by GitService
 * (ListWorktrees, Run remove_worktree) and the worktree REST routes.
 *
 * Removal only touches CoC-created worktrees recorded in the metadata store;
 * it never deletes the generated branch, is refused while a linked task or
 * session is still running, and surfaces Git's own error (leaving the record
 * intact) when Git refuses removal, e.g. for a dirty worktree. No --force.
 */

import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { WorktreeMetadata } from '@plusplusoneplusplus/coc-shared/coc';
import { badRequest, conflict, notFound } from '../errors';
import { RalphSessionStore } from '@plusplusoneplusplus/coc-native';
import { GitWorktreeService } from './worktree-service';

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

const RUNNING_STATUSES = new Set(['queued', 'running', 'cancelling']);

/**
 * Whether a worktree's linked process or Ralph session is still running.
 * Best-effort: a lookup failure counts as not running, so a broken link never
 * blocks cleanup forever.
 */
async function isWorktreeRunning(record: WorktreeMetadata, store: ProcessStore | undefined, dataDir: string | undefined): Promise<boolean> {
    if (store && record.processId) {
        try {
            const proc = await store.getProcess(record.processId, record.workspaceId);
            if (proc && RUNNING_STATUSES.has(proc.status)) {return true;}
        } catch {
            // A missing or unreadable process does not block cleanup.
        }
    }
    if (dataDir && record.ralphSessionId) {
        try {
            const session = await new RalphSessionStore({ dataDir }).readSessionRecord(record.workspaceId, record.ralphSessionId);
            if (session) {
                if (session.phase !== 'complete' && !session.terminalReason) {return true;}
                if (session.iterations?.some(it => it.status === 'running')) {return true;}
            }
        } catch {
            // A missing or unreadable journal does not block cleanup.
        }
    }
    return false;
}

export function createWorktreeOps(deps: WorktreeOpsDeps): WorktreeOps {
    const { store, dataDir } = deps;
    const enabled = () => deps.getGitWorktreeExecutionEnabled?.() === true;
    const service = () => new GitWorktreeService({ dataDir: dataDir!, db: store!.getDatabase() });
    return {
        async list(workspaceId) {
            if (!enabled() || !dataDir || !store) {return [];}
            return service().listWorktrees(workspaceId);
        },
        async remove(workspaceId, id) {
            if (!id) {throw badRequest('Missing worktree ID');}
            if (!enabled()) {throw badRequest('Git worktree execution is not enabled');}
            if (!dataDir || !store) {throw badRequest('Git worktree execution is not available on this server');}
            const worktrees = service();
            const record = await worktrees.getWorktree(workspaceId, id);
            if (!record) {throw notFound(`Worktree "${id}"`);}
            if (record.status === 'cleaned') {return { worktree: record, alreadyCleaned: true };}
            if (await isWorktreeRunning(record, store, dataDir)) {
                throw conflict('Cannot clean up a worktree while its linked task or session is still running');
            }
            const workspaces = await store.getWorkspaces().catch(() => []);
            const root = workspaces.find(w => w.id === workspaceId)?.rootPath;
            if (!root) {throw badRequest('Workspace root is not available for worktree cleanup');}
            try {
                const result = await worktrees.removeWorktree(workspaceId, id, root);
                return { worktree: result.metadata, alreadyCleaned: result.alreadyCleaned };
            } catch (err) {
                throw conflict(err instanceof Error ? err.message : String(err));
            }
        },
    };
}

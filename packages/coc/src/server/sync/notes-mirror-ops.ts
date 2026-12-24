/**
 * The notes mirror of a virtual workspace (My Work): its sync state and a
 * sync-now, served by GitService.GetStatus{notes_mirror} / Run{sync_notes_mirror}.
 */

import type { NotesMirrorEngine, SyncStatus } from './sync-engine';
import type { PerRepoPreferences } from '../preferences-handler';

/** Workspace ids that have a notes mirror. */
const SYNC_WORKSPACE_IDS = new Set(['my_work']);

/** Why a notes mirror call failed; `status` mirrors the old REST answer. */
export class NotesMirrorError extends Error {
    constructor(message: string, readonly status: 400 | 404 | 500) { super(message); }
}

export interface NotesMirrorOps {
    getStatus(workspaceId: string): SyncStatus | Promise<SyncStatus>;
    sync(workspaceId: string): Promise<SyncStatus>;
}

const IDLE: SyncStatus = {
    enabled: false,
    inProgress: false,
    lastSyncTime: null,
    lastError: null,
    reconcileInProgress: false,
    reconcileReport: null,
    pushPending: false,
    lastPushError: null,
    lastResolution: null,
};

export function createNotesMirrorOps(
    getSyncEngine: (workspaceId: string) => NotesMirrorEngine | undefined,
    getPreferences: (workspaceId: string) => PerRepoPreferences | undefined,
): NotesMirrorOps {
    const check = (workspaceId: string) => {
        if (!SYNC_WORKSPACE_IDS.has(workspaceId)) {throw new NotesMirrorError('Sync not available for this workspace', 404);}
    };
    return {
        getStatus(workspaceId) {
            check(workspaceId);
            return getSyncEngine(workspaceId)?.getStatus() ?? { ...IDLE };
        },
        async sync(workspaceId) {
            check(workspaceId);
            const engine = getSyncEngine(workspaceId);
            const gitRemote = getPreferences(workspaceId)?.sync?.gitRemote;
            if (!engine || !gitRemote) {throw new NotesMirrorError('Sync is not configured', 400);}
            try {
                return await engine.triggerSync(gitRemote);
            } catch (err) {
                throw new NotesMirrorError(err instanceof Error ? err.message : String(err), 500);
            }
        },
    };
}

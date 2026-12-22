import { getRepoDataPath } from '../paths';

/** Managed storage only; configured and task-derived roots resolve through coc-native's `resolveNotesRoot`. */
export function getNotesRoot(dataDir: string, workspaceId: string): string {
    return getRepoDataPath(dataDir, workspaceId, 'notes');
}

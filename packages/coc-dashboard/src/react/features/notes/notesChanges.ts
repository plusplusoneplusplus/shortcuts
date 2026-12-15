import { subscribeWorkspaceChanges } from '../../repos/workspaceChanges';

/** Call `listener` with the changed note paths (empty = any note) when the workspace's notes change on its server. */
export function subscribeNotesChanged(workspaceId: string, listener: (changedPaths: string[]) => void): () => void {
    return subscribeWorkspaceChanges(workspaceId, 'notes', listener);
}

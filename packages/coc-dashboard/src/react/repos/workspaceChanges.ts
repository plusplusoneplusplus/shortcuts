/**
 * Change signals (EventService `changes` topics) for one workspace, from the
 * server that owns it: the local server or the workspace's remote clone.
 */
import { changeConcerns, subscribeServerChanges, type ChangeTopic } from '../api/serverChanges';
import { getCocClientForWorkspace } from './cloneRegistry';

/** Call `listener` with the changed items (empty = any) when `topic` changes in the workspace. */
export function subscribeWorkspaceChanges(workspaceId: string, topic: ChangeTopic, listener: (ids: string[]) => void): () => void {
    return subscribeServerChanges(getCocClientForWorkspace(workspaceId), topic, (workspaceIds, ids) => {
        if (changeConcerns(workspaceIds, workspaceId)) listener(ids);
    });
}

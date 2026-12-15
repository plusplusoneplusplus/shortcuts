/**
 * Work item live updates: on the server's `work_items` change signal
 * (EventService `changes`, ids = the changed work items), re-read each changed
 * item and apply it to WorkItemContext (a missing one is removed).
 */
import type { Dispatch } from 'react';
import type { CocClient } from '../../api/coc-client';
import type { WorkItemAction } from '../../contexts/WorkItemContext';
import { subscribeServerChanges } from '../../api/serverChanges';
import { workItemsApi } from '../../api/workItems';

/**
 * `scopesOf(workspaceId)` lists the WorkItemContext scopes (the workspace and
 * its work item origin) a change in the workspace touches; `known(scope)` the
 * item ids a scope holds, so an item seen before counts as an update.
 */
export function subscribeWorkItemChanges(
    client: CocClient,
    dispatch: Dispatch<WorkItemAction>,
    scopesOf: (workspaceId: string) => string[],
    known: (scope: string) => readonly string[],
): () => void {
    return subscribeServerChanges(client, 'work_items', (workspaceIds, ids) => {
        for (const workspaceId of workspaceIds) {
            const scopes = scopesOf(workspaceId);
            for (const id of ids) {
                workItemsApi(client).getForOrigin(workspaceId, id).then(item => {
                    for (const repoId of scopes) {
                        const seen = known(repoId).includes(id);
                        dispatch({ type: seen ? 'WORK_ITEM_UPDATED' : 'WORK_ITEM_ADDED', repoId, item: item as never });
                    }
                }).catch((error: { status?: number }) => {
                    if (error?.status !== 404) return;
                    for (const repoId of scopes) dispatch({ type: 'WORK_ITEM_REMOVED', repoId, id });
                });
            }
        }
    });
}

/**
 * Queue live updates: on the server's `queue` change signal (EventService
 * `changes`), re-read each changed repo's queue into QueueContext.
 */
import type { Dispatch } from 'react';
import type { CocClient } from '../api/coc-client';
import type { QueueAction } from '../contexts/QueueContext';
import { subscribeServerChanges } from '../api/serverChanges';
import { readWorkspaceQueue, workspaceReadSource } from '../api/workspaceReads';

/**
 * Keep QueueContext's per-repo queues of `client`'s server fresh. `onChange`
 * runs after every signal (the local server re-reads its all-repos queue there).
 */
export function subscribeQueueChanges(client: CocClient, dispatch: Dispatch<QueueAction>, onChange?: () => void): () => void {
    const source = workspaceReadSource(client);
    return subscribeServerChanges(client, 'queue', workspaceIds => {
        for (const repoId of workspaceIds) {
            readWorkspaceQueue(client, repoId, true)
                .then(queue => dispatch({ type: 'REPO_QUEUE_UPDATED', repoId, queue, source }))
                .catch(error => console.warn('Could not refresh workspace queue', error));
        }
        onChange?.();
    });
}

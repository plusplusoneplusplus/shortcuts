/**
 * Pull request -> chat bindings for PullRequestService: which chat opened (or
 * reviews) each pull request of an origin. Bindings are scoped by canonical
 * origin; rows written under a workspace id before origin scoping migrate on
 * first access.
 */

import { detectRemoteUrl, type ProcessStore, type WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { resolveCanonicalOriginId } from '@plusplusoneplusplus/coc-shared';
import { APIError } from '../errors';
import { PullRequestChatBindingStore } from '../processes/pull-request-chat-binding-store';
import { startFreshLensChat } from '../processes/fresh-lens-chat-binding';
import { PullRequestRouteError } from './pr-routes';

export interface PrChatBindings {
    /** Bindings keyed by pull request id; `chatId` keeps one chat's, `prId` one pull request's. */
    list(originId: string, filter?: { chatId?: string; prId?: string }): Promise<Record<string, { taskId: string; createdAt: string }>>;
    /** Bind `chatId` to the pull request, or unbind it when `chatId` is empty. */
    set(originId: string, prId: string, chatId: string): Promise<void>;
    /** Unbind the pull request's chat and archive it; answers the archived chat id (null when it was gone). */
    startFresh(originId: string, prId: string, workspaceId: string): Promise<string | null>;
}

async function workspaceOriginId(
    workspace: WorkspaceInfo,
    processStore: Pick<ProcessStore, 'updateWorkspace'>,
): Promise<string> {
    let remoteUrl = workspace.remoteUrl;
    if (!remoteUrl && workspace.rootPath) {
        remoteUrl = await detectRemoteUrl(workspace.rootPath);
        if (remoteUrl) {
            await processStore.updateWorkspace(workspace.id, { remoteUrl });
        }
    }
    return resolveCanonicalOriginId({ remoteUrl, workspaceId: workspace.id });
}

/** Workspace ids whose rows predate origin scoping and belong to `originId`. */
async function legacyScopeIds(
    processStore: Pick<ProcessStore, 'getWorkspaces' | 'updateWorkspace'>,
    originId: string,
): Promise<string[]> {
    const ids: string[] = [];
    for (const workspace of await processStore.getWorkspaces()) {
        if (await workspaceOriginId(workspace, processStore) === originId) {
            ids.push(workspace.id);
        }
    }
    return ids;
}

export function createPrChatBindings(store: ProcessStore): PrChatBindings {
    const bindings = new PullRequestChatBindingStore(store.getDatabase());
    return {
        async list(originId, filter = {}) {
            const legacy = await legacyScopeIds(store, originId);
            const all = filter.chatId
                ? bindings.listByTaskId(originId, filter.chatId, legacy)
                : bindings.list(originId, legacy);
            if (!filter.prId) {return all;}
            const one = all[filter.prId];
            return one ? { [filter.prId]: one } : {};
        },
        async set(originId, prId, chatId) {
            const legacy = await legacyScopeIds(store, originId);
            if (chatId) {
                bindings.bind(originId, prId, chatId, legacy);
            } else {
                bindings.unbind(originId, prId, legacy);
            }
        },
        async startFresh(originId, prId, workspaceId) {
            const legacy = await legacyScopeIds(store, originId);
            try {
                return await startFreshLensChat({
                    store,
                    workspaceId,
                    binding: bindings.get(originId, prId, legacy),
                    unbind: () => bindings.unbind(originId, prId, legacy),
                });
            } catch (error) {
                if (error instanceof APIError) {throw new PullRequestRouteError(error.statusCode, error.message);}
                throw error;
            }
        },
    };
}

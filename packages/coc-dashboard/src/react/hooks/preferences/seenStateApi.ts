/**
 * Seen State API — read/unread tracking over ProjectService (api/chatList).
 */

import type { CocClient } from '../../api/coc-client';
import type { SeenStateEntry, SeenStateMap } from '@plusplusoneplusplus/coc-shared/coc';
import { lookupCloneBaseUrl } from '../../repos/cloneRegistry';
import { getCocClientFor } from '../../api/cocClient';
import { chatListApi } from '../../api/chatList';

export const SEEN_STATE_CHANGED_EVENT = 'coc-group-chat-seen';
export interface SeenStateRoute {
    /** Omitted baseUrl explicitly selects the local owner. */
    baseUrl?: string;
}
export type SeenStateChange = SeenStateRoute & { workspaceId: string } & (
    { entries: SeenStateEntry[] } | { processId: string }
);

function resolveRoute(workspaceId: string, route?: SeenStateRoute): SeenStateRoute {
    return route ?? { baseUrl: lookupCloneBaseUrl(workspaceId) };
}

/**
 * Fetch the full seen map (processId → seenAt) for a workspace.
 * Routed to the workspace's clone (AC-07): a remote clone's seen-state lives on
 * its own server; local clones use the default origin.
 */
export async function fetchSeenMap(workspaceId: string, route?: SeenStateRoute): Promise<SeenStateMap> {
    return chatListApi(getCocClientFor(resolveRoute(workspaceId, route).baseUrl)).getMap(workspaceId);
}

/**
 * Batch-update seen entries. Returns the updated full map.
 * `options.client` writes through the caller's exact owner client (the one that
 * read the rows) instead of re-resolving one; `route.baseUrl` stays the
 * reconciliation key published to mounted readers.
 */
export async function patchSeenState(
    workspaceId: string,
    entries: SeenStateEntry[],
    route?: SeenStateRoute,
    options?: { signal?: AbortSignal; client?: CocClient },
): Promise<SeenStateMap> {
    const { baseUrl } = resolveRoute(workspaceId, route);
    const client = options?.client ?? getCocClientFor(baseUrl);
    const map = await chatListApi(client).updateMany(workspaceId, entries, { signal: options?.signal });
    window.dispatchEvent(new CustomEvent<SeenStateChange>(SEEN_STATE_CHANGED_EVENT, {
        detail: { workspaceId, baseUrl, entries },
    }));
    return map;
}

/**
 * Mark a single process as unseen (delete its seen_at).
 */
export async function deleteSeenEntry(workspaceId: string, processId: string, route?: SeenStateRoute): Promise<void> {
    const { baseUrl } = resolveRoute(workspaceId, route);
    await chatListApi(getCocClientFor(baseUrl)).markUnseen(workspaceId, processId);
    window.dispatchEvent(new CustomEvent<SeenStateChange>(SEEN_STATE_CHANGED_EVENT, {
        detail: { workspaceId, baseUrl, processId },
    }));
}

/**
 * Fetch the server-computed unseen count for a workspace.
 */
export async function fetchUnseenCount(workspaceId: string, route?: SeenStateRoute): Promise<number> {
    const res = await chatListApi(getCocClientFor(resolveRoute(workspaceId, route).baseUrl)).getUnseenCount(workspaceId);
    return res.unseenCount;
}

/** How long to gather chat updates before one seen-map reload. */
export const SEEN_RELOAD_DELAY_MS = 400;

/**
 * Call `onChange` (at most once per {@link SEEN_RELOAD_DELAY_MS}) when the
 * server announces an update to a finished chat in `workspaceIds`: read and
 * unread marks made on another device (the iOS app, another tab) arrive as
 * such updates, so a listener reloads its seen map. Running chats are left
 * out: their read state can't change and they update on every streamed step.
 * Returns the unsubscribe function.
 */
export function onFinishedChatUpdates(workspaceIds: ReadonlySet<string>, baseUrl: string | undefined, onChange: () => void): () => void {
    const eventName = baseUrl ? 'coc-remote-ws-message' : 'coc-local-ws-message';
    let timer: ReturnType<typeof setTimeout> | undefined;
    const handle = (event: Event) => {
        const detail = (event as CustomEvent).detail;
        if (baseUrl && detail?.baseUrl !== baseUrl) return;
        const message = baseUrl ? detail?.message : detail;
        if (message?.type !== 'process-updated') return;
        const process = message.process;
        if (!process || !workspaceIds.has(process.workspaceId)) return;
        if (process.status !== 'completed' && process.status !== 'failed') return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => { timer = undefined; onChange(); }, SEEN_RELOAD_DELAY_MS);
    };
    window.addEventListener(eventName, handle);
    return () => {
        window.removeEventListener(eventName, handle);
        if (timer) clearTimeout(timer);
    };
}

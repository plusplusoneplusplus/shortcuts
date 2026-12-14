/**
 * Warm a workspace's chat caches while the pointer rests on its switcher entry
 * (sidebar card, header clone pill or pinned scope),
 * so clicking it paints the chat list and the last open chat at once.
 *
 * Prefetched data only seeds the same caches a visit fills (the per-repo chat
 * list and the conversation cache); every visit still revalidates from the
 * server, so a prefetch can make a switch faster but never staler.
 */
import { useCallback, useEffect, useRef } from 'react';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import { useApp } from '../contexts/AppContext';
import { useQueue } from '../contexts/QueueContext';
import { workspaceReadSource } from '../api/workspaceReads';
import { getConversationTurns } from '../features/chat/conversation/chatConversationUtils';
import { isQueueProcessId } from '../utils/queue-process-id';
import { isVirtualWorkspaceId } from './virtualWorkspaceIds';
import { getCocClientFor, getSpaCocClient } from '../api/cocClient';
import { getRepoSelectionId } from './cloneIdentity';
import { useResolveCloneBaseUrl } from './cloneRouting';
import type { RepoData } from './repoGrouping';
import { chatReads } from '../api/chatReads';
import { repoChatList } from '../api/repoChatList';

/** How long the pointer must rest before prefetching (skips pass-by hovers). */
export const HOVER_PREFETCH_DELAY_MS = 150;
/** A workspace prefetched this recently is not prefetched again. */
export const HOVER_PREFETCH_FRESH_MS = 30_000;
/** Same page size as the conversation's latest page in ChatDetail. */
const LATEST_PAGE_TURNS = 30;

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled']);

const lastPrefetchAt = new Map<string, number>();

/** Test hook: forget earlier prefetches. */
export function resetHoverPrefetchForTests(): void {
    lastPrefetchAt.clear();
}

/** `/chats/<id>` or `/activity/<id>` (the remembered repo route) → `<id>`. */
export function chatIdFromRouteSuffix(suffix: string | undefined): string | null {
    const match = suffix?.split('?')[0].match(/^\/(?:chats|activity)\/([^/]+)$/);
    if (!match) return null;
    try { return decodeURIComponent(match[1]); } catch { return null; }
}

export interface HoverPrefetchTarget {
    /** Wire workspace id on its owning server. */
    workspaceId: string;
    /** Dashboard selection id (differs from `workspaceId` for remote clones). */
    selectionId: string;
    /** The owning server's client. */
    client: CocClient;
    /** Skip prefetching (the selected or an offline workspace). */
    disabled?: boolean;
}

export interface HoverPrefetchHandlers {
    onMouseEnter: () => void;
    onMouseLeave: () => void;
    onFocus: () => void;
    onBlur: () => void;
}

/**
 * Returns `handlersFor(target)`, which builds the hover/focus handlers for one
 * workspace entry. One hook serves a whole list of entries (the clone pills,
 * the pinned scopes), since only one entry can be under the pointer at a time.
 */
export function useHoverPrefetch(): (target: HoverPrefetchTarget) => HoverPrefetchHandlers {
    const app = useApp();
    const queue = useQueue();
    const appDispatch = app.dispatch;
    const queueDispatch = queue.dispatch;
    // Read the latest selection when the dwell timer fires, not when rendering.
    const latest = useRef({ app, queue });
    latest.current = { app, queue };
    const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

    const prefetch = useCallback(({ workspaceId, selectionId, client }: HoverPrefetchTarget) => {
        const source = workspaceReadSource(client);
        const key = `${source}|${selectionId}`;
        const now = Date.now();
        if ((lastPrefetchAt.get(key) ?? 0) > now - HOVER_PREFETCH_FRESH_MS) return;
        lastPrefetchAt.set(key, now);

        void repoChatList(client).history(workspaceId, { limit: 100, offset: 0 }, { priority: 'low' })
            .then(data => queueDispatch({
                type: 'REPO_HISTORY_UPDATED', repoId: workspaceId, source,
                items: data.history ?? [], hasMore: data.hasMore ?? false,
            }))
            .catch(() => { lastPrefetchAt.delete(key); });

        // The chat a click will open: this page's selection, else the remembered route.
        const { app: appNow, queue: queueNow } = latest.current;
        const chatId = queueNow.state.selectedTaskIdByRepo?.[selectionId]
            ?? chatIdFromRouteSuffix(appNow.state.repoRouteState?.[selectionId]);
        // The last open chat is cached under its bare id only for a local,
        // non-virtual workspace (owner-scoped keys need the owner's paging probe).
        const local = !client.options?.baseUrl && selectionId === workspaceId && !isVirtualWorkspaceId(workspaceId);
        if (!local || !chatId || !isQueueProcessId(chatId)) return;
        void chatReads(client).get(chatId, { workspace: workspaceId, turnsLimit: LATEST_PAGE_TURNS }, { priority: 'low' })
            .then(data => {
                const process = data?.process;
                // A running chat is still changing; only settled chats are cached.
                if (!process || !TERMINAL_STATUSES.has(String(process.status))) return;
                const turns = getConversationTurns(data);
                if (!turns.length || turns.some(turn => turn.streaming)) return;
                appDispatch({ type: 'CACHE_CONVERSATION', processId: chatId, turns, paged: true });
            })
            .catch(() => { /* best effort: the visit loads it */ });
    }, [queueDispatch, appDispatch]);

    const cancel = useCallback(() => {
        if (timer.current) clearTimeout(timer.current);
        timer.current = null;
    }, []);

    useEffect(() => cancel, [cancel]);

    return useCallback((target: HoverPrefetchTarget) => {
        const schedule = () => {
            cancel();
            if (target.disabled) return;
            timer.current = setTimeout(() => { timer.current = null; prefetch(target); }, HOVER_PREFETCH_DELAY_MS);
        };
        return { onMouseEnter: schedule, onMouseLeave: cancel, onFocus: schedule, onBlur: cancel };
    }, [cancel, prefetch]);
}

const NO_HANDLERS: HoverPrefetchHandlers = { onMouseEnter() {}, onMouseLeave() {}, onFocus() {}, onBlur() {} };

/**
 * `useHoverPrefetch` for repo entries that carry their `RepoData` (the header's
 * clone pills and pinned scopes): routes each prefetch to the clone's own
 * server. Pass no repo (a group pin) or `disabled` to get no-op handlers.
 */
export function useRepoHoverPrefetch(): (repo: RepoData | undefined, disabled?: boolean) => HoverPrefetchHandlers {
    const handlersFor = useHoverPrefetch();
    const resolveBaseUrl = useResolveCloneBaseUrl();
    return useCallback((repo, disabled) => {
        if (!repo || disabled) return NO_HANDLERS;
        return handlersFor({
            workspaceId: repo.workspace.id,
            selectionId: getRepoSelectionId(repo),
            // Resolved when a prefetch fires, not on every render of the list.
            get client() {
                const baseUrl = resolveBaseUrl(repo.workspace);
                return baseUrl ? getCocClientFor(baseUrl) : getSpaCocClient();
            },
        });
    }, [handlersFor, resolveBaseUrl]);
}

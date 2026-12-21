/**
 * useProjectChats — a project's chats and their threads, from the owning
 * server's chat summaries page (ChatService). It re-reads when the server
 * signals a chat change (`serverChanges`), with a slow safety refresh; on a
 * server without change signals it polls on a short interval instead.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { chatReads } from '../../api/chatReads';
import { getCocClientForWorkspace } from '../../repos/cloneRegistry';
import { buildChats, type ProcessSummaryLike, type ShellChat } from './projectsModel';
import { changeConcerns } from '../../api/serverChanges';
import { startLiveRead } from '../../api/liveRead';

export const PROJECT_CHATS_LIMIT = 200;
export const PROJECT_CHATS_REFRESH_MS = 5000;
/** Safety re-read while the server signals chat changes. */
export const PROJECT_CHATS_SIGNALLED_REFRESH_MS = 60_000;
/** Least time between two signalled re-reads; a signal sooner waits for it (a streaming chat signals every second). */
export const PROJECT_CHATS_SIGNAL_GAP_MS = 2_000;
const NO_CHATS: ShellChat[] = [];

export interface ProjectChatsState {
    chats: ShellChat[];
    /** The project has more chats than the newest {@link PROJECT_CHATS_LIMIT} loaded. */
    truncated: boolean;
    /** A read for this project has come back, so an empty `chats` really means none. */
    loaded: boolean;
    loading: boolean;
    error: string | null;
    refresh: () => void;
}

/**
 * Pass the project's selection id (routes remote projects to their server)
 * and its raw workspace id (the server-side filter). Null skips fetching.
 * `limit` caps the newest chats read (the sidebar's repo rows read a few).
 * A project lists only its own chats: the server moves member repos' chats
 * into the project that owns the repo (`project-chat-ownership.ts`).
 */
export function useProjectChats(selectionId: string | null, workspaceId: string | null, limit: number = PROJECT_CHATS_LIMIT): ProjectChatsState {
    // The list and the error carry the project they belong to, so the first
    // render after a switch shows neither the old project's list nor its error.
    const [data, setData] = useState<{ key: string; chats: ShellChat[]; truncated: boolean } | null>(null);
    const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
    const [loading, setLoading] = useState(false);
    const reload = useRef<() => void>(() => {});

    useEffect(() => {
        if (!selectionId || !workspaceId) {
            reload.current = () => {};
            return;
        }
        const controller = new AbortController();
        const client = getCocClientForWorkspace(selectionId);
        const processes = chatReads(client);
        const live = startLiveRead({
            everyMs: PROJECT_CHATS_REFRESH_MS,
            signals: {
                client, topics: ['chats'], gapMs: PROJECT_CHATS_SIGNAL_GAP_MS, everyMs: PROJECT_CHATS_SIGNALLED_REFRESH_MS,
                concerns: workspaceIds => changeConcerns(workspaceIds, workspaceId),
            },
            read: async () => {
                setLoading(true);
                try {
                    const page = await processes.summaries({ workspace: workspaceId, limit }, { signal: controller.signal });
                    if (controller.signal.aborted) return;
                    setData({
                        key: selectionId,
                        chats: buildChats(page.summaries as unknown as ProcessSummaryLike[]),
                        truncated: typeof page.total === 'number' && page.total > page.summaries.length,
                    });
                    setFailure(null);
                } catch (err) {
                    if (!controller.signal.aborted) setFailure({ key: selectionId, message: err instanceof Error ? err.message : String(err) });
                }
                if (!controller.signal.aborted) setLoading(false);
            },
        });
        reload.current = live.refresh;
        return () => {
            controller.abort();
            live.stop();
        };
    }, [selectionId, workspaceId, limit]);

    const refresh = useCallback(() => reload.current(), []);
    const own = data && data.key === selectionId ? data : null;
    return {
        chats: own?.chats ?? NO_CHATS,
        truncated: own?.truncated ?? false,
        loaded: own !== null,
        loading,
        error: failure && failure.key === selectionId ? failure.message : null,
        refresh,
    };
}

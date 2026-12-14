/**
 * useProjectChats — a project's chats and their threads, from the owning
 * server's `processes.summaries` page, refreshed on a short interval so new
 * threads and state changes show up while the shell is open.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { getCocClientForWorkspace } from '../../repos/cloneRegistry';
import { buildChats, type ProcessSummaryLike, type ShellChat } from './projectsModel';

export const PROJECT_CHATS_LIMIT = 200;
export const PROJECT_CHATS_REFRESH_MS = 5000;

export interface ProjectChatsState {
    chats: ShellChat[];
    /** The project has more chats than the newest {@link PROJECT_CHATS_LIMIT} loaded. */
    truncated: boolean;
    loading: boolean;
    error: string | null;
    refresh: () => void;
}

/**
 * Pass the project's selection id (routes remote projects to their server)
 * and its raw workspace id (the server-side filter). Null skips fetching.
 * A project lists only its own chats: the server moves member repos' chats
 * into the project that owns the repo (`project-chat-ownership.ts`).
 */
export function useProjectChats(selectionId: string | null, workspaceId: string | null): ProjectChatsState {
    const [chats, setChats] = useState<ShellChat[]>([]);
    const [truncated, setTruncated] = useState(false);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const current = useRef<string | null>(null);
    const reload = useRef<() => void>(() => {});

    useEffect(() => {
        current.current = selectionId;
        setChats([]);
        setTruncated(false);
        setError(null);
    }, [selectionId]);

    useEffect(() => {
        if (!selectionId || !workspaceId) {
            reload.current = () => {};
            return;
        }
        // One request at a time per project. A refresh tick that lands while a
        // read is still out is skipped rather than aborting it: aborting made
        // any server slower than the refresh interval never show a list.
        const controller = new AbortController();
        let pending = false;
        let again = false;
        const processes = getCocClientForWorkspace(selectionId).processes;
        const load = () => {
            if (controller.signal.aborted) return;
            pending = true;
            setLoading(true);
            processes
                .summaries({ workspace: workspaceId, archived: false, limit: PROJECT_CHATS_LIMIT }, { signal: controller.signal })
                .then(page => {
                    if (controller.signal.aborted || current.current !== selectionId) return;
                    setChats(buildChats(page.summaries as unknown as ProcessSummaryLike[]));
                    setTruncated(typeof page.total === 'number' && page.total > page.summaries.length);
                    setError(null);
                })
                .catch(err => {
                    if (controller.signal.aborted || current.current !== selectionId) return;
                    setError(err instanceof Error ? err.message : String(err));
                })
                .finally(() => {
                    pending = false;
                    if (controller.signal.aborted) return;
                    setLoading(false);
                    // A manual refresh asked for during the read gets one fresh read.
                    if (again) {
                        again = false;
                        load();
                    }
                });
        };
        reload.current = () => {
            if (pending) again = true;
            else load();
        };
        load();
        const timer = window.setInterval(() => {
            if (!pending && document.visibilityState !== 'hidden') load();
        }, PROJECT_CHATS_REFRESH_MS);
        return () => {
            controller.abort();
            window.clearInterval(timer);
        };
    }, [selectionId, workspaceId]);

    const refresh = useCallback(() => reload.current(), []);
    return { chats, truncated, loading, error, refresh };
}

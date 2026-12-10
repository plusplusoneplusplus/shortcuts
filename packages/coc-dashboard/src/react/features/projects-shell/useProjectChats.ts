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
    loading: boolean;
    error: string | null;
    refresh: () => void;
}

/**
 * Pass the project's selection id (routes remote projects to their server)
 * and its raw workspace id (the server-side filter). Null skips fetching.
 */
export function useProjectChats(selectionId: string | null, workspaceId: string | null): ProjectChatsState {
    const [chats, setChats] = useState<ShellChat[]>([]);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [tick, setTick] = useState(0);
    const current = useRef<string | null>(null);

    useEffect(() => {
        current.current = selectionId;
        setChats([]);
        setError(null);
    }, [selectionId]);

    useEffect(() => {
        if (!selectionId || !workspaceId) return;
        const controller = new AbortController();
        setLoading(true);
        getCocClientForWorkspace(selectionId).processes
            .summaries({ workspace: workspaceId, limit: PROJECT_CHATS_LIMIT }, { signal: controller.signal })
            .then(page => {
                if (current.current !== selectionId) return;
                setChats(buildChats(page.summaries as unknown as ProcessSummaryLike[]));
                setError(null);
            })
            .catch(err => {
                if (controller.signal.aborted || current.current !== selectionId) return;
                setError(err instanceof Error ? err.message : String(err));
            })
            .finally(() => {
                if (!controller.signal.aborted) setLoading(false);
            });
        return () => controller.abort();
    }, [selectionId, workspaceId, tick]);

    useEffect(() => {
        if (!selectionId) return;
        const timer = window.setInterval(() => {
            if (document.visibilityState !== 'hidden') setTick(t => t + 1);
        }, PROJECT_CHATS_REFRESH_MS);
        return () => window.clearInterval(timer);
    }, [selectionId]);

    const refresh = useCallback(() => setTick(t => t + 1), []);
    return { chats, loading, error, refresh };
}

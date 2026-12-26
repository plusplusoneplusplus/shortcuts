/**
 * useProjectChats — a project's chats and their threads, from the owning server's chat summaries page (ChatService).
 * It re-reads when the server signals a chat change (`serverChanges`), with a slow safety refresh; on a server
 * without change signals it polls on a short interval instead.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
    /** The project has more chats than the ones loaded. */
    truncated: boolean;
    /** The server's count of the project's listed rows (chats and their threads); null until a read has said. */
    total: number | null;
    /** Reads the next page of older chats; a no-op while one is loading or nothing older is left. */
    loadOlder: () => void;
    loadingOlder: boolean;
    olderError: string | null;
    /** A read for this project has come back, so an empty `chats` really means none. */
    loaded: boolean;
    loading: boolean;
    error: string | null;
    refresh: () => void;
}

/**
 * Pass the project's selection id (routes remote projects to their server) and its raw workspace id (the server-side
 * filter). Null skips fetching. A project lists only its own chats: the server moves member repos' chats into the
 * project that owns the repo (`project-chat-ownership.ts`).
 */
export function useProjectChats(selectionId: string | null, workspaceId: string | null, limit: number = PROJECT_CHATS_LIMIT): ProjectChatsState {
    // The list and the error carry the project they belong to, so the first
    // render after a switch shows neither the old project's list nor its error.
    const [data, setData] = useState<{ key: string; rows: ProcessSummaryLike[]; total: number | null } | null>(null);
    const [older, setOlder] = useState<{ key: string; loading: boolean; error: string | null } | null>(null);
    const held = useRef<{ key: string; rows: ProcessSummaryLike[]; total: number | null } | null>(null);
    const loadMore = useRef<() => void>(() => {});
    const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
    const [loading, setLoading] = useState(false);
    const reload = useRef<() => void>(() => {});

    useEffect(() => {
        if (!selectionId || !workspaceId) {
            reload.current = () => {};
            loadMore.current = () => {};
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
                    const first = page.summaries as unknown as ProcessSummaryLike[];
                    // The newest page replaces its rows; older pages already loaded stay.
                    const firstIds = new Set(first.map(row => row.id));
                    const total = typeof page.total === 'number' ? page.total : null;
                    const before = held.current?.key === selectionId ? held.current : null;
                    let previous = before && total !== null && total > first.length ? before.rows.filter(row => !firstIds.has(row.id)) : [];
                    // A chat gone from the older pages shifts the offsets, so read them again, a page at a time, rather than skip a chat.
                    if (previous.length > 0 && before!.total !== null && total! < before!.total) {
                        const wanted = before!.rows.length - first.length - (before!.total! - total!);
                        const again: ProcessSummaryLike[] = [];
                        const seen = new Set(firstIds);
                        for (let offset = first.length; again.length < wanted && offset < total!;) {
                            const more = await processes.summaries({ workspace: workspaceId, limit, offset }, { signal: controller.signal });
                            if (controller.signal.aborted) return;
                            const rows = more.summaries as unknown as ProcessSummaryLike[];
                            if (rows.length === 0) break;
                            offset += rows.length;
                            for (const row of rows) if (!seen.has(row.id)) { seen.add(row.id); again.push(row); }
                        }
                        previous = again;
                    }
                    const next = { key: selectionId, rows: [...first, ...previous], total };
                    held.current = next;
                    setData(next);
                    setFailure(null);
                } catch (err) {
                    if (!controller.signal.aborted) setFailure({ key: selectionId, message: err instanceof Error ? err.message : String(err) });
                }
                if (!controller.signal.aborted) setLoading(false);
            },
        });
        reload.current = live.refresh;
        let reading = false;
        loadMore.current = () => {
            const have = held.current?.key === selectionId ? held.current : null;
            if (reading || !have || have.total === null || have.rows.length >= have.total) return;
            reading = true;
            setOlder({ key: selectionId, loading: true, error: null });
            processes.summaries({ workspace: workspaceId, limit, offset: have.rows.length }, { signal: controller.signal })
                .then(page => {
                    if (controller.signal.aborted) return;
                    const current = held.current?.key === selectionId ? held.current : have;
                    const known = new Set(current.rows.map(row => row.id));
                    const more = (page.summaries as unknown as ProcessSummaryLike[]).filter(row => !known.has(row.id));
                    const next = { key: selectionId, rows: [...current.rows, ...more], total: typeof page.total === 'number' ? page.total : current.total };
                    held.current = next;
                    setData(next);
                    setOlder({ key: selectionId, loading: false, error: null });
                })
                .catch(err => {
                    if (!controller.signal.aborted) setOlder({ key: selectionId, loading: false, error: err instanceof Error ? err.message : String(err) });
                })
                .finally(() => { reading = false; });
        };
        return () => {
            held.current = null;
            setOlder(null);
            controller.abort();
            live.stop();
        };
    }, [selectionId, workspaceId, limit]);

    const refresh = useCallback(() => reload.current(), []);
    const loadOlder = useCallback(() => loadMore.current(), []);
    const own = data && data.key === selectionId ? data : null;
    const chats = useMemo(() => (own ? buildChats(own.rows) : NO_CHATS), [own]);
    const olderOwn = older && older.key === selectionId ? older : null;
    return {
        chats,
        truncated: own !== null && own.total !== null && own.total > own.rows.length,
        total: own?.total ?? null,
        loadOlder,
        loadingOlder: olderOwn?.loading ?? false,
        olderError: olderOwn?.error ?? null,
        loaded: own !== null,
        loading,
        error: failure && failure.key === selectionId ? failure.message : null,
        refresh,
    };
}

/**
 * useRepoChatSearch — the chats of one repo that match the search box on its page, asked of the owning server (the same
 * full-text search the global search uses), so chats that are not loaded on the page can be found too.
 * It waits a moment after typing and ignores an answer for text that is no longer in the box.
 */

import { useEffect, useMemo, useState } from 'react';
import { chatReads } from '../../api/chatReads';
import { getCocClientForWorkspace } from '../../repos/cloneRegistry';
import { buildChats, type ProcessSummaryLike, type ShellChat } from './projectsModel';

export const REPO_CHAT_SEARCH_DEBOUNCE_MS = 300;
export const REPO_CHAT_SEARCH_MIN_LENGTH = 2;
export const REPO_CHAT_SEARCH_LIMIT = 50;
const NO_CHATS: ShellChat[] = [];

export interface RepoChatSearchState {
    /** Matches the server found, one per chat. */
    chats: ShellChat[];
    /** The text is long enough to ask and no answer for it has come back yet. */
    searching: boolean;
    error: string | null;
}

export function useRepoChatSearch(selectionId: string | null, workspaceId: string | null, query: string): RepoChatSearchState {
    const text = query.trim();
    const key = `${selectionId}\n${workspaceId}\n${text}`;
    const active = !!selectionId && !!workspaceId && text.length >= REPO_CHAT_SEARCH_MIN_LENGTH;
    const [answer, setAnswer] = useState<{ key: string; chats: ShellChat[]; error: string | null } | null>(null);

    useEffect(() => {
        if (!active) return;
        const controller = new AbortController();
        const timer = setTimeout(() => {
            chatReads(getCocClientForWorkspace(selectionId!))
                .search({ q: text, workspace: workspaceId!, limit: REPO_CHAT_SEARCH_LIMIT }, { signal: controller.signal })
                .then(page => {
                    if (controller.signal.aborted) return;
                    const seen = new Set<string>();
                    const rows: ProcessSummaryLike[] = [];
                    for (const hit of page.results) {
                        if (!hit.processId || seen.has(hit.processId)) continue;
                        seen.add(hit.processId);
                        rows.push({
                            id: hit.processId, workspaceId: hit.workspaceId, status: hit.processStatus, title: hit.processTitle,
                            promptPreview: hit.promptPreview, startTime: hit.startTime,
                        });
                    }
                    setAnswer({ key, chats: buildChats(rows), error: null });
                })
                .catch(err => {
                    if (!controller.signal.aborted) setAnswer({ key, chats: NO_CHATS, error: err instanceof Error ? err.message : String(err) });
                });
        }, REPO_CHAT_SEARCH_DEBOUNCE_MS);
        return () => {
            clearTimeout(timer);
            controller.abort();
        };
    }, [active, key, selectionId, workspaceId, text]);

    const current = active && answer?.key === key ? answer : null;
    return useMemo(() => ({
        chats: current?.chats ?? NO_CHATS,
        searching: active && current === null,
        error: current?.error ?? null,
    }), [current, active]);
}

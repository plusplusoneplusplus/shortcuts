/**
 * useProcessSearch — server-side FTS5 search with debouncing and AbortController.
 * Only triggers when query >= 2 characters; cancels in-flight requests on query change.
 * The full-text search finds only messages, so the first page also asks for the chats whose title has the query
 * and puts them first.
 */

import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { CocNetworkError } from '../../api/coc-client';
import { useCocClient } from '../../repos/cloneRouting';
import { chatReads } from '../../api/chatReads';
import { tr } from '../../../i18n';

export interface ProcessSearchResult {
    processId: string;
    /** The matching message's turn; none when only the title matched. */
    turnIndex?: number;
    role: string;
    snippet: string;
    rank: number;
    processTitle?: string;
    promptPreview: string;
    processStatus: string;
    processType: string;
    workspaceId: string;
    startTime: string;
}

export interface ProcessSearchResponse {
    results: ProcessSearchResult[];
    total: number;
    query: string;
    limit: number;
    offset: number;
}

export interface UseProcessSearchOptions {
    workspace?: string;
    statusFilter?: string;
    typeFilter?: string;
    debounceMs?: number;
    minQueryLength?: number;
    limit?: number;
}

export interface UseProcessSearchReturn {
    results: ProcessSearchResult[];
    total: number;
    loading: boolean;
    error: string | null;
    hasMore: boolean;
    loadMore: () => void;
    loadingMore: boolean;
}

function getSearchErrorMessage(error: unknown): string {
    if (error instanceof CocNetworkError && error.cause instanceof Error) {
        return error.cause.message;
    }
    if (error instanceof Error) {
        return error.message;
    }
    return tr('tasks.searchFailed');
}

/** The chats whose title matched, then the message matches of the other chats: a chat shows once. */
export function mergeTitleMatches(titles: ProcessSearchResult[], messages: ProcessSearchResult[]): ProcessSearchResult[] {
    if (titles.length === 0) return messages;
    const ids = new Set(titles.map(t => t.processId));
    return [...titles, ...messages.filter(m => !ids.has(m.processId))];
}

/** Title matches the messages' count leaves out: those of chats with no message on the first page. */
export function extraTitleMatches(titles: ProcessSearchResult[], firstPage: ProcessSearchResult[]): number {
    const ids = new Set(firstPage.map(m => m.processId));
    return titles.filter(t => !ids.has(t.processId)).length;
}

export function useProcessSearch(
    query: string,
    options: UseProcessSearchOptions = {},
): UseProcessSearchReturn {
    const {
        workspace,
        statusFilter,
        typeFilter,
        debounceMs = 300,
        minQueryLength = 2,
        limit = 50,
    } = options;

    const [titles, setTitles] = useState<ProcessSearchResult[]>([]);
    const [messages, setMessages] = useState<ProcessSearchResult[]>([]);
    const [messagesTotal, setMessagesTotal] = useState(0);
    const [titlesExtra, setTitlesExtra] = useState(0);
    const [loading, setLoading] = useState(false);
    const [loadingMore, setLoadingMore] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const abortRef = useRef<AbortController | null>(null);
    const debounceRef = useRef<ReturnType<typeof setTimeout>>();
    // Track current query for loadMore to reference
    const queryRef = useRef(query);
    queryRef.current = query;

    // Route a single-workspace search to that clone's server; an all-workspace search ('__all'/undefined) resolves to
    // the default client.
    const client = useCocClient(workspace);

    const executeSearch = useCallback(async (q: string, signal: AbortSignal, offset = 0) => {
        return chatReads(client).search({
            q,
            ...(workspace && workspace !== '__all' ? { workspace } : {}),
            ...(statusFilter && statusFilter !== '__all' ? { status: statusFilter } : {}),
            ...(typeFilter ? { type: typeFilter } : {}),
            limit,
            ...(offset > 0 ? { offset } : {}),
        }, { signal });
    }, [client, workspace, statusFilter, typeFilter, limit]);

    // A title search has no status or type filter, so a filtered search finds messages only. A failed title search
    // leaves the message matches.
    const findTitles = useCallback(async (q: string, signal: AbortSignal): Promise<ProcessSearchResult[]> => {
        if ((statusFilter && statusFilter !== '__all') || typeFilter) return [];
        return chatReads(client).searchTitles({
            q, ...(workspace && workspace !== '__all' ? { workspace } : {}), limit,
        }, { signal }).catch(() => []);
    }, [client, workspace, statusFilter, typeFilter, limit]);

    useEffect(() => {
        // Clear debounce on every query/filter change
        if (debounceRef.current) clearTimeout(debounceRef.current);

        // Below minimum length — reset to empty
        if (query.length < minQueryLength) {
            // Abort any in-flight request
            if (abortRef.current) {
                abortRef.current.abort();
                abortRef.current = null;
            }
            setTitles([]);
            setMessages([]);
            setMessagesTotal(0);
            setTitlesExtra(0);
            setLoading(false);
            setError(null);
            return;
        }

        setLoading(true);

        debounceRef.current = setTimeout(() => {
            // Abort previous request
            if (abortRef.current) abortRef.current.abort();
            const controller = new AbortController();
            abortRef.current = controller;

            Promise.all([executeSearch(query, controller.signal), findTitles(query, controller.signal)])
                .then(([data, found]) => {
                    if (!controller.signal.aborted) {
                        setTitles(found);
                        setMessages(data.results);
                        setMessagesTotal(data.total);
                        setTitlesExtra(extraTitleMatches(found, data.results));
                        setError(null);
                        setLoading(false);
                    }
                })
                .catch((err) => {
                    if (!controller.signal.aborted) {
                        setTitles([]);
                        setMessages([]);
                        setMessagesTotal(0);
                        setTitlesExtra(0);
                        setError(getSearchErrorMessage(err));
                        setLoading(false);
                    }
                });
        }, debounceMs);

        return () => {
            if (debounceRef.current) clearTimeout(debounceRef.current);
        };
    }, [query, executeSearch, findTitles, debounceMs, minQueryLength]);

    const loadMore = useCallback(() => {
        const q = queryRef.current;
        if (q.length < minQueryLength || loadingMore || loading) return;
        setLoadingMore(true);
        const controller = new AbortController();
        executeSearch(q, controller.signal, messages.length)
            .then((data) => {
                if (!controller.signal.aborted) {
                    setMessages(prev => [...prev, ...data.results]);
                    setMessagesTotal(data.total);
                    setLoadingMore(false);
                }
            })
            .catch((err) => {
                if (!controller.signal.aborted) {
                    setError(getSearchErrorMessage(err));
                    setLoadingMore(false);
                }
            });
    }, [executeSearch, messages.length, minQueryLength, loadingMore, loading]);

    // Cleanup abort controller on unmount
    useEffect(() => {
        return () => {
            if (abortRef.current) abortRef.current.abort();
        };
    }, []);

    const results = useMemo(() => mergeTitleMatches(titles, messages), [titles, messages]);
    const total = messagesTotal + titlesExtra;
    const hasMore = messages.length < messagesTotal;

    return { results, total, loading, error, hasMore, loadMore, loadingMore };
}

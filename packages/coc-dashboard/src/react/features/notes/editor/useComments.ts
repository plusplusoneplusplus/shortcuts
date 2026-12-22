import { useState, useCallback, useEffect, useRef } from 'react';
import { noteCommentsApi, type CommentThread, type Comment } from '../noteCommentsApi';
import type { TextAnchor } from '@plusplusoneplusplus/tiptap-kit/text-anchor';
import { tr } from '../../../../i18n';

export type CommentFilter = 'all' | 'open' | 'resolved';

export interface UseCommentsOptions {
    workspaceId: string;
    notePath: string | null;
    /** Root identifier for multi-root notes. Scopes comment API calls. */
    root?: string;
    onThreadSelect?: (threadId: string | null) => void;
}

export interface UseCommentsReturn {
    threads: CommentThread[];
    allThreads: CommentThread[];
    selectedThreadId: string | null;
    filter: CommentFilter;
    loading: boolean;
    error: string | null;

    totalCount: number;
    openCount: number;
    resolvedCount: number;

    setFilter: (filter: CommentFilter) => void;
    selectThread: (threadId: string | null) => void;
    createThread: (anchor: TextAnchor, initialComment: string) => Promise<CommentThread>;
    resolveThread: (threadId: string) => Promise<void>;
    reopenThread: (threadId: string) => Promise<void>;
    deleteThread: (threadId: string) => Promise<void>;
    addComment: (threadId: string, content: string) => Promise<void>;
    editComment: (threadId: string, commentId: string, content: string) => Promise<void>;
    deleteComment: (threadId: string, commentId: string) => Promise<void>;
    reload: () => Promise<void>;

    /** Enqueue an AI batch-resolve task for all open comment threads. */
    resolveWithAI: (documentContent: string, userContext?: string) => Promise<{ taskId?: string } | void>;
    /** True while the resolveWithAI request is in flight. */
    resolveWithAILoading: boolean;
}

function sortThreads(threads: CommentThread[]): CommentThread[] {
    return [...threads].sort((a, b) => {
        // Open threads first
        if (a.status !== b.status) {
            return a.status === 'open' ? -1 : 1;
        }
        // Newest first within each group
        return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    });
}

function filterThreads(threads: CommentThread[], filter: CommentFilter): CommentThread[] {
    if (filter === 'all') return threads;
    return threads.filter(t => t.status === filter);
}

export function useComments(options: UseCommentsOptions): UseCommentsReturn {
    const { workspaceId, notePath, root, onThreadSelect } = options;

    const [allThreads, setAllThreads] = useState<CommentThread[]>([]);
    const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
    const [filter, setFilter] = useState<CommentFilter>('all');
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [resolveWithAILoading, setResolveWithAILoading] = useState(false);

    // Refs for stale-closure prevention
    const workspaceIdRef = useRef(workspaceId);
    const notePathRef = useRef(notePath);
    const rootRef = useRef(root);
    const onThreadSelectRef = useRef(onThreadSelect);
    const threadsRef = useRef(allThreads);
    const lastFetchedPathRef = useRef<string | null>(null);

    workspaceIdRef.current = workspaceId;
    notePathRef.current = notePath;
    rootRef.current = root;
    onThreadSelectRef.current = onThreadSelect;
    threadsRef.current = allThreads;

    const fetchThreads = useCallback(async (targetPath: string) => {
        setLoading(true);
        setError(null);
        try {
            const threads = await noteCommentsApi.list(workspaceIdRef.current, targetPath, rootRef.current);
            setAllThreads(sortThreads(threads));
        } catch (err: any) {
            setError(err.message ?? tr('notes.failedToLoadComments'));
        } finally {
            setLoading(false);
        }
    }, []);

    // Load on mount / notePath change
    useEffect(() => {
        if (!notePath) {
            setAllThreads([]);
            setSelectedThreadId(null);
            setError(null);
            setLoading(false);
            lastFetchedPathRef.current = null;
            return;
        }
        if (lastFetchedPathRef.current === notePath) return;
        lastFetchedPathRef.current = notePath;
        fetchThreads(notePath);
    }, [notePath, fetchThreads]);

    // Derived counts (always from unfiltered list)
    const totalCount = allThreads.length;
    const openCount = allThreads.filter(t => t.status === 'open').length;
    const resolvedCount = allThreads.filter(t => t.status === 'resolved').length;

    const filteredAndSorted = filterThreads(allThreads, filter);

    const selectThread = useCallback((threadId: string | null) => {
        setSelectedThreadId(threadId);
        onThreadSelectRef.current?.(threadId);
    }, []);

    const createThread = useCallback(async (anchor: TextAnchor, initialComment: string): Promise<CommentThread> => {
        const wsId = workspaceIdRef.current;
        const path = notePathRef.current;
        if (!path) throw new Error(tr('notes.noNotePath'));

        try {
            const created = await noteCommentsApi.create(wsId, path, anchor, initialComment, rootRef.current);
            setAllThreads(prev => sortThreads([...prev, created]));
            setSelectedThreadId(created.id);
            onThreadSelectRef.current?.(created.id);
            return created;
        } catch (e: any) {
            setError(e?.message ?? tr('notes.failedToCreateComment'));
            throw e;
        }
    }, []);

    const resolveThread = useCallback(async (threadId: string) => {
        const prev = threadsRef.current;
        setAllThreads(sortThreads(prev.map(t => t.id === threadId ? { ...t, status: 'resolved' as const } : t)));
        try {
            await noteCommentsApi.setStatus(workspaceIdRef.current, notePathRef.current!, threadId, 'resolved', rootRef.current);
        } catch (e: any) {
            setAllThreads(prev);
            setError(e.message ?? tr('notes.failedToResolveThread'));
        }
    }, []);

    const reopenThread = useCallback(async (threadId: string) => {
        const prev = threadsRef.current;
        setAllThreads(sortThreads(prev.map(t => t.id === threadId ? { ...t, status: 'open' as const } : t)));
        try {
            await noteCommentsApi.setStatus(workspaceIdRef.current, notePathRef.current!, threadId, 'open', rootRef.current);
        } catch (e: any) {
            setAllThreads(prev);
            setError(e.message ?? tr('notes.failedToReopenThread'));
        }
    }, []);

    const deleteThread = useCallback(async (threadId: string) => {
        const prev = threadsRef.current;
        setAllThreads(prev.filter(t => t.id !== threadId));
        setSelectedThreadId(current => current === threadId ? null : current);
        try {
            await noteCommentsApi.delete(workspaceIdRef.current, notePathRef.current!, threadId, rootRef.current);
        } catch (e: any) {
            setAllThreads(prev);
            setError(e.message ?? tr('notes.failedToDeleteThread'));
        }
    }, []);

    const addComment = useCallback(async (threadId: string, content: string) => {
        const prev = threadsRef.current;
        const tempComment: Comment = {
            id: `temp-c-${Date.now()}`,
            content,
            createdAt: new Date().toISOString(),
        };
        setAllThreads(prev.map(t =>
            t.id === threadId ? { ...t, comments: [...t.comments, tempComment] } : t,
        ));
        try {
            const reply = await noteCommentsApi.addReply(workspaceIdRef.current, notePathRef.current!, threadId, content, rootRef.current);
            // Replace temp comment with server response
            setAllThreads(current =>
                current.map(t =>
                    t.id === threadId
                        ? { ...t, comments: t.comments.map(c => c.id === tempComment.id ? reply : c) }
                        : t,
                ),
            );
        } catch (e: any) {
            setAllThreads(prev);
            setError(e.message ?? tr('notes.failedToAddComment'));
        }
    }, []);

    const editComment = useCallback(async (threadId: string, commentId: string, content: string) => {
        const prev = threadsRef.current;
        setAllThreads(prev.map(t =>
            t.id === threadId
                ? { ...t, comments: t.comments.map(c => c.id === commentId ? { ...c, content, updatedAt: new Date().toISOString() } : c) }
                : t,
        ));
        try {
            await noteCommentsApi.editMessage(workspaceIdRef.current, notePathRef.current!, threadId, commentId, content, rootRef.current);
        } catch (e: any) {
            setAllThreads(prev);
            setError(e.message ?? tr('notes.failedToEditComment'));
        }
    }, []);

    const deleteComment = useCallback(async (threadId: string, commentId: string) => {
        // The first message is the comment itself: deleting it deletes the thread.
        if (commentId === threadId) return deleteThread(threadId);
        const prev = threadsRef.current;
        setAllThreads(prev.map(t =>
            t.id === threadId
                ? { ...t, comments: t.comments.filter(c => c.id !== commentId) }
                : t,
        ));
        try {
            await noteCommentsApi.deleteReply(workspaceIdRef.current, notePathRef.current!, threadId, commentId, rootRef.current);
        } catch (e: any) {
            setAllThreads(prev);
            setError(e.message ?? tr('notes.failedToDeleteComment'));
        }
    }, [deleteThread]);

    const reload = useCallback(async () => {
        const path = notePathRef.current;
        if (!path) return;
        lastFetchedPathRef.current = null;
        setError(null);
        await fetchThreads(path);
    }, [fetchThreads]);

    const resolveWithAI = useCallback(async (documentContent: string, userContext?: string): Promise<{ taskId?: string } | void> => {
        const wsId = workspaceIdRef.current;
        const path = notePathRef.current;
        if (!path) throw new Error(tr('notes.noNotePath'));

        setResolveWithAILoading(true);
        setError(null);
        try {
            // Always enqueue through the server. A chat follow-up cannot carry the resolve-comments context or the
            // `resolve_comment` tool (both are selected per queued task), and the prompt is built server-side from
            // the stored comments so it keeps comment IDs, anchor context, and replies instead of a thinner
            // client-assembled copy.
            const result = await noteCommentsApi.resolveWithAI(wsId, path, documentContent, userContext, rootRef.current);
            return { taskId: result.taskId };
        } catch (e: any) {
            setError(e.message ?? tr('notes.failedToResolveWithAi'));
            throw e;
        } finally {
            setResolveWithAILoading(false);
        }
    }, []);

    return {
        threads: filteredAndSorted,
        allThreads,
        selectedThreadId,
        filter,
        loading,
        error,
        totalCount,
        openCount,
        resolvedCount,
        setFilter,
        selectThread,
        createThread,
        resolveThread,
        reopenThread,
        deleteThread,
        addComment,
        editComment,
        deleteComment,
        reload,
        resolveWithAI,
        resolveWithAILoading,
    };
}

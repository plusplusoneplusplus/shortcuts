/**
 * useFileDiff — fetch hook for single-file diffs.
 *
 * Abstracts the two diff-loading strategies (cached commit diff vs. direct
 * branch-range fetch with truncation) behind one return type: both go through
 * DiffSource.fetchFileDiff and the shared client-side diff cache.
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import { loadSourceFileDiff, peekDiffCache } from '../diff/diffSource';
import type { DiffFetchResult, DiffSource } from '../diff/diffSource';

export interface FileDiffState {
    diff: string | null;
    loading: boolean;
    error: string | null;
    retry: () => void;
    /** True when the server truncated the response. */
    truncated: boolean;
    /** Total line count before truncation (0 when not truncated). */
    totalLines: number;
    /** Call to re-fetch with full=true. No-op if not truncated. */
    requestFullDiff: () => void;
    /**
     * True when a full-context diff was requested but the server could not
     * produce one after loading/fetching PR commits. The diff field holds
     * the normal hunk-only diff as a fallback.
     */
    fullContextUnavailable?: boolean;
}

/**
 * Load one file's diff from a DiffSource.
 *
 * @param source      - The diff source; pass null (or a null filePath) to skip.
 * @param filePath    - The file to load.
 * @param fullContext - Ask for whole-file context (sources with supportsFullContext).
 * @param workspaceId - Clone the source routes to; keys the client-side cache.
 */
export function useFileDiff(
    source: Pick<DiffSource, 'cacheKey' | 'fetchFileDiff' | 'supportsTruncation'> | null,
    filePath: string | null,
    fullContext: boolean,
    workspaceId?: string | null,
): FileDiffState {
    const [diff, setDiff] = useState<string | null>(null);
    const [loading, setLoading] = useState(source !== null && filePath !== null);
    const [error, setError] = useState<string | null>(null);
    const [truncated, setTruncated] = useState(false);
    const [totalLines, setTotalLines] = useState(0);
    const [fullRequested, setFullRequested] = useState<string | null>(null);
    const [fullContextUnavailable, setFullContextUnavailable] = useState<boolean | undefined>(undefined);

    const requestRef = useRef<AbortController | null>(null);
    const generationRef = useRef(0);
    useEffect(() => () => { generationRef.current++; requestRef.current?.abort(); }, []);

    const sourceRef = useRef(source);
    sourceRef.current = source;
    const route = workspaceId ?? '';
    // Identity of what is shown: a new source revision, file or mode refetches.
    const key = source && filePath !== null ? JSON.stringify([source.cacheKey, filePath, fullContext, route]) : null;

    const applyResult = useCallback((result: DiffFetchResult) => {
        setDiff(result.diff);
        setTruncated(result.truncated);
        setTotalLines(result.totalLines);
        setFullContextUnavailable(result.fullContextUnavailable);
    }, []);

    const doFetch = useCallback((full: boolean) => {
        const current = sourceRef.current;
        if (!current || filePath === null) return;
        requestRef.current?.abort();
        const controller = new AbortController();
        requestRef.current = controller;
        const generation = ++generationRef.current;
        const flags = { full, fullContext };
        // Cache hit: apply synchronously with no loading flash and no network.
        const cached = peekDiffCache(route, current.cacheKey, filePath, flags);
        if (cached) {
            applyResult(cached);
            setError(null);
            setLoading(false);
            return;
        }
        setLoading(true);
        setError(null);
        loadSourceFileDiff(current, route, filePath, { ...flags, signal: controller.signal })
            .then((result: DiffFetchResult) => {
                // Guard against stale responses after the file changed
                if (generationRef.current !== generation || controller.signal.aborted) return;
                applyResult(result);
            })
            .catch((err: Error) => {
                if (generationRef.current !== generation || controller.signal.aborted) return;
                setError(err.message || 'Failed to load diff');
            })
            .finally(() => {
                if (generationRef.current !== generation || controller.signal.aborted) return;
                setLoading(false);
            });
    // `key` captures the source, file, flags and route the effect reads.
    }, [key, applyResult]);

    // Initial fetch on file / source / mode change
    useEffect(() => {
        setFullRequested(null);
        setTruncated(false);
        setTotalLines(0);
        setFullContextUnavailable(undefined);
        if (!key) {
            setDiff(null);
            setLoading(false);
            setError(null);
            return;
        }
        doFetch(false);
        return () => { generationRef.current++; requestRef.current?.abort(); };
    }, [key, doFetch]);

    // Full-diff fetch when requested
    const supportsTruncation = source?.supportsTruncation === true;
    useEffect(() => {
        if (!fullRequested || fullRequested !== key || !supportsTruncation) return;
        doFetch(true);
    }, [fullRequested, key, supportsTruncation, doFetch]);

    const retry = useCallback(() => {
        if (!key) return;
        setError(null);
        doFetch(fullRequested === key && supportsTruncation);
    }, [key, supportsTruncation, fullRequested, doFetch]);

    const requestFullDiff = useCallback(() => {
        if (!truncated || !supportsTruncation) return;
        setFullRequested(key);
    }, [truncated, supportsTruncation, key]);

    return { diff, loading, error, retry, truncated, totalLines, requestFullDiff, fullContextUnavailable };
}

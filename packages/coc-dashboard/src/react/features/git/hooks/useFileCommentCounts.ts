/**
 * useFileCommentCounts — fetch active (open) comment counts per storage key.
 *
 * Calls GET /api/workspaces/:ws/comments/counts?kind=diff&oldRef=&newRef=&status=open and
 * returns a Map<storageKey, number>.  Returns an empty Map while loading or
 * on error — comment counts are non-critical and should never break the UI.
 *
 * Automatically refreshes when wsId, oldRef, or newRef change.
 */

import { useState, useEffect, useCallback } from 'react';
import { getWsPath } from '../../../utils/config';
import { cloneWsUrl } from '../../../api/wsUrl';
import { useRealtime } from '../../../hooks/useRealtime';
import { useCocClient } from '../../../repos/cloneRouting';
import { commentsApi } from '../../../api/comments';

export function useFileCommentCounts(
    wsId: string,
    oldRef: string | null,
    newRef: string | null,
): Map<string, number> {
    const [counts, setCounts] = useState<Map<string, number>>(new Map());
    // Route the count fetch to the workspace's clone server (AC-07); the WS
    // live-update listener below stays on cloneWsUrl(getWsPath()) (AC-03).
    const cloneClient = useCocClient(wsId);

    const fetchCounts = useCallback(() => {
        if (!wsId || !oldRef || !newRef) {
            setCounts(new Map());
            return;
        }
        commentsApi(cloneClient).counts(wsId, 'diff', { oldRef, newRef, status: 'open' })
            .then(counts => {
                const map = new Map<string, number>();
                for (const [k, v] of Object.entries(counts)) {
                    if (v > 0) map.set(k, v);
                }
                setCounts(map);
            })
            .catch(() => {
                // Fail silently — comment counts are non-critical
            });
    }, [wsId, oldRef, newRef, cloneClient]);

    useEffect(() => {
        fetchCounts();
    }, [fetchCounts]);

    // Instant refresh on diff-comment-updated, over the shared live-update socket.
    const onMessage = useCallback((message: unknown) => {
        const msg = message as { type?: string; workspaceId?: string } | null;
        if (msg?.type === 'diff-comment-updated' && msg.workspaceId === wsId) { fetchCounts(); }
    }, [wsId, fetchCounts]);
    useRealtime(wsId ? cloneWsUrl(getWsPath()) : null, onMessage);

    return counts;
}

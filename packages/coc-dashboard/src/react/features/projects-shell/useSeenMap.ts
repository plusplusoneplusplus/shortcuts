/**
 * useSeenMap — the read state (process id → seen stamp) of the chats in a
 * set of workspaces on one server, kept current: it reloads when `refreshKey`
 * changes or the server announces an update to a finished chat (read marks
 * made on another device, such as the iOS app), and follows read/unread
 * changes made anywhere in this dashboard (`SEEN_STATE_CHANGED_EVENT`).
 * Process ids are unique, so the maps merge.
 */

import { useEffect, useState } from 'react';
import { fetchSeenMap, onFinishedChatUpdates, SEEN_STATE_CHANGED_EVENT, type SeenStateChange } from '../../hooks/preferences/seenStateApi';

export function useSeenMap(workspaceIds: readonly string[], baseUrl: string | undefined, refreshKey: unknown = null): Record<string, string> | null {
    const [seen, setSeen] = useState<Record<string, string> | null>(null);
    const [reloads, setReloads] = useState(0);
    const key = [...new Set(workspaceIds)].sort().join('\n');
    useEffect(() => {
        if (!key) { setSeen(null); return; }
        let live = true;
        Promise.all(key.split('\n').map(id => fetchSeenMap(id, { baseUrl }).catch(() => ({}))))
            .then(maps => { if (live) setSeen(Object.assign({}, ...maps)); });
        return () => { live = false; };
    }, [key, baseUrl, refreshKey, reloads]);
    useEffect(() => {
        if (!key) return;
        return onFinishedChatUpdates(new Set(key.split('\n')), baseUrl, () => setReloads(n => n + 1));
    }, [key, baseUrl]);
    useEffect(() => {
        if (!key) return;
        const ids = new Set(key.split('\n'));
        const onChange = (event: Event) => {
            const detail = (event as CustomEvent<SeenStateChange>).detail;
            if (!detail || !ids.has(detail.workspaceId) || (detail.baseUrl || undefined) !== (baseUrl || undefined)) return;
            setSeen(prev => {
                const next = { ...(prev ?? {}) };
                if ('entries' in detail) for (const entry of detail.entries) next[entry.processId] = entry.seenAt;
                else delete next[detail.processId];
                return next;
            });
        };
        window.addEventListener(SEEN_STATE_CHANGED_EVENT, onChange);
        return () => window.removeEventListener(SEEN_STATE_CHANGED_EVENT, onChange);
    }, [key, baseUrl]);
    return seen;
}

/**
 * useChatFolders — fetch the chat folders for a workspace.
 *
 * Only fetches when a workspace is selected; without one it returns a stable empty list.
 *
 * There are no dedicated WebSocket events for folder changes (by decision), so refreshes are driven by the caller —
 * the mutation paths in AC-05/AC-06 apply their change optimistically via `setFolders` and reconcile with `refresh`.
 */
import { useState, useEffect, useCallback, useRef } from 'react';
import { getCocClientForWorkspace } from '../../../repos/cloneRegistry';
import { chatListApi } from '../../../api/chatList';
import type { ChatFolder } from '@plusplusoneplusplus/coc-shared/coc';

export interface UseChatFoldersResult {
    folders: ChatFolder[];
    /** True while the initial fetch is in flight (the section stays absent, no skeleton). */
    loading: boolean;
    /** Re-fetch from the server, discarding optimistic state. */
    refresh: () => void;
    /** Apply an optimistic update ahead of the server round-trip. */
    setFolders: React.Dispatch<React.SetStateAction<ChatFolder[]>>;
}

const EMPTY_FOLDERS: ChatFolder[] = [];

export function useChatFolders(workspaceId: string | undefined): UseChatFoldersResult {
    const [folders, setFolders] = useState<ChatFolder[]>(EMPTY_FOLDERS);
    const [loading, setLoading] = useState(false);
    const mountedRef = useRef(true);

    useEffect(() => {
        mountedRef.current = true;
        return () => { mountedRef.current = false; };
    }, []);

    const refresh = useCallback(() => {
        if (!workspaceId) {
            setFolders(EMPTY_FOLDERS);
            return;
        }
        // The list must come from the server that owns the workspace; a remote
        // clone's ids do not exist on the page-origin server.
        const client = getCocClientForWorkspace(workspaceId) as any;
        const api = client ? chatListApi(client) as any : undefined;
        if (typeof api?.listChatFolders !== 'function') {
            setFolders(EMPTY_FOLDERS);
            return;
        }
        setLoading(true);
        api.listChatFolders(workspaceId)
            .then((res: { folders?: ChatFolder[] }) => {
                if (!mountedRef.current) {return;}
                setFolders(Array.isArray(res?.folders) ? res.folders : EMPTY_FOLDERS);
            })
            .catch(() => {
                // A failed folder fetch must never blank the list; keep whatever
                // we last had and let the next refresh reconcile.
                if (mountedRef.current) {setFolders(prev => prev);}
            })
            .finally(() => {
                if (mountedRef.current) {setLoading(false);}
            });
    }, [workspaceId]);

    useEffect(() => { refresh(); }, [refresh]);

    return { folders, loading, refresh, setFolders };
}

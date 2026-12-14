/**
 * Context object and consumer hooks for ChatPreferencesContext. Kept in their
 * own module so surfaces that only *optionally* participate (the chat header's
 * Pin action) keep working where tests replace ChatPreferencesContext wholesale.
 */

import { createContext, useCallback, useContext, useRef, type Dispatch } from 'react';
import {
    pinProcess as apiPinProcess,
    unpinProcess as apiUnpinProcess,
    archiveProcess as apiArchiveProcess,
    unarchiveProcess as apiUnarchiveProcess,
    archiveProcesses as apiArchiveProcesses,
    unarchiveProcesses as apiUnarchiveProcesses,
} from '../queue/hooks/pinArchiveApi';
import type { ChatPrefsAction, ChatPrefsState } from './ChatPreferencesContext';
import { useWorkspaceOwner } from '../repos/workspaceOwnerContext';
import { useCocClient } from '../repos/cloneRouting';

// ── Context ────────────────────────────────────────────────────────────────

export const ChatPreferencesContext = createContext<{
    state: ChatPrefsState;
    dispatch: Dispatch<ChatPrefsAction>;
    workspaceId: string;
} | null>(null);

const EMPTY_STATE: ChatPrefsState = { pinnedIds: [], archivedIds: [], loaded: false, workspaceId: '' };
const NOOP_DISPATCH: Dispatch<ChatPrefsAction> = () => {};

// ── Consumer hook ──────────────────────────────────────────────────────────

export interface ChatPrefsAPI {
    pinnedChatIds: Set<string>;
    archivedChatIds: Set<string>;
    pinChat: (taskId: string) => void;
    unpinChat: (taskId: string) => void;
    /**
     * Pin or unpin regardless of the locally known state, rolling the optimistic
     * update back and rejecting when the owning server refuses. Used by surfaces
     * that read persisted pin state from the process itself (the chat header).
     */
    setChatPinned: (taskId: string, pinned: boolean) => Promise<void>;
    /** Archive or unarchive with the same rollback-and-reject contract as `setChatPinned`. */
    setChatArchived: (taskId: string, archived: boolean) => Promise<void>;
    archiveChat: (taskId: string) => void;
    unarchiveChat: (taskId: string) => void;
    archiveChats: (taskIds: string[]) => void;
    unarchiveChats: (taskIds: string[]) => void;
    loaded: boolean;
    dispatch: Dispatch<ChatPrefsAction>;
}

export function useChatPrefs(): ChatPrefsAPI {
    const api = useOptionalChatPrefs();
    if (!api) throw new Error('useChatPrefs must be used within ChatPreferencesProvider');
    return api;
}

/** Like `useChatPrefs`, but returns null outside a `ChatPreferencesProvider`. */
export function useOptionalChatPrefs(): ChatPrefsAPI | null {
    const ctx = useContext(ChatPreferencesContext);
    const state = ctx?.state ?? EMPTY_STATE;
    const dispatch = ctx?.dispatch ?? NOOP_DISPATCH;
    const workspaceId = ctx?.workspaceId ?? '';
    const owner = useWorkspaceOwner(workspaceId);
    const ownerClient = useCocClient(workspaceId);
    const client = owner ? ownerClient : undefined;
    const scope = useRef({ workspaceId, client });
    if (scope.current.workspaceId !== workspaceId || scope.current.client !== client) {
        scope.current = { workspaceId, client };
    }

    const setChatPinned = useCallback(async (taskId: string, pinned: boolean) => {
        const requestScope = scope.current;
        const wasPinned = state.pinnedIds.includes(taskId);
        const wasArchived = state.archivedIds.includes(taskId);
        dispatch({ type: pinned ? 'PIN' : 'UNPIN', taskId });
        try {
            if (client) await (pinned ? apiPinProcess : apiUnpinProcess)(taskId, workspaceId, client);
            else await (pinned ? apiPinProcess : apiUnpinProcess)(taskId, workspaceId);
            // A history sync can replace optimistic state while the request runs.
            if (scope.current === requestScope) dispatch({ type: pinned ? 'PIN' : 'UNPIN', taskId });
        } catch (err) {
            if (scope.current === requestScope) {
                if (wasPinned !== pinned) dispatch({ type: wasPinned ? 'PIN' : 'UNPIN', taskId });
                if (pinned && wasArchived) dispatch({ type: 'ARCHIVE', taskId });
            }
            throw err;
        }
    }, [dispatch, state.pinnedIds, state.archivedIds, workspaceId, client]);

    const setChatArchived = useCallback(async (taskId: string, archived: boolean) => {
        const requestScope = scope.current;
        const wasArchived = state.archivedIds.includes(taskId);
        dispatch({ type: archived ? 'ARCHIVE' : 'UNARCHIVE', taskId });
        try {
            if (client) await (archived ? apiArchiveProcess : apiUnarchiveProcess)(taskId, workspaceId, client);
            else await (archived ? apiArchiveProcess : apiUnarchiveProcess)(taskId, workspaceId);
            if (scope.current === requestScope) dispatch({ type: archived ? 'ARCHIVE' : 'UNARCHIVE', taskId });
        } catch (err) {
            if (scope.current === requestScope && wasArchived !== archived) dispatch({ type: wasArchived ? 'ARCHIVE' : 'UNARCHIVE', taskId });
            throw err;
        }
    }, [dispatch, state.archivedIds, workspaceId, client]);

    const pinChat = useCallback((taskId: string) => {
        if (state.pinnedIds.includes(taskId)) return;
        setChatPinned(taskId, true).catch(() => {});
    }, [setChatPinned, state.pinnedIds]);

    const unpinChat = useCallback((taskId: string) => {
        if (!state.pinnedIds.includes(taskId)) return;
        setChatPinned(taskId, false).catch(() => {});
    }, [setChatPinned, state.pinnedIds]);

    const archiveChat = useCallback((taskId: string) => {
        if (state.archivedIds.includes(taskId)) return;
        dispatch({ type: 'ARCHIVE', taskId });
        (client ? apiArchiveProcess(taskId, workspaceId, client) : apiArchiveProcess(taskId, workspaceId)).catch(() => {});
    }, [dispatch, state.archivedIds, workspaceId, client]);

    const unarchiveChat = useCallback((taskId: string) => {
        if (!state.archivedIds.includes(taskId)) return;
        dispatch({ type: 'UNARCHIVE', taskId });
        (client ? apiUnarchiveProcess(taskId, workspaceId, client) : apiUnarchiveProcess(taskId, workspaceId)).catch(() => {});
    }, [dispatch, state.archivedIds, workspaceId, client]);

    const archiveChats = useCallback((taskIds: string[]) => {
        const toAdd = taskIds.filter(id => !state.archivedIds.includes(id));
        if (toAdd.length === 0) return;
        dispatch({ type: 'ARCHIVE_MANY', taskIds });
        (client ? apiArchiveProcesses(taskIds, workspaceId, client) : apiArchiveProcesses(taskIds, workspaceId)).catch(() => {});
    }, [dispatch, state.archivedIds, workspaceId, client]);

    const unarchiveChats = useCallback((taskIds: string[]) => {
        const removing = new Set(taskIds);
        const filtered = state.archivedIds.filter(id => !removing.has(id));
        if (filtered.length === state.archivedIds.length) return;
        dispatch({ type: 'UNARCHIVE_MANY', taskIds });
        (client ? apiUnarchiveProcesses(taskIds, workspaceId, client) : apiUnarchiveProcesses(taskIds, workspaceId)).catch(() => {});
    }, [dispatch, state.archivedIds, workspaceId, client]);

    if (!ctx) return null;
    return {
        pinnedChatIds: new Set(state.pinnedIds),
        archivedChatIds: new Set(state.archivedIds),
        pinChat,
        unpinChat,
        setChatPinned,
        setChatArchived,
        archiveChat,
        unarchiveChat,
        archiveChats,
        unarchiveChats,
        loaded: state.loaded,
        dispatch,
    };
}

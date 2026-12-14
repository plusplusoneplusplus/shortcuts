/**
 * useConversationPin / useConversationArchive — pin and archive state and
 * toggles for the chat header's ⋯ menu.
 *
 * State starts from the persisted `pinnedAt` / `archived` on the process and
 * follows the chat list's state (`ChatPreferencesContext`) whenever the list
 * changes this chat. Mutations go through the list's own `setChatPinned` /
 * `setChatArchived` when a provider is present (so the list sections update at
 * once) and otherwise through the same clone-routed `pinArchiveApi` helpers,
 * using the chat's owning workspace so remote clones and repo groups land on
 * their own server.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useOptionalChatPrefs, type ChatPrefsAPI } from '../../../contexts/chatPrefsConsumer';
import { archiveProcess, pinProcess, unarchiveProcess, unpinProcess } from '../../../queue/hooks/pinArchiveApi';

export interface UseConversationPinOptions {
    /** Process id of the conversation (the id the pin endpoint and list rows use). */
    processId: string | null | undefined;
    /** Owning workspace / clone key used when no chat-list provider is mounted. */
    workspaceId?: string;
    /** Persisted pin state from the process record; `undefined` while unknown. */
    persistedPinned: boolean | undefined;
    /** Called when the owning server rejects the change (state is already rolled back). */
    onError?: (error: unknown, pinned: boolean) => void;
}

export interface UseConversationPinResult {
    /** False until the pin state is known (no process yet). */
    available: boolean;
    isPinned: boolean;
    pending: boolean;
    togglePin: () => void;
}

export interface UseConversationArchiveOptions {
    processId: string | null | undefined;
    workspaceId?: string;
    /** Persisted archive state from the process record; `undefined` while unknown. */
    persistedArchived: boolean | undefined;
    onError?: (error: unknown, archived: boolean) => void;
}

export interface UseConversationArchiveResult {
    available: boolean;
    isArchived: boolean;
    pending: boolean;
    toggleArchive: () => void;
}

interface FlagSpec {
    processId: string | null | undefined;
    workspaceId?: string;
    persisted: boolean | undefined;
    onError?: (error: unknown, value: boolean) => void;
    listIds: (prefs: ChatPrefsAPI) => Set<string>;
    setOnList: (prefs: ChatPrefsAPI, id: string, value: boolean) => Promise<void>;
    setDirect: (id: string, value: boolean, workspaceId?: string) => Promise<void>;
}

function useConversationFlag({ processId, workspaceId, persisted, onError, listIds, setOnList, setDirect }: FlagSpec) {
    const prefs = useOptionalChatPrefs();
    const id = processId ?? '';
    const listValue = prefs?.loaded && id ? listIds(prefs).has(id) : undefined;

    // Local value set by our own toggle or by a list-side change, scoped to the id.
    const [override, setOverride] = useState<{ id: string; value: boolean } | null>(null);
    const [pendingId, setPendingId] = useState<string | null>(null);

    // Follow list-side changes for the same conversation. Switching
    // conversations or the list's first load (a page that may not include this
    // chat) is not a change.
    const lastListRef = useRef<{ id: string; value: boolean | undefined }>({ id, value: listValue });
    useEffect(() => {
        const last = lastListRef.current;
        lastListRef.current = { id, value: listValue };
        if (last.id !== id || last.value === undefined || listValue === undefined || last.value === listValue) return;
        setOverride({ id, value: listValue });
    }, [id, listValue]);

    const value = override?.id === id
        ? override.value
        : Boolean(listValue) || Boolean(persisted);

    const onErrorRef = useRef(onError);
    onErrorRef.current = onError;

    const toggle = useCallback(() => {
        if (!id || pendingId === id) return;
        const next = !value;
        setOverride({ id, value: next });
        setPendingId(id);
        const request = prefs ? setOnList(prefs, id, next) : setDirect(id, next, workspaceId);
        request
            .catch((err: unknown) => {
                setOverride({ id, value: !next });
                onErrorRef.current?.(err, next);
            })
            .finally(() => setPendingId(current => (current === id ? null : current)));
    }, [id, value, pendingId, prefs, workspaceId, setOnList, setDirect]);

    return {
        available: Boolean(id) && (persisted !== undefined || listValue !== undefined),
        value,
        pending: pendingId === id,
        toggle,
    };
}

const pinnedIds = (prefs: ChatPrefsAPI) => prefs.pinnedChatIds;
const setPinnedOnList = (prefs: ChatPrefsAPI, id: string, value: boolean) => prefs.setChatPinned(id, value);
const setPinnedDirect = (id: string, value: boolean, workspaceId?: string) => (value ? pinProcess : unpinProcess)(id, workspaceId);

export function useConversationPin({ processId, workspaceId, persistedPinned, onError }: UseConversationPinOptions): UseConversationPinResult {
    const flag = useConversationFlag({
        processId, workspaceId, persisted: persistedPinned, onError,
        listIds: pinnedIds, setOnList: setPinnedOnList, setDirect: setPinnedDirect,
    });
    return { available: flag.available, isPinned: flag.value, pending: flag.pending, togglePin: flag.toggle };
}

const archivedIds = (prefs: ChatPrefsAPI) => prefs.archivedChatIds;
const setArchivedOnList = (prefs: ChatPrefsAPI, id: string, value: boolean) => prefs.setChatArchived(id, value);
const setArchivedDirect = (id: string, value: boolean, workspaceId?: string) => (value ? archiveProcess : unarchiveProcess)(id, workspaceId);

export function useConversationArchive({ processId, workspaceId, persistedArchived, onError }: UseConversationArchiveOptions): UseConversationArchiveResult {
    const flag = useConversationFlag({
        processId, workspaceId, persisted: persistedArchived, onError,
        listIds: archivedIds, setOnList: setArchivedOnList, setDirect: setArchivedDirect,
    });
    return { available: flag.available, isArchived: flag.value, pending: flag.pending, toggleArchive: flag.toggle };
}

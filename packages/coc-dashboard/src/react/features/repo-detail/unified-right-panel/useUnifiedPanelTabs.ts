/**
 * useUnifiedPanelTabs — the React face of the unified right panel's tab
 * session, for one workspace viewed from one chat selection.
 *
 * `unifiedPanelTabsModel` holds the rules and `unifiedPanelStore` holds the
 * plumbing; this hook is the join. Callers get an operation-shaped API —
 * `open`, `activate`, `close`, `move` — instead of threading the previous state
 * through a model function by hand.
 *
 * Two properties the call sites depend on:
 *
 *  - **Every action callback is referentially stable.** They are the deps of
 *    keyboard handlers and memoized strip rows. Actions never close over the
 *    rendered state; they go through the functional setter, which reads the
 *    freshest persisted value at call time, so two actions fired in one tick
 *    compose rather than the second clobbering the first.
 *
 *  - **`chatId` selects a view, not a session.** The stored state holds every
 *    chat's tabs at once, so switching chats changes what this hook reports
 *    without touching what is stored — which is what makes chat-owned tabs come
 *    back, with their selection, when the user returns.
 */

import { useCallback, useMemo, useRef } from 'react';
import { useUnifiedPanelState } from './unifiedPanelStore';
import {
    endSentinelTodoExcursion,
    pinnedSentinelTodoTabId,
    useSentinelTodoExcursion,
    withPinnedSentinelTodo,
} from './sentinelTodoExcursion';
import {
    activateTab,
    activeTab,
    activeTabId,
    closeTab,
    findTab,
    moveVisibleTab,
    openPreviewTab,
    openTab,
    openTabBeside,
    previewTab,
    previewTabToReplace,
    promoteTab,
    rememberActiveTab,
    updateBrowserTab,
    visibleTabIds,
    visibleTabs,
    type OpenUnifiedPreviewTabInput,
    type OpenUnifiedTabInput,
    type UnifiedPanelState,
    type UnifiedPanelTab,
} from './unifiedPanelTabsModel';
import { orderStripTabs } from './unifiedPanelTabSections';
import { chatAutomationTabId, withChatAutomationTab, type ChatAutomationOwner } from './chatAutomationModel';

export interface UnifiedPanelTabsApi {
    /** The whole persisted layout, for callers that need the raw shape. */
    state: UnifiedPanelState;
    /** Tabs visible for this chat selection, in presentation order. */
    tabs: readonly UnifiedPanelTab[];
    /** Id of the tab whose view is showing, or null when the panel is empty. */
    activeId: string | null;
    /** The active tab object, or null when the panel is empty. */
    active: UnifiedPanelTab | null;
    /**
     * The origin Sentinel's To-do, layered over this chat while it is on a
     * To-do excursion path. Never stored; closing it ends the excursion.
     */
    pinnedId: string | null;
    /**
     * The chat's Automation tab, layered into every chat's view. Never stored;
     * it cannot be closed or moved.
     */
    automationId: string | null;

    /** The section's replaceable preview tab, or null. See `previewTab`. */
    preview: UnifiedPanelTab | null;

    /** Open a resource, or focus its existing tab. See `openTab`. */
    open(input: OpenUnifiedTabInput): void;
    /** Open a new tab directly after `besideId` in strip order, and select it. */
    openBeside(input: OpenUnifiedTabInput, besideId: string): void;
    /**
     * Open a file into this section's single preview slot — the file tree's
     * single click. See `openPreviewTab`; the caller resolves an outgoing dirty
     * preview first, exactly as it does before a close.
     */
    openPreview(input: OpenUnifiedPreviewTabInput): void;
    /** Make a preview tab permanent, in place. One-way. See `promoteTab`. */
    promote(id: string): void;
    /** Show an already-visible tab. A no-op for a tab this chat cannot see. */
    activate(id: string): void;
    /**
     * Remove a tab. Layout only: confirming a terminal kill and resolving
     * unsaved edits belong to the caller, before this runs (AC-05).
     */
    close(id: string): void;
    /** Reorder within the tab's strip section. */
    move(id: string, beforeId: string | null): void;
    /** Follow a browser tab's live URL and title without changing panel focus. */
    updateBrowser(id: string, update: { url?: string; label?: string }): void;
    /**
     * The preview tab `openPreview(input)` would evict, or null. Ask before
     * opening so an outgoing dirty buffer gets the unsaved-edits prompt first.
     */
    previewToReplace(input: OpenUnifiedPreviewTabInput): UnifiedPanelTab | null;

    /** Look up a tab anywhere in the layout, regardless of scope. */
    find(id: string): UnifiedPanelTab | null;
    /** Ids of every tab visible here — the "close all" target set. */
    visibleIds(): string[];
}

/**
 * The unified panel's tab session for `workspaceId`, viewed from `chatId`
 * (null when no chat is selected). Safe to call from several components at
 * once: they share one persisted session through the store.
 */
export function useUnifiedPanelTabs(
    workspaceId: string,
    chatId: string | null,
    automation: { owner: ChatAutomationOwner; label: string } | null = null,
): UnifiedPanelTabsApi {
    const [storedState, setState] = useUnifiedPanelState(workspaceId);
    // Excursion and Automation tabs are transient; only the chat's own tabs persist.
    const excursion = useSentinelTodoExcursion();
    const automationOwner = automation?.owner ?? null;
    const automationLabel = automation?.label;
    const state = useMemo(
        () => withChatAutomationTab(
            withPinnedSentinelTodo(storedState, excursion, workspaceId, chatId), automationOwner, chatId, automationLabel),
        [storedState, excursion, workspaceId, chatId, automationOwner, automationLabel],
    );
    const pinnedId = pinnedSentinelTodoTabId(excursion, workspaceId, chatId);
    const latestPinned = useRef(pinnedId);
    latestPinned.current = pinnedId;
    const automationId = chatAutomationTabId(automationOwner, chatId);
    const latestAutomation = useRef(automationId);
    latestAutomation.current = automationId;

    // The latest state and chat, readable from a stable callback without making
    // that callback depend on the render. Only the pure lookups need them; the
    // mutating actions go through the functional setter instead.
    const latest = useRef(state);
    latest.current = state;
    const latestChat = useRef(chatId);
    latestChat.current = chatId;

    const open = useCallback((input: OpenUnifiedTabInput) => {
        setState(prev => openTab(prev, input));
    }, [setState]);

    const openBeside = useCallback((input: OpenUnifiedTabInput, besideId: string) => {
        setState(prev => openTabBeside(prev, latestChat.current, input, besideId, true));
    }, [setState]);

    const openPreview = useCallback((input: OpenUnifiedPreviewTabInput) => {
        setState(prev => openPreviewTab(prev, input));
    }, [setState]);

    const promote = useCallback((id: string) => {
        setState(prev => promoteTab(prev, id));
    }, [setState]);

    const activate = useCallback((id: string) => {
        setState(prev => (id === latestPinned.current || id === latestAutomation.current
            ? rememberActiveTab(prev, latestChat.current, id)
            : activateTab(prev, latestChat.current, id)));
    }, [setState]);

    const close = useCallback((id: string) => {
        if (id === latestAutomation.current) return;
        if (id === latestPinned.current) endSentinelTodoExcursion();
        else setState(prev => closeTab(prev, id));
    }, [setState]);

    const move = useCallback((id: string, beforeId: string | null) => {
        const pinned = latestPinned.current;
        if (pinned !== null && (id === pinned || beforeId === pinned)) return;
        const fixed = latestAutomation.current;
        if (fixed !== null && (id === fixed || beforeId === fixed)) return;
        setState(prev => moveVisibleTab(prev, latestChat.current, id, beforeId));
    }, [setState]);

    const updateBrowser = useCallback((id: string, update: { url?: string; label?: string }) => {
        setState(prev => updateBrowserTab(prev, id, update));
    }, [setState]);

    const previewToReplace = useCallback(
        (input: OpenUnifiedPreviewTabInput) => previewTabToReplace(latest.current, latestChat.current, input),
        [],
    );

    const find = useCallback((id: string) => findTab(latest.current, id), []);
    const visibleIds = useCallback(() => visibleTabIds(latest.current, latestChat.current), []);

    const tabs = useMemo(() => orderStripTabs(visibleTabs(state, chatId)), [state, chatId]);
    const activeId = useMemo(() => activeTabId(state, chatId), [state, chatId]);
    const active = useMemo(() => activeTab(state, chatId), [state, chatId]);
    const preview = useMemo(() => previewTab(state, chatId), [state, chatId]);

    return useMemo(() => ({
        state, tabs, activeId, active, pinnedId, automationId, preview,
        open, openBeside, openPreview, promote, activate, close, move, updateBrowser,
        previewToReplace, find, visibleIds,
    }), [state, tabs, activeId, active, pinnedId, automationId, preview,
        open, openBeside, openPreview, promote, activate, close, move, updateBrowser,
        previewToReplace, find, visibleIds]);
}

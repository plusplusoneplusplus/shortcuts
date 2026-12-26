/**
 * useChatListSectionVisibility — expand/collapse state for the chat list's sections. The Frozen section is collapsed
 * by default and its state survives reloads; the others reset per mount.
 */

import { useCallback, useState } from 'react';

/** localStorage key for the Frozen Tasks section's expanded state (collapsed by default). */
export const FROZEN_SECTION_EXPANDED_KEY = 'coc.chatList.frozenSectionExpanded';

export function useChatListSectionVisibility() {
    const [showRunning, setShowRunning] = useState(true);
    const [showQueued, setShowQueued] = useState(true);
    const [showFrozen, setShowFrozenState] = useState<boolean>(() => {
        try { return localStorage.getItem(FROZEN_SECTION_EXPANDED_KEY) === 'true'; } catch { return false; }
    });
    const setShowFrozen = useCallback((next: boolean) => {
        setShowFrozenState(next);
        try { localStorage.setItem(FROZEN_SECTION_EXPANDED_KEY, String(next)); } catch { /* ignore */ }
    }, []);
    const [showPinned, setShowPinned] = useState(true);
    const [showHistory, setShowHistory] = useState(true);
    const [showArchived, setShowArchived] = useState(false);
    return {
        showRunning, setShowRunning,
        showQueued, setShowQueued,
        showFrozen, setShowFrozen,
        showPinned, setShowPinned,
        showHistory, setShowHistory,
        showArchived, setShowArchived,
    };
}

export type ChatListSectionVisibility = ReturnType<typeof useChatListSectionVisibility>;

/** Platform-aware shortcut label, e.g. `⌘F` on macOS and `Ctrl+F` elsewhere. */
export function platformShortcutLabel(key: string): string {
    if (typeof navigator === 'undefined') return `⌘${key}`;
    return /mac/i.test(navigator.platform) ? `⌘${key}` : `Ctrl+${key}`;
}

/**
 * Per-chat Chat Pad view state (expanded / collapsed / hidden), kept in
 * localStorage. Chats the user never touched default to `expanded`.
 * Defensive storage wrappers: safe when localStorage throws or is missing.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

export type ChatPadViewMode = 'expanded' | 'collapsed' | 'hidden';

export const CHAT_PAD_VIEW_STORAGE_KEY = 'coc-chat-pad-view';
/** Oldest entries drop off past this many chats. */
const MAX_ENTRIES = 300;

function readAll(): Record<string, ChatPadViewMode> {
    try {
        if (typeof localStorage === 'undefined') return {};
        const raw = localStorage.getItem(CHAT_PAD_VIEW_STORAGE_KEY);
        const parsed = raw ? JSON.parse(raw) : {};
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
        return {};
    }
}

export function loadChatPadViewMode(processId: string | null | undefined): ChatPadViewMode {
    if (!processId) return 'expanded';
    const mode = readAll()[processId];
    return mode === 'collapsed' || mode === 'hidden' ? mode : 'expanded';
}

export function saveChatPadViewMode(processId: string | null | undefined, mode: ChatPadViewMode): void {
    if (!processId) return;
    try {
        if (typeof localStorage === 'undefined') return;
        const all = readAll();
        delete all[processId];
        if (mode !== 'expanded') all[processId] = mode;
        const keys = Object.keys(all);
        for (const key of keys.slice(0, Math.max(0, keys.length - MAX_ENTRIES))) delete all[key];
        localStorage.setItem(CHAT_PAD_VIEW_STORAGE_KEY, JSON.stringify(all));
    } catch {
        /* ignore (private mode / quota) */
    }
}

export interface ChatPadView {
    mode: ChatPadViewMode;
    setMode: (mode: ChatPadViewMode) => void;
    /** True after the user reopened the pad from the header menu: show it even when empty. */
    revealed: boolean;
    /** Reopen the pad (header overflow menu). */
    reveal: () => void;
}

/**
 * View state for one chat's pad. A new AI write (`aiWriteSeq` change) brings a
 * hidden pad back as expanded.
 */
export function useChatPadView(processId: string | null | undefined, aiWriteSeq: number): ChatPadView {
    const [mode, setModeState] = useState<ChatPadViewMode>(() => loadChatPadViewMode(processId));
    const [revealed, setRevealed] = useState(false);
    const seqRef = useRef(aiWriteSeq);

    useEffect(() => {
        setModeState(loadChatPadViewMode(processId));
        setRevealed(false);
    }, [processId]);

    const setMode = useCallback((next: ChatPadViewMode) => {
        setModeState(next);
        saveChatPadViewMode(processId, next);
        if (next === 'hidden') setRevealed(false);
    }, [processId]);

    useEffect(() => {
        if (aiWriteSeq === seqRef.current) return;
        seqRef.current = aiWriteSeq;
        if (loadChatPadViewMode(processId) === 'hidden') setMode('expanded');
    }, [aiWriteSeq, processId, setMode]);

    const reveal = useCallback(() => {
        setMode('expanded');
        setRevealed(true);
    }, [setMode]);

    return { mode, setMode, revealed, reveal };
}

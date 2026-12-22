/**
 * "New" divider: a blue-violet wavy rule above the first message that arrived after the user last had this chat open,
 * like the Claude app.
 *
 * The last-read point is the newest turn timestamp the user saw, stored per chat in localStorage. It is read once
 * when the chat opens, and the divider position is frozen at that moment so messages that arrive (or that the user
 * sends) while the chat is open never move it.
 */
import { useEffect, useRef, useState } from 'react';
import { WavyDivider } from './DateDivider';
import { tr } from '../../../../i18n';

const STORAGE_PREFIX = 'coc-chat-last-read:';

function storageKey(chatKey: string): string {
    return STORAGE_PREFIX + chatKey;
}

export function readLastRead(chatKey: string): number | null {
    try {
        const raw = localStorage.getItem(storageKey(chatKey));
        const value = raw == null ? NaN : Number(raw);
        return Number.isFinite(value) ? value : null;
    } catch {
        return null;
    }
}

function writeLastRead(chatKey: string, time: number): void {
    try {
        const previous = readLastRead(chatKey);
        if (previous == null || time > previous) localStorage.setItem(storageKey(chatKey), String(time));
    } catch { /* storage unavailable */ }
}

function turnTime(turn: { timestamp?: string }): number | null {
    if (!turn.timestamp) return null;
    const time = new Date(turn.timestamp).getTime();
    return Number.isNaN(time) ? null : time;
}

/**
 * Index of the first turn newer than `lastRead`, or null. No divider when the chat was never opened before (nothing
 * to compare with) or when every turn is new (the divider would only sit above the first message).
 */
export function firstUnreadIndex(turns: ReadonlyArray<{ timestamp?: string }>, lastRead: number | null): number | null {
    if (lastRead == null) return null;
    const index = turns.findIndex(turn => {
        const time = turnTime(turn);
        return time != null && time > lastRead;
    });
    return index > 0 ? index : null;
}

/**
 * `turnIndex` of the turn to draw the "New" divider above, or null. `turns` must be in display order. `ready` is
 * false while the conversation is still loading, so the position is frozen against the real history rather than an
 * empty first render.
 */
export function useUnreadDivider(
    chatKey: string | undefined,
    turns: ReadonlyArray<{ turnIndex?: number; timestamp?: string }>,
    ready: boolean,
): number | null {
    const [frozen, setFrozen] = useState<{ chatKey: string; turnIndex: number | null } | null>(null);
    const lastReadRef = useRef<{ chatKey: string; value: number | null } | null>(null);
    if (chatKey && lastReadRef.current?.chatKey !== chatKey) {
        lastReadRef.current = { chatKey, value: readLastRead(chatKey) };
    }

    useEffect(() => {
        if (!chatKey || !ready || turns.length === 0 || frozen?.chatKey === chatKey) return;
        const index = firstUnreadIndex(turns, lastReadRef.current?.value ?? null);
        setFrozen({ chatKey, turnIndex: index == null ? null : turns[index].turnIndex ?? null });
    }, [chatKey, ready, turns, frozen]);

    // Record what the user has now seen: the newest turn, while the page is visible.
    let newest: number | null = null;
    for (const turn of turns) {
        const time = turnTime(turn);
        if (time != null && (newest == null || time > newest)) newest = time;
    }
    useEffect(() => {
        if (!chatKey || !ready || newest == null) return;
        const mark = () => { if (document.visibilityState !== 'hidden') writeLastRead(chatKey, newest!); };
        mark();
        document.addEventListener('visibilitychange', mark);
        return () => document.removeEventListener('visibilitychange', mark);
    }, [chatKey, ready, newest]);

    return frozen && frozen.chatKey === chatKey ? frozen.turnIndex : null;
}

export function UnreadDivider() {
    return <WavyDivider label={tr('chat.new2')} tone="new" testId="unread-divider" />;
}

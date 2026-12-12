/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { render, renderHook, screen } from '@testing-library/react';
import { UnreadDivider, firstUnreadIndex, useUnreadDivider } from '../../../../src/react/features/chat/conversation/UnreadDivider';

const at = (minute: number) => new Date(Date.UTC(2026, 11, 12, 10, minute)).toISOString();
const turns = [0, 1, 2, 3].map(i => ({ turnIndex: i, timestamp: at(i) }));
const KEY = 'coc-chat-last-read:|chat-1';

describe('firstUnreadIndex', () => {
    it('finds the first turn newer than the last read time', () => {
        expect(firstUnreadIndex(turns, Date.parse(at(1)))).toBe(2);
    });

    it('returns null when nothing is newer, when the chat was never read, or when everything is new', () => {
        expect(firstUnreadIndex(turns, Date.parse(at(3)))).toBeNull();
        expect(firstUnreadIndex(turns, null)).toBeNull();
        expect(firstUnreadIndex(turns, Date.parse(at(0)) - 1)).toBeNull();
    });

    it('skips turns without a timestamp', () => {
        expect(firstUnreadIndex([{ timestamp: at(0) }, {}, { timestamp: at(5) }], Date.parse(at(1)))).toBe(2);
    });
});

describe('useUnreadDivider', () => {
    beforeEach(() => localStorage.clear());
    afterEach(() => localStorage.clear());

    it('marks the first unread turn and records the newest turn as read', () => {
        localStorage.setItem(KEY, String(Date.parse(at(1))));
        const { result } = renderHook(() => useUnreadDivider('|chat-1', turns, true));
        expect(result.current).toBe(2);
        expect(localStorage.getItem(KEY)).toBe(String(Date.parse(at(3))));
    });

    it('freezes the position when new turns arrive while the chat is open', () => {
        localStorage.setItem(KEY, String(Date.parse(at(1))));
        const { result, rerender } = renderHook(({ list }) => useUnreadDivider('|chat-1', list, true), { initialProps: { list: turns } });
        expect(result.current).toBe(2);
        rerender({ list: [...turns, { turnIndex: 4, timestamp: at(9) }] });
        expect(result.current).toBe(2);
    });

    it('waits for the conversation to load before choosing a position', () => {
        localStorage.setItem(KEY, String(Date.parse(at(1))));
        const { result, rerender } = renderHook(({ ready, list }) => useUnreadDivider('|chat-1', list, ready), {
            initialProps: { ready: false, list: [] as typeof turns },
        });
        expect(result.current).toBeNull();
        rerender({ ready: true, list: turns });
        expect(result.current).toBe(2);
    });

    it('shows no divider the first time a chat is opened', () => {
        const { result } = renderHook(() => useUnreadDivider('|chat-1', turns, true));
        expect(result.current).toBeNull();
        expect(localStorage.getItem(KEY)).toBe(String(Date.parse(at(3))));
    });
});

describe('UnreadDivider', () => {
    it('renders a "New" separator', () => {
        render(<UnreadDivider />);
        expect(screen.getByRole('separator', { name: 'New' }).textContent).toContain('New');
    });
});

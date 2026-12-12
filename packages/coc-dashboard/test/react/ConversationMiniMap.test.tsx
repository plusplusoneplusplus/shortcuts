/**
 * ConversationMiniMap — the hairline history rail: geometry math, visibility,
 * user-message ticks, thumb tracking and placement beside the scroll container.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import {
    ConversationMiniMap,
    computeRailGeometry,
    MIN_TURNS_TO_SHOW,
} from '../../src/react/features/chat/conversation/ConversationMiniMap';
import type { ClientConversationTurn } from '../../src/react/types/dashboard';

// ── Helpers ────────────────────────────────────────────────────────────

function makeTurns(count: number): ClientConversationTurn[] {
    return Array.from({ length: count }, (_, i) => ({
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `turn ${i}`,
        timeline: [],
        turnIndex: i,
    } as ClientConversationTurn));
}

/** Scroll container: 500px viewport over 2000px content (8px inset → 484px track). */
function createScrollContainer(): HTMLDivElement {
    const el = document.createElement('div');
    Object.defineProperties(el, {
        scrollHeight: { value: 2000, configurable: true },
        clientHeight: { value: 500, configurable: true },
        clientWidth: { value: 480, configurable: true },
        offsetLeft: { value: 0, configurable: true },
        offsetTop: { value: 40, configurable: true },
        scrollTop: { value: 0, writable: true, configurable: true },
    });
    el.getBoundingClientRect = vi.fn(() => ({
        top: 0, left: 0, right: 500, bottom: 500, width: 500, height: 500, x: 0, y: 0, toJSON() { return {}; },
    } as DOMRect));
    return el;
}

/** Turn elements 200px tall, stacked; rects follow the container's scrollTop. */
function createTurnsContainer(count: number, sc: HTMLDivElement, paged = false): HTMLDivElement {
    const el = document.createElement('div');
    for (let i = 0; i < count; i++) {
        const child = document.createElement('div');
        if (paged) child.setAttribute('data-turn-index', String(i));
        child.getBoundingClientRect = vi.fn(() => {
            const top = i * 200 - sc.scrollTop;
            return { top, left: 0, right: 500, bottom: top + 200, width: 500, height: 200, x: 0, y: top, toJSON() { return {}; } } as DOMRect;
        });
        el.appendChild(child);
    }
    return el;
}

function renderRail(turns: ClientConversationTurn[], opts: { paged?: boolean; turnsContainer?: HTMLDivElement } = {}) {
    const sc = createScrollContainer();
    const tc = opts.turnsContainer ?? createTurnsContainer(turns.length, sc, opts.paged);
    const result = render(
        <ConversationMiniMap
            turns={turns}
            scrollContainerRef={{ current: sc }}
            turnsContainerRef={{ current: tc }}
            pagingEnabled={opts.paged}
        />,
    );
    return { ...result, sc, tc };
}

beforeEach(() => {
    window.requestAnimationFrame = ((cb: FrameRequestCallback) =>
        window.setTimeout(() => cb(performance.now()), 0)) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = ((id: number) => window.clearTimeout(id)) as typeof window.cancelAnimationFrame;
});

afterEach(() => {
    vi.restoreAllMocks();
});

// ── computeRailGeometry ────────────────────────────────────────────────

describe('computeRailGeometry', () => {
    const base = { scrollHeight: 2000, clientHeight: 500, trackHeight: 400, userTurnOffsets: [] as number[] };

    it('sizes the thumb to the visible share of the content', () => {
        expect(computeRailGeometry({ ...base, scrollTop: 0 }).thumbHeight).toBe(100);
    });

    it('puts the thumb at the top and bottom of the track at the scroll extremes', () => {
        expect(computeRailGeometry({ ...base, scrollTop: 0 }).thumbTop).toBe(0);
        expect(computeRailGeometry({ ...base, scrollTop: 1500 }).thumbTop).toBe(300);
        expect(computeRailGeometry({ ...base, scrollTop: 750 }).thumbTop).toBe(150);
    });

    it('keeps a minimum thumb height for very long chats', () => {
        const g = computeRailGeometry({ ...base, scrollHeight: 100000, scrollTop: 0 });
        expect(g.thumbHeight).toBe(16);
    });

    it('fills the track when the content fits', () => {
        const g = computeRailGeometry({ ...base, scrollHeight: 300, clientHeight: 500, scrollTop: 0 });
        expect(g.thumbHeight).toBe(400);
        expect(g.thumbTop).toBe(0);
    });

    it('scales user-message offsets onto the track and clamps them', () => {
        const g = computeRailGeometry({ ...base, scrollTop: 0, userTurnOffsets: [0, 1000, 2500, -10] });
        expect(g.ticks).toEqual([0, 200, 400, 0]);
    });
});

// ── Component ──────────────────────────────────────────────────────────

describe('ConversationMiniMap', () => {
    it('renders nothing for short chats', () => {
        renderRail(makeTurns(MIN_TURNS_TO_SHOW - 1));
        expect(screen.queryByTestId('minimap-panel')).toBeNull();
    });

    it('renders for chats at the minimum length and for very long chats', () => {
        const { unmount } = renderRail(makeTurns(MIN_TURNS_TO_SHOW));
        expect(screen.getByTestId('minimap-panel')).toBeTruthy();
        unmount();
        renderRail(makeTurns(120));
        expect(screen.getByTestId('minimap-panel')).toBeTruthy();
    });

    it('draws one tick per user message at its real position', () => {
        renderRail(makeTurns(10));
        const ticks = screen.getAllByTestId('minimap-tick');
        expect(ticks).toHaveLength(5);
        // User turns at 0, 400, 800... px of 2000px content on a 484px track.
        expect(ticks.map(t => parseFloat(t.style.top))).toEqual([0, 96.8, 193.6, 290.4, 387.2]);
    });

    it('is informational only: hidden from assistive tech, no buttons', () => {
        renderRail(makeTurns(10));
        const rail = screen.getByTestId('minimap-panel');
        expect(rail.getAttribute('aria-hidden')).toBe('true');
        expect(rail.querySelector('button')).toBeNull();
    });

    it('places the rail beside the scroll container inside its vertical inset', () => {
        renderRail(makeTurns(10));
        const rail = screen.getByTestId('minimap-panel');
        expect(rail.style.top).toBe('48px');
        expect(rail.style.height).toBe('484px');
    });

    it('moves the thumb when the conversation scrolls', async () => {
        const { sc } = renderRail(makeTurns(10));
        const thumb = screen.getByTestId('minimap-thumb');
        expect(parseFloat(thumb.style.top)).toBe(0);
        await act(async () => {
            sc.scrollTop = 1500;
            sc.dispatchEvent(new Event('scroll'));
            await new Promise(r => setTimeout(r, 5));
        });
        const top = parseFloat(screen.getByTestId('minimap-thumb').style.top);
        const height = parseFloat(screen.getByTestId('minimap-thumb').style.height);
        expect(top + height).toBeCloseTo(484);
        // Ticks keep their content positions while scrolling.
        expect(parseFloat(screen.getAllByTestId('minimap-tick')[1].style.top)).toBeCloseTo(96.8);
    });

    it('in paged chats, reads turns by data-turn-index and skips pinned copies', () => {
        const turns = makeTurns(6);
        const sc = createScrollContainer();
        const tc = createTurnsContainer(6, sc, true);
        const pinned = document.createElement('div');
        pinned.setAttribute('data-pinned-section', '');
        const pinnedCopy = document.createElement('div');
        pinnedCopy.setAttribute('data-turn-index', '0');
        pinned.appendChild(pinnedCopy);
        tc.prepend(pinned);
        renderRail(turns, { paged: true, turnsContainer: tc });
        expect(screen.getAllByTestId('minimap-tick')).toHaveLength(3);
    });
});

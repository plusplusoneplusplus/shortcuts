/**
 * ConversationMiniMap — a hairline "where am I" rail at the conversation's
 * right edge.
 *
 * Purely informational (no click, drag or tooltips): a 2px track, one small
 * tick per user message placed at that message's real position in the
 * scroll content, and a thumb showing the visible part of the chat. It
 * overlays the scroll container's right padding instead of reserving a
 * column, so it costs the messages no width. It widens a little on hover.
 * Hidden for chats with fewer than MIN_TURNS_TO_SHOW turns.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ClientConversationTurn } from '../../../types/dashboard';

const MIN_TURNS_TO_SHOW = 5;
/** Vertical inset of the track inside the scroll container. */
const TRACK_INSET_PX = 8;
const THUMB_MIN_PX = 16;

export interface ConversationMiniMapProps {
    turns: ClientConversationTurn[];
    /** The scrollable conversation container. The rail is rendered as its sibling. */
    scrollContainerRef: React.RefObject<HTMLElement | null>;
    /** Container whose turn children correspond to `turns`. */
    turnsContainerRef: React.RefObject<HTMLElement | null>;
    /** Paged chats mark turns with data-turn-index and may contain pinned copies. */
    pagingEnabled?: boolean;
}

interface RailGeometry {
    /** Rail box in the shared offsetParent's coordinates. */
    top: number;
    right: number;
    height: number;
    /** Thumb, relative to the track. */
    thumbTop: number;
    thumbHeight: number;
    /** User-message ticks, relative to the track. */
    ticks: number[];
}

/** Turn elements in the turns container, one per rendered turn. */
function getTurnElements(tc: HTMLElement, pagingEnabled: boolean): HTMLElement[] {
    const nodes = pagingEnabled
        ? tc.querySelectorAll('[data-turn-index]:not([data-pinned-section] *)')
        : tc.children;
    return Array.from(nodes) as HTMLElement[];
}

/** Pure geometry: maps scroll state + user-turn content offsets onto a track. */
export function computeRailGeometry(input: {
    scrollTop: number;
    scrollHeight: number;
    clientHeight: number;
    trackHeight: number;
    userTurnOffsets: number[];
}): Pick<RailGeometry, 'thumbTop' | 'thumbHeight' | 'ticks'> {
    const { scrollTop, clientHeight, trackHeight, userTurnOffsets } = input;
    const scrollHeight = Math.max(input.scrollHeight, 1);
    const scale = trackHeight / scrollHeight;
    const thumbHeight = Math.min(trackHeight, Math.max(clientHeight * scale, THUMB_MIN_PX));
    const maxScroll = Math.max(scrollHeight - clientHeight, 1);
    const thumbTop = Math.min(1, Math.max(0, scrollTop / maxScroll)) * (trackHeight - thumbHeight);
    const ticks = userTurnOffsets.map(offset => Math.min(trackHeight, Math.max(0, offset * scale)));
    return { thumbTop, thumbHeight, ticks };
}

export function ConversationMiniMap({
    turns,
    scrollContainerRef,
    turnsContainerRef,
    pagingEnabled,
}: ConversationMiniMapProps) {
    const [geometry, setGeometry] = useState<RailGeometry | null>(null);
    const rafRef = useRef(0);
    const isVisible = turns.length >= MIN_TURNS_TO_SHOW;

    const update = useCallback(() => {
        const sc = scrollContainerRef.current;
        if (!sc) return;
        const trackHeight = Math.max(sc.clientHeight - TRACK_INSET_PX * 2, 0);
        const scTop = sc.getBoundingClientRect().top;
        const tc = turnsContainerRef.current;
        const userTurnOffsets: number[] = [];
        if (tc) {
            const elements = getTurnElements(tc, pagingEnabled === true);
            elements.forEach((el, i) => {
                const turn = turns[i];
                if (turn?.role !== 'user') return;
                userTurnOffsets.push(el.getBoundingClientRect().top - scTop + sc.scrollTop);
            });
        }
        const { thumbTop, thumbHeight, ticks } = computeRailGeometry({
            scrollTop: sc.scrollTop,
            scrollHeight: sc.scrollHeight,
            clientHeight: sc.clientHeight,
            trackHeight,
            userTurnOffsets,
        });
        // offsetParent-relative box: the rail and the scroll container are
        // siblings, so they share an offsetParent. clientWidth excludes a
        // native scrollbar, so the rail sits just inside it.
        const parentWidth = (sc.offsetParent as HTMLElement | null)?.clientWidth ?? 0;
        const right = Math.max(parentWidth - (sc.offsetLeft + sc.clientLeft + sc.clientWidth), 0);
        setGeometry({ top: sc.offsetTop + TRACK_INSET_PX, right, height: trackHeight, thumbTop, thumbHeight, ticks });
    }, [scrollContainerRef, turnsContainerRef, pagingEnabled, turns]);

    const schedule = useCallback(() => {
        if (rafRef.current) return;
        rafRef.current = window.requestAnimationFrame(() => {
            rafRef.current = 0;
            update();
        });
    }, [update]);

    useLayoutEffect(() => {
        if (isVisible) update();
    }, [isVisible, update]);

    useEffect(() => {
        const sc = scrollContainerRef.current;
        if (!isVisible || !sc) return;
        sc.addEventListener('scroll', schedule, { passive: true });
        window.addEventListener('resize', schedule);
        let ro: ResizeObserver | undefined;
        if (typeof ResizeObserver !== 'undefined') {
            ro = new ResizeObserver(schedule);
            ro.observe(sc);
            if (turnsContainerRef.current) ro.observe(turnsContainerRef.current);
        }
        return () => {
            sc.removeEventListener('scroll', schedule);
            window.removeEventListener('resize', schedule);
            ro?.disconnect();
            if (rafRef.current) {
                window.cancelAnimationFrame(rafRef.current);
                rafRef.current = 0;
            }
        };
    }, [isVisible, scrollContainerRef, turnsContainerRef, schedule]);

    if (!isVisible || !geometry || geometry.height <= 0) return null;

    return (
        <div
            className="minimap-rail"
            data-testid="minimap-panel"
            aria-hidden="true"
            style={{ top: geometry.top, right: geometry.right, height: geometry.height }}
        >
            <div className="minimap-rail-track" />
            {geometry.ticks.map((top, i) => (
                <div key={i} className="minimap-rail-tick" data-testid="minimap-tick" style={{ top }} />
            ))}
            <div
                className="minimap-rail-thumb"
                data-testid="minimap-thumb"
                style={{ top: geometry.thumbTop, height: geometry.thumbHeight }}
            />
        </div>
    );
}

export { MIN_TURNS_TO_SHOW };

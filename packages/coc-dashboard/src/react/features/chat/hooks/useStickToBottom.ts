/**
 * Keeps a chat scroller pinned to its newest message while content keeps
 * growing after the first render (PR chips, relay rows, checklist cards,
 * images, late settings rows), until the user scrolls up or an explicit
 * target (turnIndex link, search hit) takes over.
 *
 * Turn-based "scroll to bottom on new turns" effects only run when `turns`
 * change, so anything that grows afterwards left the newest reply cut off.
 * A ResizeObserver on the scroller and its direct children sees every height
 * change and snaps back to the bottom while the pin holds.
 */
import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';

interface PinState { pinned: boolean }

const pins = new WeakMap<Element, PinState>();

/** Distance (px) from the bottom that still counts as "at the bottom". */
const BOTTOM_SLACK = 2;

function gapToBottom(el: HTMLElement): number {
    return el.scrollHeight - el.scrollTop - el.clientHeight;
}

function pinFor(node: Element | null | undefined): PinState | undefined {
    for (let el: Element | null | undefined = node; el; el = el.parentElement) {
        const state = pins.get(el);
        if (state) return state;
    }
    return undefined;
}

/**
 * Stop pinning the chat scroller that contains `node` (or is `node`). Call it
 * before an explicit jump so late growth never pulls the view off the target.
 */
export function releaseBottomPin(node: Element | null | undefined): void {
    const state = pinFor(node);
    if (state) state.pinned = false;
}

/** True while the chat scroller holding `node` is still pinned to the bottom (nothing else has taken over). */
export function isBottomPinned(node: Element | null | undefined): boolean {
    return pinFor(node)?.pinned ?? false;
}

export function useStickToBottom(
    scrollRef: React.RefObject<HTMLElement | null>,
    /** Changing it (a different chat) pins again. */
    resetKey: unknown,
    /** False while the conversation has not rendered yet. */
    active: boolean,
): { pin: () => void; release: () => void; isPinned: () => boolean } {
    const state = useRef<PinState>({ pinned: true });

    useLayoutEffect(() => { state.current.pinned = true; }, [resetKey]);

    useEffect(() => {
        const sc = scrollRef.current;
        if (!sc || !active) return;
        const pin = state.current;
        pins.set(sc, pin);
        let lastTop = sc.scrollTop;
        const stick = () => {
            if (!pin.pinned || gapToBottom(sc) <= 0) return;
            sc.scrollTop = sc.scrollHeight;
            lastTop = sc.scrollTop;
        };
        const onScroll = () => {
            const top = sc.scrollTop;
            if (gapToBottom(sc) <= BOTTOM_SLACK) pin.pinned = true;
            else if (top < lastTop - 1) pin.pinned = false;
            lastTop = top;
        };
        sc.addEventListener('scroll', onScroll, { passive: true });
        let resize: ResizeObserver | null = null;
        let mutation: MutationObserver | null = null;
        if (typeof ResizeObserver !== 'undefined') {
            resize = new ResizeObserver(stick);
            resize.observe(sc);
            for (const child of Array.from(sc.children)) resize.observe(child);
            if (typeof MutationObserver !== 'undefined') {
                mutation = new MutationObserver(records => {
                    for (const record of records) {
                        for (const added of Array.from(record.addedNodes)) {
                            if (added instanceof Element) resize!.observe(added);
                        }
                    }
                });
                mutation.observe(sc, { childList: true });
            }
        }
        stick();
        return () => {
            sc.removeEventListener('scroll', onScroll);
            resize?.disconnect();
            mutation?.disconnect();
            if (pins.get(sc) === pin) pins.delete(sc);
        };
    }, [scrollRef, active, resetKey]);

    return useMemo(() => ({
        pin: () => { state.current.pinned = true; },
        release: () => { state.current.pinned = false; },
        isPinned: () => state.current.pinned,
    }), []);
}

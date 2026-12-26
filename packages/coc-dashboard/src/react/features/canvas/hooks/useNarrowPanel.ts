import { useLayoutEffect, useState, type RefObject } from 'react';

/** Below this width (px) a canvas panel stacks its title above its controls and moves Export and Share into a menu. */
export const NARROW_PANEL_PX = 520;

/**
 * Whether the element is narrower than `limit`, by its own width, not the window's, so a canvas panel beside a chat
 * counts the same as one on a phone. An element with no layout (width 0) counts as wide.
 */
export function useNarrowPanel(ref: RefObject<HTMLElement | null>, limit = NARROW_PANEL_PX): boolean {
    const [narrow, setNarrow] = useState(false);
    useLayoutEffect(() => {
        const el = ref.current;
        if (!el) return;
        const measure = () => {
            const width = el.getBoundingClientRect().width;
            setNarrow(width > 0 && width < limit);
        };
        measure();
        if (typeof ResizeObserver === 'undefined') return;
        const observer = new ResizeObserver(measure);
        observer.observe(el);
        return () => observer.disconnect();
    }, [ref, limit]);
    return narrow;
}

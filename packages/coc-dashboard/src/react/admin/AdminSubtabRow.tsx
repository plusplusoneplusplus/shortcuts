/**
 * Horizontal sub-tab strip for Admin pages (Settings sections, AI Provider
 * sections).
 *
 * The strip scrolls horizontally when its tabs don't fit, but its native
 * scrollbar is hidden to keep the underline look. Without help, a mouse user
 * then has no way to reach the overflowing tabs: a vertical wheel doesn't
 * scroll sideways and there is no bar to drag. So this component:
 *  - shows ‹ / › buttons on whichever side has hidden tabs,
 *  - turns a vertical wheel over the strip into a horizontal scroll,
 *  - keeps the active tab scrolled into view.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

export interface AdminSubtabRowProps {
    ariaLabel: string;
    testId?: string;
    /** Changes whenever the active tab changes, so it can be scrolled into view. */
    activeKey?: string;
    children: ReactNode;
}

/** Pixels of slack before an edge counts as overflowing (sub-pixel rounding). */
const EDGE_EPSILON = 2;

export function getSubtabOverflow(el: Pick<HTMLElement, 'scrollLeft' | 'scrollWidth' | 'clientWidth'>): { left: boolean; right: boolean } {
    const maxScroll = el.scrollWidth - el.clientWidth;
    if (maxScroll <= EDGE_EPSILON) {return { left: false, right: false };}
    return {
        left: el.scrollLeft > EDGE_EPSILON,
        right: el.scrollLeft < maxScroll - EDGE_EPSILON,
    };
}

export function AdminSubtabRow({ ariaLabel, testId, activeKey, children }: AdminSubtabRowProps) {
    const rowRef = useRef<HTMLElement | null>(null);
    const [overflow, setOverflow] = useState({ left: false, right: false });

    const measure = useCallback(() => {
        const row = rowRef.current;
        if (!row) {return;}
        const next = getSubtabOverflow(row);
        setOverflow(prev => (prev.left === next.left && prev.right === next.right ? prev : next));
    }, []);

    useEffect(() => {
        const row = rowRef.current;
        if (!row) {return;}
        const onWheel = (event: WheelEvent) => {
            if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) {return;}
            if (row.scrollWidth <= row.clientWidth) {return;}
            event.preventDefault();
            row.scrollLeft += event.deltaY;
        };
        row.addEventListener('scroll', measure, { passive: true });
        row.addEventListener('wheel', onWheel, { passive: false });
        const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
        observer?.observe(row);
        measure();
        return () => {
            row.removeEventListener('scroll', measure);
            row.removeEventListener('wheel', onWheel);
            observer?.disconnect();
        };
    }, [measure]);

    useLayoutEffect(() => {
        const row = rowRef.current;
        if (!row) {return;}
        const active = row.querySelector<HTMLElement>('[aria-selected="true"]');
        if (active && typeof active.scrollIntoView === 'function' && row.scrollWidth > row.clientWidth) {
            active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
        measure();
    }, [activeKey, measure]);

    const scrollByPage = (direction: -1 | 1) => {
        const row = rowRef.current;
        if (!row) {return;}
        const step = Math.max(row.clientWidth * 0.7, 120);
        if (typeof row.scrollBy === 'function') {
            row.scrollBy({ left: direction * step, behavior: 'smooth' });
        } else {
            row.scrollLeft += direction * step;
        }
    };

    return (
        <div className="ar-subtab-wrap" data-testid={testId ? `${testId}-wrap` : undefined}>
            {overflow.left && (
                <button
                    type="button"
                    className="ar-subtab-scroll ar-subtab-scroll--left"
                    aria-label="Scroll tabs left"
                    title="Scroll tabs left"
                    tabIndex={-1}
                    onClick={() => scrollByPage(-1)}
                    data-testid={testId ? `${testId}-scroll-left` : undefined}
                >
                    ‹
                </button>
            )}
            <nav
                ref={rowRef}
                className="ar-subtab-row"
                role="tablist"
                aria-label={ariaLabel}
                data-testid={testId}
            >
                {children}
            </nav>
            {overflow.right && (
                <button
                    type="button"
                    className="ar-subtab-scroll ar-subtab-scroll--right"
                    aria-label="Scroll tabs right"
                    title="Scroll tabs right"
                    tabIndex={-1}
                    onClick={() => scrollByPage(1)}
                    data-testid={testId ? `${testId}-scroll-right` : undefined}
                >
                    ›
                </button>
            )}
        </div>
    );
}

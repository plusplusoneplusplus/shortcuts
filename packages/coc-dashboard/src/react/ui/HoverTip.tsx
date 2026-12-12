/**
 * HoverTip — a small styled hover card for compact toolbar controls.
 *
 * The composer's pickers are icon-only or show a short value ("Medium",
 * "Direct"), so their details (provider name, model, what a style does) live
 * here. Unlike the native `title` tooltip it opens quickly, looks the same in
 * the browser, Electron and the macOS WKWebView shell, and can show a heading
 * plus detail lines.
 *
 * Usage: spread `hover.containerProps` on the element that wraps the trigger
 * (a wrapper still gets mouse events when the trigger button is disabled),
 * pass `hover.anchorRef` the trigger, and render `<HoverTip hover={hover} … />`.
 * The tip stays hidden while `suppressed` (e.g. the picker's menu is open).
 */

import { useCallback, useEffect, useId, useRef, useState, type FocusEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useAnchoredPanelPosition } from '../shared/useAnchoredPanelPosition';
import { cn } from './cn';

/** Hover delay before the tip opens, in ms. Short, but long enough to skip a pass-over. */
export const HOVER_TIP_DELAY_MS = 250;

export interface HoverTipState {
    open: boolean;
    id: string;
    anchorRef: RefObject<HTMLElement | null>;
    containerProps: {
        onMouseEnter: () => void;
        onMouseLeave: () => void;
        onFocus: (e: FocusEvent<HTMLElement>) => void;
        onBlur: () => void;
    };
    /** `aria-describedby` for the trigger while the tip is visible. */
    describedBy: string | undefined;
    hide: () => void;
}

function isKeyboardFocus(el: Element): boolean {
    try { return el.matches(':focus-visible'); } catch { return true; }
}

export function useHoverTip(anchorRef: RefObject<HTMLElement | null>, suppressed = false): HoverTipState {
    const [open, setOpen] = useState(false);
    const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const id = useId();

    const clear = () => { if (timer.current !== undefined) { clearTimeout(timer.current); timer.current = undefined; } };
    const hide = useCallback(() => { clear(); setOpen(false); }, []);

    useEffect(() => clear, []);
    useEffect(() => { if (suppressed) hide(); }, [suppressed, hide]);

    const visible = open && !suppressed;
    return {
        open: visible,
        id,
        anchorRef,
        describedBy: visible ? id : undefined,
        hide,
        containerProps: {
            onMouseEnter: () => {
                if (suppressed) return;
                clear();
                timer.current = setTimeout(() => setOpen(true), HOVER_TIP_DELAY_MS);
            },
            onMouseLeave: hide,
            onFocus: (e) => {
                // Keyboard focus only: a click also focuses the trigger, and the
                // tip would then cover the menu it opens.
                if (!suppressed && e.target === anchorRef.current && isKeyboardFocus(e.target)) setOpen(true);
            },
            onBlur: hide,
        },
    };
}

export interface HoverTipProps {
    hover: HoverTipState;
    /** First line, bold (e.g. "Codex"). */
    heading: ReactNode;
    /** Further detail lines, muted. Empty or falsy entries are skipped. */
    lines?: ReadonlyArray<ReactNode | null | undefined | false>;
    'data-testid'?: string;
}

export function HoverTip({ hover, heading, lines = [], ...rest }: HoverTipProps) {
    const panelRef = useRef<HTMLDivElement>(null);
    const position = useAnchoredPanelPosition({
        open: hover.open, placement: 'up', align: 'left',
        triggerRef: hover.anchorRef, panelRef,
    });
    if (!hover.open || typeof document === 'undefined') return null;
    const shown = lines.filter(Boolean);
    return createPortal(
        <div
            ref={panelRef}
            id={hover.id}
            role="tooltip"
            data-testid={rest['data-testid'] ?? 'hover-tip'}
            style={{ position: 'fixed', top: position.top, left: position.left }}
            className={cn(
                'z-[10004] pointer-events-none max-w-[280px] rounded-md px-2.5 py-1.5 shadow-lg',
                'border border-[#e0e0e0] dark:border-[#3c3c3c] bg-white dark:bg-[#252526]',
                'text-[11.5px] leading-snug text-[#5a5a5a] dark:text-[#a0a0a0]',
            )}
        >
            <div className="font-semibold text-[12px] text-[#1e1e1e] dark:text-[#e0e0e0]" data-testid="hover-tip-heading">{heading}</div>
            {shown.map((line, i) => (
                <div key={i} className="mt-0.5 break-words" data-testid="hover-tip-line">{line}</div>
            ))}
        </div>,
        document.body,
    );
}

/**
 * ComposerPopup — the shared shell of the composer's autocomplete popups
 * (`/` commands, `/model`, `#repo` and file mentions).
 *
 * The popups hold no selection state: the composer owns the highlighted index
 * and the key chain. This shell anchors the list above the input, dismisses on
 * an outside click and keeps the highlighted `[data-menu-item]` row in view.
 */

import { useEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import { cn } from '../../ui/cn';

export interface ComposerPopupProps {
    visible: boolean;
    onDismiss: () => void;
    highlightIndex: number;
    testId: string;
    /** Accessible name; set for listbox popups. */
    ariaLabel?: string;
    minWidth: number;
    maxWidth: number;
    /** Replaces the default card surface (rounded, shadow, scrolling, max-h-48). */
    className?: string;
    style?: CSSProperties;
    children: ReactNode;
}

const SURFACE = cn(
    'absolute z-[10000] py-0.5 rounded-md shadow-lg overflow-y-auto',
    'bg-white dark:bg-[#252526] border border-[#e0e0e0] dark:border-[#3c3c3c]',
    'max-h-48',
);

export function ComposerPopup({
    visible,
    onDismiss,
    highlightIndex,
    testId,
    ariaLabel,
    minWidth,
    maxWidth,
    className,
    style,
    children,
}: ComposerPopupProps) {
    const menuRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (!visible) return;
        const handler = (e: MouseEvent) => {
            if (menuRef.current && !menuRef.current.contains(e.target as Node)) onDismiss();
        };
        document.addEventListener('mousedown', handler);
        return () => document.removeEventListener('mousedown', handler);
    }, [visible, onDismiss]);

    useEffect(() => {
        if (!visible || !menuRef.current) return;
        const items = menuRef.current.querySelectorAll('[data-menu-item]');
        (items[highlightIndex] as HTMLElement | undefined)?.scrollIntoView({ block: 'nearest' });
    }, [highlightIndex, visible]);

    return (
        <div
            ref={menuRef}
            className={className ?? SURFACE}
            style={{ bottom: '100%', marginBottom: '4px', left: 0, minWidth, maxWidth, ...style }}
            role={ariaLabel ? 'listbox' : undefined}
            aria-label={ariaLabel}
            data-testid={testId}
        >
            {children}
        </div>
    );
}

/** Row classes shared by the compact listbox popups. */
export function popupRowClass(highlighted: boolean, extra?: string): string {
    return cn(
        'w-full flex items-center gap-1.5 px-2 py-1.5 text-left text-[12px] cursor-pointer transition-colors min-w-0',
        highlighted
            ? 'bg-[#f3f3f3] dark:bg-[#2a2d2e] text-[#1e1e1e] dark:text-[#cccccc]'
            : 'text-[#1e1e1e] dark:text-[#cccccc] hover:bg-[#f3f3f3] dark:hover:bg-[#2a2d2e]',
        extra,
    );
}

/** 11px outline glyph used as the leading row icon. */
export function PopupGlyph({ className, children }: { className?: string; children: ReactNode }) {
    return (
        <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true" className={cn('shrink-0', className)}>
            {children}
        </svg>
    );
}

/** Secondary text after a row's label. */
export const POPUP_HINT = 'text-[10px] text-[#848484] dark:text-[#999]';

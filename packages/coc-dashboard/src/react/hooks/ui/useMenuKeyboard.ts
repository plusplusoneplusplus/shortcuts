import { useEffect, type RefObject } from 'react';

const DEFAULT_ITEMS = 'button:not(:disabled), select:not(:disabled)';

/** Moves focus into an open menu and lets Arrow Up/Down (wrapping), Home and End move through its items. */
export function useMenuKeyboard(
    open: boolean,
    menuRef: RefObject<HTMLElement | null>,
    itemSelector: string = DEFAULT_ITEMS,
): void {
    useEffect(() => {
        if (!open) return;
        const items = () => Array.from(menuRef.current?.querySelectorAll<HTMLElement>(itemSelector) ?? []);
        items()[0]?.focus();
        const onKey = (e: KeyboardEvent) => {
            if (e.metaKey || e.ctrlKey || e.altKey) return;
            const els = items();
            if (els.length === 0) return;
            const at = els.indexOf(document.activeElement as HTMLElement);
            let next: number;
            if (e.key === 'ArrowDown') next = (at + 1) % els.length;
            else if (e.key === 'ArrowUp') next = (at - 1 + els.length) % els.length;
            else if (e.key === 'Home') next = 0;
            else if (e.key === 'End') next = els.length - 1;
            else return;
            e.preventDefault();
            els[next].focus();
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [open]);
}

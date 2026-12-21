import { useEffect, useRef, type RefObject } from 'react';

export interface DismissOptions {
    /** Selector of pop-ups that belong to this one but render elsewhere (a portaled submenu or dialog): a press there keeps it open. */
    keepOpenFor?: string;
    /** Focused after Escape closes the pop-up, normally its trigger. */
    returnFocusTo?: RefObject<HTMLElement | null>;
    /** False when the pop-up handles Escape itself. */
    escape?: boolean;
}

/**
 * Closes an open menu or popover on a press outside it or on Escape.
 *
 * `inside` lists the elements that count as part of it: the panel and, when the
 * trigger toggles the panel itself, the trigger.
 */
export function useDismiss(
    open: boolean,
    inside: readonly RefObject<Element | null>[],
    onDismiss: (by: 'press' | 'escape') => void,
    options: DismissOptions = {},
): void {
    const latest = useRef({ inside, onDismiss, options });
    latest.current = { inside, onDismiss, options };

    useEffect(() => {
        if (!open) return;
        const onPress = (event: MouseEvent | TouchEvent) => {
            const { inside, onDismiss, options } = latest.current;
            const target = event.target;
            if (!(target instanceof Node)) return;
            const mounted = inside.map(ref => ref.current).filter(element => element !== null);
            if (mounted.length === 0 || mounted.some(element => element.contains(target))) return;
            if (options.keepOpenFor && target instanceof Element && target.closest(options.keepOpenFor)) return;
            onDismiss('press');
        };
        const onKeyDown = (event: KeyboardEvent) => {
            const { onDismiss, options } = latest.current;
            if (event.key !== 'Escape' || options.escape === false) return;
            event.preventDefault();
            onDismiss('escape');
            options.returnFocusTo?.current?.focus();
        };
        document.addEventListener('mousedown', onPress);
        document.addEventListener('touchstart', onPress);
        document.addEventListener('keydown', onKeyDown);
        return () => {
            document.removeEventListener('mousedown', onPress);
            document.removeEventListener('touchstart', onPress);
            document.removeEventListener('keydown', onKeyDown);
        };
    }, [open]);
}

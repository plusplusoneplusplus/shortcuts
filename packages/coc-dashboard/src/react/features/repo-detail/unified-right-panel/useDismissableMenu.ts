/**
 * useDismissableMenu — open state for a popup menu that closes on an outside
 * mousedown or Escape. Escape and `closeMenu` hand focus back to whatever
 * opened it, so a keyboard user is never dropped at the top of the document.
 */

import { useCallback, useRef, useState } from 'react';
import { useDismiss } from '../../../hooks/ui/useDismiss';

export function useDismissableMenu() {
    const [menuOpen, setMenuOpen] = useState(false);
    const menuRef = useRef<HTMLDivElement | null>(null);
    const menuTriggerRef = useRef<HTMLElement | null>(null);
    const closeMenu = useCallback(() => {
        setMenuOpen(false);
        menuTriggerRef.current?.focus?.();
    }, []);
    useDismiss(menuOpen, [menuRef], () => setMenuOpen(false), { returnFocusTo: menuTriggerRef });
    return { menuOpen, setMenuOpen, menuRef, menuTriggerRef, closeMenu };
}

import { useEffect, type RefObject } from 'react';

/** Also handles clicking New chat while its composer is already mounted. */
export const NEW_CHAT_FOCUS_EVENT = 'coc-focus-new-chat';
export function requestNewChatFocus(): void {
    window.dispatchEvent(new Event(NEW_CHAT_FOCUS_EVENT));
}

/** Focus an initial message editor on entry and explicit New chat clicks. */
export function useNewChatFocus(ref: RefObject<{ focus(): void }>, enabled = true): void {
    useEffect(() => {
        if (!enabled) return;
        const focus = () => {
            if (window.innerWidth >= 768) ref.current?.focus();
        };
        focus();
        window.addEventListener(NEW_CHAT_FOCUS_EVENT, focus);
        return () => window.removeEventListener(NEW_CHAT_FOCUS_EVENT, focus);
    }, [ref, enabled]);
}

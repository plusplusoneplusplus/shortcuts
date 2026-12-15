/** Also handles clicking New chat while its composer is already mounted. */
export const NEW_CHAT_FOCUS_EVENT = 'coc-focus-new-chat';
export function requestNewChatFocus(): void {
    window.dispatchEvent(new Event(NEW_CHAT_FOCUS_EVENT));
}

/**
 * Lets a host view add rows to the chat header's ⋯ menu without the chat
 * feature knowing about it (the Projects look adds "Move to project…").
 */

import { createContext, useContext, type ReactNode } from 'react';
import type { OverflowMenuItem } from './ChatHeaderOverflowMenu';

export type ChatHeaderExtraActions = (taskId: string) => OverflowMenuItem[];

const ChatHeaderExtraActionsContext = createContext<ChatHeaderExtraActions | null>(null);

export function ChatHeaderExtraActionsProvider({ actions, children }: { actions: ChatHeaderExtraActions | null; children: ReactNode }) {
    return <ChatHeaderExtraActionsContext.Provider value={actions}>{children}</ChatHeaderExtraActionsContext.Provider>;
}

export function useChatHeaderExtraActions(): ChatHeaderExtraActions | null {
    return useContext(ChatHeaderExtraActionsContext);
}

/** Puts the host's rows at the end of the conversation group. */
export function withExtraActions(items: OverflowMenuItem[], extra: readonly OverflowMenuItem[]): OverflowMenuItem[] {
    if (extra.length === 0) return items;
    const rows = extra.map(item => ({ ...item, group: 'conversation' }));
    const at = items.findIndex(item => item.group !== 'conversation');
    return at === -1 ? [...items, ...rows] : [...items.slice(0, at), ...rows, ...items.slice(at)];
}

const ChatHeaderAccessoryContext = createContext<ReactNode>(null);

/** Lets a host view put a small badge after the chat title (the Projects look shows where the chat runs). */
export function ChatHeaderAccessoryProvider({ accessory, children }: { accessory: ReactNode; children: ReactNode }) {
    return <ChatHeaderAccessoryContext.Provider value={accessory}>{children}</ChatHeaderAccessoryContext.Provider>;
}

export function useChatHeaderAccessory(): ReactNode {
    return useContext(ChatHeaderAccessoryContext);
}

/**
 * chatAutomationChats — which process a hosted chat runs as, so the panel can
 * show that chat's Automation tab.
 *
 * The panel knows only the selected chat id; the chat knows its process and
 * owning workspace. A mounted, hosted `ChatDetail` publishes them here keyed
 * by `(panel scope, chat id)`, the same shape `sentinelTodoChats` uses, and
 * withdraws them on chat switch or unmount.
 */

import { useCallback, useSyncExternalStore } from 'react';

/** What a hosted chat publishes: its owner without a route, its process, and whether it is a Sentinel. */
export interface ChatAutomationChat {
    ownerWorkspaceId: string;
    processId: string;
    sentinel: boolean;
}

const entries = new Map<string, ChatAutomationChat>();
const listeners = new Map<string, Set<() => void>>();

function entryKey(scopeWorkspaceId: string, chatId: string): string {
    return `${scopeWorkspaceId}\n${chatId}`;
}

function notify(key: string): void {
    listeners.get(key)?.forEach(listener => listener());
}

export function publishChatAutomationChat(scopeWorkspaceId: string, chatId: string, chat: ChatAutomationChat): void {
    const key = entryKey(scopeWorkspaceId, chatId);
    const current = entries.get(key);
    if (current && current.ownerWorkspaceId === chat.ownerWorkspaceId && current.processId === chat.processId
        && current.sentinel === chat.sentinel) return;
    entries.set(key, { ownerWorkspaceId: chat.ownerWorkspaceId, processId: chat.processId, sentinel: chat.sentinel });
    notify(key);
}

export function withdrawChatAutomationChat(scopeWorkspaceId: string, chatId: string): void {
    const key = entryKey(scopeWorkspaceId, chatId);
    if (entries.delete(key)) notify(key);
}

export function getChatAutomationChat(scopeWorkspaceId: string, chatId: string | null): ChatAutomationChat | null {
    return chatId === null ? null : entries.get(entryKey(scopeWorkspaceId, chatId)) ?? null;
}

/** Test helper: forget every published chat. */
export function clearChatAutomationChats(): void {
    const keys = [...entries.keys()];
    entries.clear();
    keys.forEach(notify);
}

export function useChatAutomationChat(scopeWorkspaceId: string, chatId: string | null): ChatAutomationChat | null {
    const key = chatId === null ? null : entryKey(scopeWorkspaceId, chatId);
    const subscribe = useCallback((listener: () => void) => {
        if (key === null) return () => {};
        let set = listeners.get(key);
        if (!set) listeners.set(key, set = new Set());
        set.add(listener);
        return () => {
            set!.delete(listener);
            if (set!.size === 0) listeners.delete(key);
        };
    }, [key]);
    const getSnapshot = () => getChatAutomationChat(scopeWorkspaceId, chatId);
    return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

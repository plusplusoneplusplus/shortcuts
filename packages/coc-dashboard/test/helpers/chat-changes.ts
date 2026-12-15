/** Test double behind test/shims/chat-changes.ts. */
import type { ChatChange } from '../../src/react/api/chatChanges';
import { serverKeyOf } from './server-changes';

type Listener = ((change: ChatChange) => void) & { server: string };

export const chatChangesFake = {
    listeners: new Set<Listener>(),
    subscribe(client: unknown, listener: (change: ChatChange) => void): () => void {
        const own: Listener = Object.assign((change: ChatChange) => listener(change), { server: serverKeyOf(client) });
        this.listeners.add(own);
        return () => { this.listeners.delete(own); };
    },
    reset(): void { this.listeners.clear(); },
};

/**
 * Hand a chat change to every subscriber, or only to those of `server` (a
 * baseUrl, '' = this server) when given: a summary (`process`), or a removal
 * when `process` is null.
 */
export function emitChatChange(process: { id: string } & Record<string, unknown> | { id: string; removed: true }, server?: string): void {
    const change = ('removed' in process && process.removed === true
        ? { id: process.id, removed: true }
        : { id: process.id, process }) as ChatChange;
    for (const listener of [...chatChangesFake.listeners]) {
        if (server === undefined || listener.server === server) listener(change);
    }
}

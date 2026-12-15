/** Test double behind test/shims/server-changes.ts. */
type ChangeListener = ((workspaceIds: string[], ids: string[]) => void) & { server?: string };
type ConnectListener = ((reconnect: boolean) => void) & { server?: string };

export const serverChangesFake = {
    live: false,
    listeners: new Map<string, Set<ChangeListener>>(),
    connectListeners: new Set<ConnectListener>(),
    subscribe(topic: string, listener: (workspaceIds: string[], ids: string[]) => void, server = ''): () => void {
        let set = this.listeners.get(topic);
        if (!set) { set = new Set(); this.listeners.set(topic, set); }
        const own: ChangeListener = Object.assign((workspaceIds: string[], ids: string[]) => listener(workspaceIds, ids), { server });
        set.add(own);
        return () => { set!.delete(own); };
    },
    subscribeConnected(listener: (reconnect: boolean) => void, server = ''): () => void {
        const own: ConnectListener = Object.assign((reconnect: boolean) => listener(reconnect), { server });
        this.connectListeners.add(own);
        return () => { this.connectListeners.delete(own); };
    },
    reset(): void {
        this.live = false;
        this.listeners.clear();
        this.connectListeners.clear();
    },
};

/** The server key a subscriber is filed under: its client's `options.baseUrl` ('' = this server). */
export function serverKeyOf(client: unknown): string {
    return (client as { options?: { baseUrl?: string } } | undefined)?.options?.baseUrl ?? '';
}

/**
 * Fire a server change signal for `topic` (in `workspaceIds`, naming `ids`;
 * none = any) on every subscriber, or only on those of `server` (a baseUrl,
 * '' = this server) when given.
 */
export function emitServerChange(topic: string, workspaceIds: string[] = [], ids: string[] = [], server?: string): void {
    for (const listener of [...(serverChangesFake.listeners.get(topic) ?? [])]) {
        if (server === undefined || listener.server === server) listener(workspaceIds, ids);
    }
}

/** Tell subscribers the change stream (re)connected: all, or only those of `server` when given. */
export function emitServerConnected(server?: string, reconnect = true): void {
    for (const listener of [...serverChangesFake.connectListeners]) {
        if (server === undefined || listener.server === server) listener(reconnect);
    }
}

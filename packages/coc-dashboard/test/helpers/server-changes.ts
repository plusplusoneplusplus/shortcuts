/** Test double behind test/shims/server-changes.ts. */
export const serverChangesFake = {
    live: false,
    listeners: new Map<string, Set<(workspaceIds: string[]) => void>>(),
    subscribe(topic: string, listener: (workspaceIds: string[]) => void): () => void {
        let set = this.listeners.get(topic);
        if (!set) { set = new Set(); this.listeners.set(topic, set); }
        set.add(listener);
        return () => { set!.delete(listener); };
    },
    reset(): void {
        this.live = false;
        this.listeners.clear();
    },
};

/** Fire a server change signal for `topic` (in `workspaceIds`; none = any) on every subscribed list. */
export function emitServerChange(topic: 'chats' | 'projects' | 'sandboxes' | 'servers', workspaceIds: string[] = []): void {
    for (const listener of [...(serverChangesFake.listeners.get(topic) ?? [])]) listener(workspaceIds);
}

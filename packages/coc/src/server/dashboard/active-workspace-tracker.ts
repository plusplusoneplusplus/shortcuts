/** Which repos the open pages show, as `coc-server` says (`rust/server/src/services/open_repos.rs`). */
export class ActiveWorkspaceTracker {
    private ids: readonly string[] = [];
    private readonly listeners = new Set<(ids: readonly string[]) => void>();

    set(ids: readonly string[]): void {
        if (ids.length === this.ids.length && ids.every((id, index) => id === this.ids[index])) {return;}
        this.ids = ids;
        for (const listener of this.listeners) {listener(ids);}
    }

    get(): readonly string[] {
        return this.ids;
    }

    onChange(listener: (ids: readonly string[]) => void): () => void {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }
}

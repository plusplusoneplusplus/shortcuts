/**
 * repoMentionRecents — which remote repos were picked in the composer's `#`
 * picker, and when. Stored in localStorage so the picker can list the repos
 * picked most recently first. Keyed by the row's `remote:<serverId>:<id>`
 * clone key, so renaming a server keeps its history.
 */

export const REPO_MENTION_RECENTS_KEY = 'coc.repoMention.recent.v1';
/** Entries kept in storage. */
export const REPO_MENTION_RECENTS_CAP = 50;
/** Window event fired after a pick is recorded, so open pickers re-sort. */
export const REPO_MENTION_RECENTS_EVENT = 'coc:repo-mention-recents';

export interface RepoMentionRecentEntry {
    /** The picked row's `workspaceId` (a remote clone key). */
    id: string;
    /** Epoch ms of the pick. */
    at: number;
}

function storage(): Storage | null {
    try { return typeof window !== 'undefined' ? window.localStorage : null; } catch { return null; }
}

export function loadRepoMentionRecents(): RepoMentionRecentEntry[] {
    const store = storage();
    if (!store) return [];
    try {
        const parsed: unknown = JSON.parse(store.getItem(REPO_MENTION_RECENTS_KEY) ?? '[]');
        if (!Array.isArray(parsed)) return [];
        return parsed.filter((e): e is RepoMentionRecentEntry =>
            !!e && typeof e.id === 'string' && !!e.id && typeof e.at === 'number' && Number.isFinite(e.at));
    } catch {
        return [];
    }
}

/** Pure: put `id` at the front of `entries`, dropping its older copy and anything past the cap. */
export function addRepoMentionRecent(
    entries: readonly RepoMentionRecentEntry[],
    id: string,
    at: number,
    cap = REPO_MENTION_RECENTS_CAP,
): RepoMentionRecentEntry[] {
    if (!id) return [...entries];
    return [{ id, at }, ...entries.filter(e => e.id !== id)].slice(0, cap);
}

/** Last pick time per id. */
export function repoMentionRecentMap(entries: readonly RepoMentionRecentEntry[]): Map<string, number> {
    const map = new Map<string, number>();
    for (const e of entries) {
        if ((map.get(e.id) ?? -Infinity) < e.at) map.set(e.id, e.at);
    }
    return map;
}

export function recordRepoMentionPick(id: string, at = Date.now()): void {
    const store = storage();
    if (!store || !id) return;
    try {
        store.setItem(REPO_MENTION_RECENTS_KEY, JSON.stringify(addRepoMentionRecent(loadRepoMentionRecents(), id, at)));
    } catch { /* storage full or blocked: history is best effort */ }
    try { window.dispatchEvent(new Event(REPO_MENTION_RECENTS_EVENT)); } catch { /* no window */ }
}

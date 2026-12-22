/**
 * quickSwitcherRecents — the "recently used" list behind the Ctrl/Cmd+K quick switcher. Every hash the dashboard
 * visits is recorded in localStorage with a timestamp; the switcher maps each entry to the item whose hash is its
 * longest prefix, so `#repos/x/git` counts as using workspace `x` and `#repos/x/chats/y` counts as using chat `y`
 * (not workspace `x`).
 */

import { parseRepoGroupChatDeepLink } from '../dashboardRoutes';
import { repoHashBase } from '../routePath';
import { tr } from '../../../i18n';

export const QUICK_SWITCHER_RECENTS_KEY = 'coc.quickSwitcher.recent.v1';
/** Entries kept in storage. */
export const QUICK_SWITCHER_RECENTS_CAP = 50;

export interface QuickSwitcherRecentEntry {
    hash: string;
    /** Epoch ms of the visit. */
    at: number;
}

function storage(): Storage | null {
    try { return typeof window !== 'undefined' ? window.localStorage : null; } catch { return null; }
}

/**
 * Canonical form of a visited hash: no query string or trailing slash, and the other routes that open a chat
 * (`/activity/<id>`, a project's `/chats/member/<owner>/<id>`) rewritten to the owner's `/chats/<id>` route that
 * switcher items use. Empty or bare `#` hashes are not visits.
 */
export function normalizeRecentHash(hash: string): string | null {
    let h = (hash || '').split('?')[0].replace(/\/+$/, '');
    if (!h.startsWith('#') || h.length < 2) return null;
    const member = parseRepoGroupChatDeepLink(h);
    if (member) return repoHashBase(member.ownerSelectionId) + '/chats/' + encodeURIComponent(member.processId);
    h = h.replace(/^(#repos\/[^/]+)\/activity\//, '$1/chats/');
    return h;
}

export function loadQuickSwitcherRecents(): QuickSwitcherRecentEntry[] {
    const store = storage();
    if (!store) return [];
    try {
        const parsed: unknown = JSON.parse(store.getItem(QUICK_SWITCHER_RECENTS_KEY) ?? '[]');
        if (!Array.isArray(parsed)) return [];
        return parsed.filter((e): e is QuickSwitcherRecentEntry =>
            !!e && typeof e.hash === 'string' && typeof e.at === 'number' && Number.isFinite(e.at));
    } catch {
        return [];
    }
}

/** Pure: put `hash` at the front of `entries`, dropping its older copy and anything past the cap. */
export function addRecent(entries: readonly QuickSwitcherRecentEntry[], hash: string, at: number, cap = QUICK_SWITCHER_RECENTS_CAP): QuickSwitcherRecentEntry[] {
    const h = normalizeRecentHash(hash);
    if (!h) return [...entries];
    return [{ hash: h, at }, ...entries.filter(e => e.hash !== h)].slice(0, cap);
}

export function recordQuickSwitcherVisit(hash: string, at = Date.now()): void {
    const store = storage();
    if (!store) return;
    try {
        store.setItem(QUICK_SWITCHER_RECENTS_KEY, JSON.stringify(addRecent(loadQuickSwitcherRecents(), hash, at)));
    } catch { /* storage full or blocked: recents are best effort */ }
}

/**
 * Hashes that only count as used on an exact visit. `#repos/<id>/...` is a workspace route, so it must not credit the
 * Repos page when that workspace is gone.
 */
export const EXACT_ONLY_HASHES: ReadonlySet<string> = new Set(['#repos']);

/** True when `visited` is `itemHash` itself or a sub-route of it. */
function coversHash(itemHash: string, visited: string): boolean {
    return visited === itemHash || visited.startsWith(itemHash + '/');
}

/**
 * Map recents onto item hashes: returns item hash -> last-used epoch ms. Each
 * entry goes to the longest matching item hash only.
 */
export function resolveLastUsed(
    itemHashes: Iterable<string>,
    entries: readonly QuickSwitcherRecentEntry[],
    exactOnly: ReadonlySet<string> = EXACT_ONLY_HASHES,
): Map<string, number> {
    const hashes = [...new Set(itemHashes)].sort((a, b) => b.length - a.length);
    const out = new Map<string, number>();
    for (const entry of entries) {
        const match = hashes.find(h => exactOnly.has(h) ? h === entry.hash : coversHash(h, entry.hash));
        if (!match) continue;
        if ((out.get(match) ?? -Infinity) < entry.at) out.set(match, entry.at);
    }
    return out;
}

/** Short relative time: "just now", "5m ago", "3h ago", "yesterday", "4d ago", "3w ago". */
export function formatLastUsed(at: number, now = Date.now()): string {
    const s = Math.max(0, Math.round((now - at) / 1000));
    if (s < 60) return tr('layout.justNow');
    const m = Math.floor(s / 60);
    if (m < 60) return tr('layout.mMAgo', { m });
    const h = Math.floor(m / 60);
    if (h < 24) return tr('layout.hHAgo', { h });
    const d = Math.floor(h / 24);
    if (d === 1) return 'yesterday';
    if (d < 14) return tr('layout.dDAgo', { d });
    return tr('layout.dWAgo', { d: Math.floor(d / 7) });
}

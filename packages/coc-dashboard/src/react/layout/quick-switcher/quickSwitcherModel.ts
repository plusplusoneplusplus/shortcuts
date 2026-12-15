/**
 * quickSwitcherModel — pure item building and ranking for the Ctrl/Cmd+K
 * quick switcher. No React, no fetches: the component feeds it the visible
 * workspaces (from the dashboard topology) and recent chats (from the local
 * server), and gets back ranked items with the hash each one opens.
 */

import { chatDisplayTitle } from '@plusplusoneplusplus/coc-shared/chat/visible-prompt-text';
import { repoHashBase } from '../routePath';
import { resolveLastUsed, type QuickSwitcherRecentEntry } from './quickSwitcherRecents';

export type QuickSwitcherItemKind = 'workspace' | 'chat' | 'page';

export interface QuickSwitcherItem {
    /** Unique across kinds, e.g. `workspace:<selectionId>`. */
    key: string;
    kind: QuickSwitcherItemKind;
    label: string;
    /** Overrides the kind column, e.g. `Project` for a repo group. */
    kindLabel?: string;
    /** Secondary line, e.g. `shortcuts · MBP` for a chat. Also searched. */
    detail?: string;
    /** Location hash the item navigates to. */
    hash: string;
    /** Recency for chats (epoch ms); used to break ties and order the empty query. */
    recency?: number;
    /** When the user last opened this item (epoch ms), from the recents list. */
    lastUsed?: number;
    attention?: string;
    snippet?: string;
}

export interface QuickSwitcherResult {
    item: QuickSwitcherItem;
    /** Section header the row sits under; set for the empty query only. */
    section?: string;
}

export interface QuickSwitcherWorkspaceInput {
    selectionId: string;
    workspaceId: string;
    label: string;
    serverLabel: string;
    serverKind: string;
    online: boolean;
    type?: 'repo' | 'group';
}

export interface QuickSwitcherBuildOptions {
    /** Name of the machine this dashboard's server runs on; defaults to `This machine`. */
    localMachine?: string;
    projectsShell?: boolean;
    /** Local project workspace id → that project's own chat id (its orchestrator). */
    projectChats?: ReadonlyMap<string, string>;
}

export interface QuickSwitcherChatInput {
    id: string;
    workspaceId: string;
    title?: string;
    customTitle?: string;
    promptPreview?: string;
    lastEventAt?: string | number;
    activityAt?: string | number;
    parentProcessId?: string;
    archived?: boolean;
    pendingAskUserCount?: number;
    status?: string;
    startTime?: string;
}

export const QUICK_SWITCHER_PAGES: readonly { id: string; label: string; detail: string }[] = [
    { id: 'repos', label: 'Repos', detail: 'All workspaces' },
    { id: 'admin', label: 'Settings', detail: 'Dashboard page' },
    { id: 'skills', label: 'Skills', detail: 'Dashboard page' },
    { id: 'logs', label: 'Logs', detail: 'Dashboard page' },
    { id: 'stats', label: 'Stats', detail: 'Dashboard page' },
    { id: 'servers', label: 'Servers', detail: 'Dashboard page' },
    { id: 'dreams-admin', label: 'Dreams', detail: 'Dashboard page' },
];

/** Max items shown for one query. */
export const QUICK_SWITCHER_LIMIT = 50;
/** Max rows in the empty query's Recent section. */
export const QUICK_SWITCHER_RECENT_LIMIT = 8;
/** Largest score bonus for a just-used item while typing; it fades by half every day. */
export const QUICK_SWITCHER_RECENT_BOOST = 150;
const DAY_MS = 24 * 60 * 60 * 1000;

const joinDetail = (...parts: (string | undefined | false)[]) => parts.filter(Boolean).join(' · ');

function toMs(value: string | number | undefined): number | undefined {
    if (value === undefined || value === null || value === '') return undefined;
    const ms = typeof value === 'number' ? value : Date.parse(value);
    return Number.isFinite(ms) ? ms : undefined;
}

/** Hash that opens a chat in its workspace. */
export function chatHash(workspaceId: string, processId: string): string {
    return repoHashBase(workspaceId) + '/chats/' + encodeURIComponent(processId);
}

/**
 * A project's own chat shows as the project: its name, `Project chat` below,
 * and (in the Projects look) it opens the project page, where that chat lives.
 * Other chats come back unchanged.
 */
export function asProjectChat(
    item: QuickSwitcherItem,
    workspaceId: string,
    projectChats: ReadonlyMap<string, string> | undefined,
    projectName: string | undefined,
    projectsShell: boolean | undefined,
): QuickSwitcherItem {
    if (!projectChats || projectChats.get(workspaceId) !== item.key.slice('chat:'.length)) return item;
    return {
        ...item,
        label: projectName || item.label,
        detail: 'Project chat',
        ...(projectsShell ? { hash: repoHashBase(workspaceId) + '/project' } : {}),
    };
}

export function buildQuickSwitcherItems(
    workspaces: readonly QuickSwitcherWorkspaceInput[],
    chats: readonly QuickSwitcherChatInput[],
    options: QuickSwitcherBuildOptions = {},
): QuickSwitcherItem[] {
    const localMachine = options.localMachine?.trim() || 'This machine';
    const items: QuickSwitcherItem[] = [];
    const seen = new Set<string>();
    const add = (item: QuickSwitcherItem) => {
        if (seen.has(item.key)) return;
        seen.add(item.key);
        items.push(item);
    };
    const localNames = new Map<string, string>();
    for (const ws of workspaces) {
        if (!ws.selectionId) continue;
        if (ws.serverKind === 'local') localNames.set(ws.workspaceId, ws.label);
        const machine = ws.serverKind === 'local' ? localMachine : (ws.serverLabel || 'Remote server');
        add({
            key: `workspace:${ws.selectionId}`,
            kind: 'workspace',
            ...(ws.type === 'group' ? { kindLabel: 'Project' } : {}),
            label: ws.label || ws.workspaceId,
            detail: joinDetail(machine, ws.serverKind !== 'local' && 'remote', !ws.online && 'offline'),
            hash: repoHashBase(ws.selectionId),
        });
    }
    for (const chat of chats) {
        if (!chat || !chat.id || !chat.workspaceId || chat.archived || chat.parentProcessId) continue;
        const label = chatDisplayTitle(chat) || 'Untitled chat';
        add(asProjectChat({
            key: `chat:${chat.id}`,
            kind: 'chat',
            label,
            detail: joinDetail(localNames.get(chat.workspaceId), localMachine),
            hash: chatHash(chat.workspaceId, chat.id),
            recency: toMs(chat.activityAt) ?? toMs(chat.lastEventAt) ?? toMs(chat.startTime),
            attention: (chat.pendingAskUserCount ?? 0) > 0 ? 'Waiting for your answer'
                : chat.status === 'failed' ? 'Failed' : undefined,
        }, chat.workspaceId, options.projectChats, localNames.get(chat.workspaceId), options.projectsShell));
    }
    const pages = options.projectsShell ? [
        { id: 'repos/global-workspace-00/chats', label: 'New chat', detail: 'Start a global chat' },
        { id: 'projects', label: 'Projects', detail: 'Browse projects' },
        { id: 'inbox', label: 'Inbox', detail: 'Threads that need you' },
        { id: 'artifacts', label: 'Artifacts', detail: 'Browse saved artifacts' },
        { id: 'scheduled', label: 'Scheduled', detail: 'Manage scheduled tasks' },
        { id: 'admin', label: 'Settings', detail: 'Open settings' },
    ] : QUICK_SWITCHER_PAGES;
    for (const page of pages) {
        add({ key: `page:${page.id}`, kind: 'page', label: page.label, detail: page.detail, hash: '#' + page.id });
    }
    return items;
}

/** Copy `items` with `lastUsed` set from the recents list. */
export function applyQuickSwitcherRecents(items: readonly QuickSwitcherItem[], entries: readonly QuickSwitcherRecentEntry[]): QuickSwitcherItem[] {
    const lastUsed = resolveLastUsed(items.map(i => i.hash), entries);
    return items.map(item => {
        const at = lastUsed.get(item.hash);
        return at === undefined ? item : { ...item, lastUsed: at };
    });
}

/** Typing bonus for a recently used item: full at use, halving every day. */
export function recentBoost(lastUsed: number | undefined, now: number): number {
    if (lastUsed === undefined) return 0;
    const age = Math.max(0, now - lastUsed);
    return QUICK_SWITCHER_RECENT_BOOST * Math.pow(0.5, age / DAY_MS);
}

/**
 * Score how well `query` matches `text`. Higher is better; `null` = no match.
 * Prefix > word start > substring > in-order subsequence.
 */
export function scoreMatch(query: string, text: string): number | null {
    const q = query.trim().toLowerCase();
    if (!q) return 0;
    const t = text.toLowerCase();
    if (t === q) return 1000;
    if (t.startsWith(q)) return 800 - Math.min(t.length, 200);
    const idx = t.indexOf(q);
    if (idx >= 0) {
        const wordStart = idx === 0 || /[\s\-_/.:]/.test(t[idx - 1]);
        return (wordStart ? 600 : 400) - Math.min(idx, 200);
    }
    // Subsequence: every query char appears in order. Penalise gaps.
    let ti = 0;
    let gaps = 0;
    for (const ch of q) {
        if (ch === ' ') continue;
        const found = t.indexOf(ch, ti);
        if (found < 0) return null;
        gaps += found - ti;
        ti = found + 1;
    }
    return Math.max(1, 200 - gaps);
}

const KIND_ORDER: Record<QuickSwitcherItemKind, number> = { workspace: 0, chat: 1, page: 2 };

/**
 * Filter and rank items for a query.
 *
 * Empty query: attention, recent visits/chats, actions, then remaining
 * workspaces, without duplicates. Typing: match quality first, plus a small fading
 * bonus for recently used items so they win near ties.
 */
export function rankQuickSwitcherItems(
    items: readonly QuickSwitcherItem[],
    query: string,
    limit = QUICK_SWITCHER_LIMIT,
    now = Date.now(),
): QuickSwitcherResult[] {
    const q = query.trim();
    if (!q) {
        const attention = items.filter(item => item.attention && (item.attention !== 'Failed' || now - (item.recency ?? 0) < 86400000))
            .sort((a, b) => (b.recency ?? 0) - (a.recency ?? 0)).slice(0, 6);
        const used = new Set(attention.map(item => item.key));
        const recent = items.filter(item => !used.has(item.key) && (item.lastUsed !== undefined || item.kind === 'chat'))
            .sort((a, b) => (b.lastUsed ?? b.recency ?? 0) - (a.lastUsed ?? a.recency ?? 0)).slice(0, QUICK_SWITCHER_RECENT_LIMIT);
        recent.forEach(item => used.add(item.key));
        const actions = items.filter(item => !used.has(item.key) && item.kind === 'page');
        actions.forEach(item => used.add(item.key));
        return [
            ...attention.map(item => ({ item, section: 'Needs attention' })),
            ...recent.map(item => ({ item, section: 'Recents' })),
            ...actions.map(item => ({ item, section: 'Actions' })),
            ...items.filter(item => !used.has(item.key) && item.kind === 'workspace').map(item => ({ item, section: 'Projects & repos' })),
        ].slice(0, limit);
    }
    const scored: { item: QuickSwitcherItem; score: number }[] = [];
    for (const item of items) {
        const main = scoreMatch(q, item.label);
        const detail = item.detail ? scoreMatch(q, item.detail) : null;
        const best = Math.max(main ?? -1, detail === null ? -1 : detail / 2);
        if (best < 0) continue;
        scored.push({ item, score: best + recentBoost(item.lastUsed, now) });
    }
    scored.sort((a, b) => b.score - a.score
        || KIND_ORDER[a.item.kind] - KIND_ORDER[b.item.kind]
        || (b.item.recency ?? 0) - (a.item.recency ?? 0)
        || a.item.label.localeCompare(b.item.label));
    return scored.slice(0, limit).map(s => ({ item: s.item }));
}

/** True when a keydown target is somewhere the user types (Ctrl+K belongs to the editor there). */
export function isEditableTarget(target: EventTarget | null): boolean {
    if (!target || typeof (target as Element).closest !== 'function') return false;
    const el = target as HTMLElement;
    if (el.isContentEditable) return true;
    return !!el.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], .monaco-editor, .xterm, .ProseMirror');
}

/** Ctrl+K (Cmd+K on macOS), with no other modifiers. */
export function isQuickSwitcherShortcut(e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>): boolean {
    if (e.altKey || e.shiftKey) return false;
    if (!(e.ctrlKey || e.metaKey) || (e.ctrlKey && e.metaKey)) return false;
    return e.key === 'k' || e.key === 'K';
}

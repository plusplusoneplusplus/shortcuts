/** quickSwitcherModel — pure item building and ranking for the Ctrl/Cmd+K quick switcher. */

import { chatDisplayTitle } from '@plusplusoneplusplus/coc-shared/chat/visible-prompt-text';
import { repoHashBase } from '../routePath';
import { isThreadResolved, panelThreadPageHash, projectHash, summaryStageInput, threadState, usageLimitRetryLine, usageLimitWaiting, withPanelThread, type ThreadResolution, type ThreadState } from '../../features/projects-shell/projectsModel';
import { resolveLastUsed, type QuickSwitcherRecentEntry } from './quickSwitcherRecents';
import { tr } from '../../../i18n';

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
    /** Last activity for chats (epoch ms); orders chat matches and the empty query. */
    recency?: number;
    /** Set when `recency` is only the chat's start time (a message hit not in the recent list). */
    recencyIsStart?: boolean;
    /** When the user last opened this item (epoch ms), from the recents list. */
    lastUsed?: number;
    attention?: string;
    /** Activity used for the Inbox's failed-within-a-day rule. */
    attentionAt?: number;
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
    /** Local projects' sandbox threads (as the sidebar and Inbox list them), found by title. */
    sandboxThreads?: readonly QuickSwitcherSandboxThreadInput[];
    /** Whether the project page shows its Threads panel (wide screens); narrow ones open the thread's own page. */
    wide?: boolean;
}

/** One thread in a local project's sandbox: the link's chat or another chat in that sandbox. */
export interface QuickSwitcherSandboxThreadInput {
    projectSelectionId: string;
    projectName: string;
    /** The project's Threads panel id: `sandbox:<link>` or `sandbox:<link>:<chat>`. */
    threadId: string;
    /** The thread's chat id, when known; a local sandbox chat with this id is the same row. */
    chatId?: string;
    title: string;
    activityAt?: string | number;
    /** Where it runs, e.g. `Sandbox on Box`. */
    where?: string;
    state?: ThreadState;
    resolved?: boolean;
}

/**
 * Where a project's sandbox thread opens: the project page with the thread in its Threads panel, or (narrow screens,
 * where that panel is hidden) the thread's own page, as the project page itself does.
 */
export function sandboxThreadHash(selectionId: string, threadId: string, wide: boolean): string {
    return wide ? withPanelThread(projectHash(selectionId), threadId) : panelThreadPageHash(selectionId, threadId);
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
    openDecisionCount?: number;
    status?: string;
    startTime?: string;
    usageLimitRetryAt?: string;
    resolution?: ThreadResolution;
    liveStatus?: string;
    lastReplyPreview?: string;
}

export const QUICK_SWITCHER_PAGES: readonly { id: string; label: string; detail: string }[] = [
    { id: 'repos', label: tr('layout.repos'), detail: tr('layout.allWorkspaces') },
    { id: 'admin', label: tr('common.settings'), detail: tr('layout.dashboardPage') },
    { id: 'skills', label: tr('layout.skills'), detail: tr('layout.dashboardPage') },
    { id: 'logs', label: tr('layout.logs'), detail: tr('layout.dashboardPage') },
    { id: 'stats', label: tr('layout.stats'), detail: tr('layout.dashboardPage') },
    { id: 'servers', label: tr('layout.servers'), detail: tr('layout.dashboardPage') },
    { id: 'dreams-admin', label: 'Dreams', detail: tr('layout.dashboardPage') },
];

/** Max items shown for one query. */
export const QUICK_SWITCHER_LIMIT = 50;
/** Max rows in the empty query's Recent section. */
export const QUICK_SWITCHER_RECENT_LIMIT = 8;
/** Largest score bonus for a just-used item while typing; it fades by half every day. */
export const QUICK_SWITCHER_RECENT_BOOST = 150;
const DAY_MS = 24 * 60 * 60 * 1000;

const joinDetail = (...parts: (string | undefined | false)[]) => parts.filter(Boolean).join(' · ');
const attentionFor = (state: ThreadState, resolved?: boolean): string | undefined =>
    resolved ? undefined : state === 'needs-you' ? tr('layout.waitingForYourAnswer') : state === 'failed' ? tr('layout.failed') : undefined;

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
 * A project's own chat shows as the project: its name, `Project chat` below, and (in the Projects look) it opens the
 * project page, where that chat lives.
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
        detail: tr('layout.projectChat'),
        ...(projectsShell ? { hash: repoHashBase(workspaceId) + '/project' } : {}),
    };
}

export function buildQuickSwitcherItems(
    workspaces: readonly QuickSwitcherWorkspaceInput[],
    chats: readonly QuickSwitcherChatInput[],
    options: QuickSwitcherBuildOptions = {},
): QuickSwitcherItem[] {
    const localMachine = options.localMachine?.trim() || tr('layout.thisMachine');
    const items: QuickSwitcherItem[] = [];
    const seen = new Set<string>();
    const add = (item: QuickSwitcherItem) => {
        if (seen.has(item.key)) return;
        seen.add(item.key);
        items.push(item);
    };
    const localNames = new Map<string, string>();
    // Sandbox threads go first: a local sandbox chat with the same id then opens as the project's thread.
    for (const thread of options.sandboxThreads ?? []) {
        if (!thread.threadId || !thread.projectSelectionId) continue;
        add({
            key: thread.chatId ? `chat:${thread.chatId}` : `thread:${thread.projectSelectionId}:${thread.threadId}`,
            kind: 'chat',
            label: thread.title || tr('layout.untitledThread'),
            detail: joinDetail(thread.projectName, thread.where),
            hash: sandboxThreadHash(thread.projectSelectionId, thread.threadId, options.wide ?? true),
            recency: toMs(thread.activityAt),
            attention: thread.state ? attentionFor(thread.state, thread.resolved) : undefined,
        });
    }
    for (const ws of workspaces) {
        if (!ws.selectionId) continue;
        if (ws.serverKind === 'local') localNames.set(ws.workspaceId, ws.label);
        const machine = ws.serverKind === 'local' ? localMachine : (ws.serverLabel || tr('layout.remoteServer'));
        add({
            key: `workspace:${ws.selectionId}`,
            kind: 'workspace',
            ...(ws.type === 'group' ? { kindLabel: tr('layout.project') } : {}),
            label: ws.label || ws.workspaceId,
            detail: joinDetail(machine, ws.serverKind !== 'local' && 'remote', !ws.online && 'offline'),
            hash: repoHashBase(ws.selectionId),
        });
    }
    for (const chat of chats) {
        if (!chat || !chat.id || !chat.workspaceId || chat.archived || chat.parentProcessId) continue;
        const label = chatDisplayTitle(chat) || tr('layout.untitledChat');
        const waiting = chat.status === 'failed' && chat.usageLimitRetryAt && usageLimitWaiting(chat.usageLimitRetryAt) ? chat.usageLimitRetryAt : undefined;
        const activity = toMs(chat.activityAt) ?? toMs(chat.lastEventAt) ?? toMs(chat.startTime);
        const summaryActivity = toMs(chat.activityAt);
        const summary = { ...chat, activityAt: summaryActivity === undefined ? undefined : new Date(summaryActivity).toISOString() };
        add(asProjectChat({
            key: `chat:${chat.id}`,
            kind: 'chat',
            label,
            detail: joinDetail(waiting && tr('layout.waitingWaiting', { waiting: usageLimitRetryLine(waiting) }), localNames.get(chat.workspaceId), localMachine),
            hash: chatHash(chat.workspaceId, chat.id),
            recency: activity,
            attention: attentionFor(threadState(summary), isThreadResolved(summaryStageInput(summary))),
            attentionAt: summaryActivity ?? toMs(chat.startTime) ?? 0,
        }, chat.workspaceId, options.projectChats, localNames.get(chat.workspaceId), options.projectsShell));
    }
    const pages = options.projectsShell ? [
        { id: 'repos/global-workspace-00/chats', label: tr('layout.newChat'), detail: tr('layout.startAGlobalChat') },
        { id: 'projects', label: tr('layout.projects'), detail: tr('layout.browseProjects') },
        { id: 'inbox', label: tr('layout.inbox'), detail: tr('layout.threadsThatNeedYou') },
        { id: 'artifacts', label: tr('layout.artifacts'), detail: tr('layout.browseSavedArtifacts') },
        { id: 'scheduled', label: tr('layout.scheduled'), detail: tr('layout.manageScheduledTasks') },
        { id: 'admin', label: tr('common.settings'), detail: tr('layout.openSettings') },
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
 * Whether a chat title matches: every word of the query appears in it. No
 * loose letter-by-letter matching: a chat listed for a query must show why.
 */
export function chatTitleMatches(query: string, title: string): boolean {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const t = title.toLowerCase();
    return words.length > 0 && words.every(word => t.includes(word));
}

/** Score how well `query` matches `text`. Higher is better; `null` = no match. */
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

/** A chat whose messages matched the full-text search, with the matching excerpt. */
export interface QuickSwitcherMessageHit {
    /** The chat's row; a listed item with the same key wins over it. */
    item: QuickSwitcherItem;
    /** FTS snippet with `<mark>` highlights. */
    snippet: string;
}

/**
 * Typed-query order, first to last: strong workspace and action matches, chats whose title matches, chats whose
 * messages match, loose workspace and action matches, then chats whose project or machine matches.
 */
const Tier = { Strong: 0, ChatTitle: 1, ChatMessage: 2, Weak: 3, ChatDetail: 4 } as const;
type Tier = typeof Tier[keyof typeof Tier];

/**
 * Filter and rank items for a query.
 *
 * Empty query: attention, recent visits/chats, actions, then remaining workspaces, without duplicates.
 */
export function rankQuickSwitcherItems(
    items: readonly QuickSwitcherItem[],
    query: string,
    limit = QUICK_SWITCHER_LIMIT,
    now = Date.now(),
    messageHits: readonly QuickSwitcherMessageHit[] = [],
): QuickSwitcherResult[] {
    const q = query.trim();
    if (!q) {
        const attention = items.filter(item => item.attention && (item.attention !== tr('layout.failed') || now - (item.attentionAt ?? item.recency ?? 0) < DAY_MS))
            .sort((a, b) => (b.recency ?? 0) - (a.recency ?? 0)).slice(0, 6);
        const used = new Set(attention.map(item => item.key));
        const recent = items.filter(item => !used.has(item.key) && (item.lastUsed !== undefined || item.kind === 'chat'))
            .sort((a, b) => (b.lastUsed ?? b.recency ?? 0) - (a.lastUsed ?? a.recency ?? 0)).slice(0, QUICK_SWITCHER_RECENT_LIMIT);
        recent.forEach(item => used.add(item.key));
        const actions = items.filter(item => !used.has(item.key) && item.kind === 'page');
        actions.forEach(item => used.add(item.key));
        return [
            ...attention.map(item => ({ item, section: tr('layout.needsAttention') })),
            ...recent.map(item => ({ item, section: tr('layout.recents') })),
            ...actions.map(item => ({ item, section: tr('layout.actions') })),
            ...items.filter(item => !used.has(item.key) && item.kind === 'workspace').map(item => ({ item, section: tr('layout.projectsRepos') })),
        ].slice(0, limit);
    }
    const hits = new Map<string, QuickSwitcherMessageHit>();
    for (const hit of messageHits) if (!hits.has(hit.item.key)) hits.set(hit.item.key, hit);
    const scored: { item: QuickSwitcherItem; tier: Tier; score: number }[] = [];
    const listed = new Set<string>();
    for (const item of items) {
        listed.add(item.key);
        const hit = hits.get(item.key);
        const shown = hit?.snippet ? { ...item, snippet: hit.snippet } : item;
        if (item.kind === 'chat') {
            const tier: Tier | null = chatTitleMatches(q, item.label) ? Tier.ChatTitle
                : hit ? Tier.ChatMessage
                    : item.detail && item.detail.toLowerCase().includes(q.toLowerCase()) ? Tier.ChatDetail : null;
            if (tier !== null) scored.push({ item: shown, tier, score: 0 });
            continue;
        }
        const main = scoreMatch(q, item.label);
        const detail = item.detail ? scoreMatch(q, item.detail) : null;
        const best = Math.max(main ?? -1, detail === null ? -1 : detail / 2);
        if (best < 0) continue;
        scored.push({ item, tier: best >= 400 ? Tier.Strong : Tier.Weak, score: best + recentBoost(item.lastUsed, now) });
    }
    for (const [key, hit] of hits) {
        if (listed.has(key)) continue;
        const tier: Tier = chatTitleMatches(q, hit.item.label) ? Tier.ChatTitle : Tier.ChatMessage;
        scored.push({ item: { ...hit.item, ...(hit.snippet ? { snippet: hit.snippet } : {}) }, tier, score: 0 });
    }
    scored.sort((a, b) => a.tier - b.tier
        || b.score - a.score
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

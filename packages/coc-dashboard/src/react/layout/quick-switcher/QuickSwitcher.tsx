/**
 * QuickSwitcher — Ctrl/Cmd+K search box that jumps to a workspace, a recent chat on this server, a local project's
 * sandbox thread (wherever it runs), or a dashboard page.
 *
 * The shortcut is ignored while focus is in an input, textarea, contenteditable, Monaco or a terminal, because those
 * editors bind Ctrl/Cmd+K themselves.
 */

import { Fragment, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Dialog } from '../../ui/Dialog';
import { cn } from '../../ui/cn';
import { getSpaCocClient, getSpaCocClientErrorMessage } from '../../api/cocClient';
import { getDashboardTopology, subscribeDashboardTopology } from '../../shared/dashboard-discovery/topology';
import { useProjectsShellEnabled } from '../../hooks/feature-flags/useProjectsShellEnabled';
import { leadToFirstHit, onePerChat, snippetParts } from './searchSnippets';
import { OPEN_QUICK_SWITCHER_EVENT } from './quickSwitcherEvents';
import { LOCAL_SANDBOX_SERVER_ID, type ProcessSearchResult } from '@plusplusoneplusplus/coc-shared/coc';
import type { SandboxThread } from '@plusplusoneplusplus/coc-api';
import { formatRelativeTime } from '../../utils/format';
import { getHostname } from '../../utils/config';
import { loadQuickSwitcherRecents, recordQuickSwitcherVisit } from './quickSwitcherRecents';
import { getRepoGroup, listSandboxThreads, type ProjectThreadsState } from '../../repos/repoGroupService';
import { panelThreads } from '../../features/projects-shell/ProjectView';
import type { ShellProject } from '../../features/projects-shell/projectsModel';
import {
    applyQuickSwitcherRecents,
    asProjectChat,
    buildQuickSwitcherItems,
    isEditableTarget,
    isQuickSwitcherShortcut,
    rankQuickSwitcherItems,
    type QuickSwitcherChatInput,
    type QuickSwitcherItem,
    type QuickSwitcherMessageHit,
    type QuickSwitcherSandboxThreadInput,
    chatHash,
    type QuickSwitcherResult,
} from './quickSwitcherModel';
import { chatReads } from '../../api/chatReads';
import { tr } from '../../../i18n';
import { Tr } from '../../../i18n/Tr';

const RECENT_CHAT_LIMIT = 200;
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const strOrNum = (v: unknown): string | number | undefined => (typeof v === 'string' || typeof v === 'number' ? v : undefined);

/** Narrow a loosely typed process summary to the fields the switcher reads. */
export function toChatInput(entry: Record<string, unknown> | null | undefined): QuickSwitcherChatInput | null {
    if (!entry) return null;
    const id = str(entry.id);
    const workspaceId = str(entry.workspaceId);
    if (!id || !workspaceId) return null;
    const rawResolution = entry.resolution;
    const resolution = rawResolution && typeof rawResolution === 'object' && 'resolved' in rawResolution && 'at' in rawResolution
        && typeof rawResolution.resolved === 'boolean' && typeof rawResolution.at === 'string'
        ? { resolved: rawResolution.resolved, at: rawResolution.at } : undefined;
    return {
        id, workspaceId,
        title: str(entry.title), customTitle: str(entry.customTitle), promptPreview: str(entry.promptPreview),
        lastEventAt: strOrNum(entry.lastEventAt), activityAt: strOrNum(entry.activityAt),
        parentProcessId: str(entry.parentProcessId), archived: entry.archived === true,
        status: str(entry.status), startTime: str(entry.startTime), usageLimitRetryAt: str(entry.usageLimitRetryAt),
        pendingAskUserCount: typeof entry.pendingAskUserCount === 'number' ? entry.pendingAskUserCount : undefined,
        openDecisionCount: typeof entry.openDecisionCount === 'number' ? entry.openDecisionCount : undefined,
        liveStatus: str(entry.liveStatus), lastReplyPreview: str(entry.lastReplyPreview), resolution,
    };
}

/** Each listed local project's own chat id, from the project details (the same lookup the project page uses). */
export function useLocalProjectChats(projectIds: readonly string[]): ReadonlyMap<string, string> {
    const [found, setFound] = useState<ReadonlyMap<string, string>>(() => new Map());
    const asked = useRef(new Set<string>());
    const mounted = useRef(true);
    useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
    const key = [...new Set(projectIds)].sort().join('\n');
    useEffect(() => {
        for (const id of key ? key.split('\n') : []) {
            if (asked.current.has(id)) continue;
            asked.current.add(id);
            getRepoGroup(id)
                .then(details => {
                    const chatId = details.projectChatId;
                    if (mounted.current && chatId) setFound(prev => new Map(prev).set(id, chatId));
                })
                .catch(() => { /* shown as an ordinary chat */ });
        }
    }, [key]);
    return found;
}

/** Where a sandbox thread runs, for its row's second line. */
function sandboxWhere(link: Pick<SandboxThread, 'serverId' | 'serverLabel'>): string {
    return tr('layout.sandboxOnValue', { value: link.serverId === LOCAL_SANDBOX_SERVER_ID ? tr('layout.thisComputer') : link.serverLabel || link.serverId });
}

/** A project's sandbox thread links as search rows: each link's chat and the other chats in its sandbox. */
export function sandboxThreadInputs(project: ShellProject, links: readonly SandboxThread[], threads?: ProjectThreadsState): QuickSwitcherSandboxThreadInput[] {
    const byId = new Map(links.map(link => [link.id, link]));
    return panelThreads([], { kind: 'project', project }, null, { sandbox: links, threads }).flatMap(thread => {
        const link = thread.linkId ? byId.get(thread.linkId) : undefined;
        if (!link) return [];
        const chatId = thread.processId || link.chatId;
        return [{
            projectSelectionId: project.selectionId, projectName: project.name, where: sandboxWhere(link),
            threadId: thread.id, ...(chatId ? { chatId } : {}), title: thread.title || tr('layout.untitledThread'),
            activityAt: thread.activityAt, state: thread.state, resolved: thread.resolved,
        }];
    });
}

/**
 * Each listed local project's sandbox threads, from the same shared listing the sidebar and Inbox read (one read per
 * project, reused while fresh; never one per result).
 */
export function useLocalSandboxThreads(projects: readonly { workspaceId: string; selectionId: string; name: string }[], enabled: boolean): QuickSwitcherSandboxThreadInput[] {
    const [found, setFound] = useState<ReadonlyMap<string, QuickSwitcherSandboxThreadInput[]>>(() => new Map());
    const key = enabled ? projects.map(p => `${p.workspaceId}\u0000${p.selectionId}\u0000${p.name}`).sort().join('\n') : '';
    useEffect(() => {
        if (!key) return undefined;
        let live = true;
        for (const line of key.split('\n')) {
            const [workspaceId, selectionId, name] = line.split('\u0000');
            const project: ShellProject = { workspaceId, selectionId, name, kind: 'group' };
            listSandboxThreads(workspaceId)
                .then(async links => {
                    const threads = links.length
                        ? await getRepoGroup(workspaceId).then(details => ({ adoptedAt: details.adoptedAt, threadMarks: details.threadMarks })).catch(() => undefined)
                        : undefined;
                    return { links, threads };
                })
                .then(({ links, threads }) => { if (live) setFound(prev => new Map(prev).set(workspaceId, sandboxThreadInputs(project, links, threads))); })
                .catch(() => { /* no sandbox threads for this project */ });
        }
        return () => { live = false; };
    }, [key]);
    return useMemo(() => key ? key.split('\n').flatMap(line => found.get(line.split('\u0000')[0]) ?? []) : [], [found, key]);
}

/** Whether the project page shows its Threads panel (Tailwind `lg`, as the project page checks). */
function isWideLayout(): boolean {
    return !!window.matchMedia?.('(min-width: 1024px)')?.matches;
}

const KIND_LABEL: Record<QuickSwitcherItem['kind'], string> = { workspace: tr('layout.workspace'), chat: tr('common.chat'), page: tr('layout.action') };

/** Global Ctrl/Cmd+K handler plus the dialog. */
export function QuickSwitcher() {
    const [open, setOpen] = useState(false);

    useEffect(() => {
        const record = () => recordQuickSwitcherVisit(window.location.hash);
        record();
        window.addEventListener('hashchange', record);
        return () => window.removeEventListener('hashchange', record);
    }, []);

    useEffect(() => {
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.defaultPrevented || !isQuickSwitcherShortcut(e) || isEditableTarget(e.target)) return;
            e.preventDefault();
            setOpen(prev => !prev);
        };
        const show = () => setOpen(true);
        window.addEventListener('keydown', onKeyDown);
        window.addEventListener(OPEN_QUICK_SWITCHER_EVENT, show);
        return () => {
            window.removeEventListener('keydown', onKeyDown);
            window.removeEventListener(OPEN_QUICK_SWITCHER_EVENT, show);
        };
    }, []);

    if (!open) return null;
    return <QuickSwitcherDialog onClose={() => setOpen(false)} />;
}

export function QuickSwitcherDialog({ onClose }: { onClose: () => void }) {
    const projectsShell = useProjectsShellEnabled();
    const topology = useSyncExternalStore(subscribeDashboardTopology, getDashboardTopology);
    const [chats, setChats] = useState<QuickSwitcherChatInput[]>([]);
    const [query, setQuery] = useState('');
    const [recents] = useState(loadQuickSwitcherRecents);
    const [now] = useState(() => Date.now());
    const [wide] = useState(isWideLayout);
    const [active, setActive] = useState(0);
    const [category, setCategory] = useState<'all' | QuickSwitcherItem['kind']>('all');
    const [summaryLoading, setSummaryLoading] = useState(true);
    const [summaryError, setSummaryError] = useState<string | null>(null);
    const [searchState, setSearchState] = useState<{ query: string; results: ProcessSearchResult[]; error?: string } | null>(null);
    const trimmedQuery = query.trim();
    const fullText = trimmedQuery.length >= 2 && (category === 'all' || category === 'chat');
    const searching = fullText && searchState?.query !== query;
    const inputRef = useRef<HTMLInputElement>(null);
    const listRef = useRef<HTMLUListElement>(null);

    useEffect(() => {
        const controller = new AbortController();
        chatReads(getSpaCocClient()).summaries({ type: 'chat', archived: false, limit: RECENT_CHAT_LIMIT }, { signal: controller.signal })
            .then(res => { if (!controller.signal.aborted) setChats(Array.isArray(res?.summaries) ? res.summaries.map(toChatInput).filter((c): c is QuickSwitcherChatInput => c !== null) : []); })
            .catch(err => { if (!controller.signal.aborted) setSummaryError(getSpaCocClientErrorMessage(err, tr('layout.recentChatsCouldNotBeLoaded'))); })
            .finally(() => { if (!controller.signal.aborted) setSummaryLoading(false); });
        return () => controller.abort();
    }, []);

    useEffect(() => {
        if (!fullText) return;
        const controller = new AbortController();
        const timer = window.setTimeout(() => {
            // Every chat by its title (whatever its age), then by its messages.
            chatReads(getSpaCocClient()).findChats({ q: query, limit: 60 }, { signal: controller.signal })
                .then(page => {
                    if (!controller.signal.aborted) setSearchState({ query, results: onePerChat(page.results) });
                })
                .catch(err => {
                    if (!controller.signal.aborted) setSearchState({ query, results: [], error: getSpaCocClientErrorMessage(err, tr('layout.chatSearchFailed')) });
                });
        }, 250);
        return () => { window.clearTimeout(timer); controller.abort(); };
    }, [query, fullText]);

    const workspaces = useMemo(() => topology.routes.map(r => ({
        selectionId: r.selectionId,
        workspaceId: r.row.workspaceId,
        label: r.row.workspaceLabel,
        serverLabel: r.row.serverLabel,
        serverKind: r.row.serverKind,
        online: r.row.online,
        type: r.row.type,
    })), [topology]);
    const localProjects = useMemo(() => new Map(workspaces.filter(ws => ws.serverKind === 'local' && ws.type === 'group').map(ws => [ws.workspaceId, ws.label])), [workspaces]);
    const sandboxProjects = useMemo(() => workspaces.filter(ws => ws.serverKind === 'local' && ws.type === 'group')
        .map(ws => ({ workspaceId: ws.workspaceId, selectionId: ws.selectionId, name: ws.label })), [workspaces]);
    const sandboxThreads = useLocalSandboxThreads(sandboxProjects, projectsShell);
    const projectChats = useLocalProjectChats(useMemo(() => [...chats.map(c => c.workspaceId), ...(searchState?.results ?? []).map(hit => hit.workspaceId)]
        .filter(id => localProjects.has(id)), [chats, searchState, localProjects]));
    const items = useMemo(
        () => applyQuickSwitcherRecents(buildQuickSwitcherItems(workspaces, chats, { localMachine: getHostname(), projectsShell, projectChats, sandboxThreads, wide }), recents),
        [workspaces, chats, recents, projectsShell, projectChats, sandboxThreads, wide],
    );
    const results = useMemo(() => {
        const filtered = items.filter(item => category === 'all' || item.kind === category);
        const messageHits: QuickSwitcherMessageHit[] = [];
        if (trimmedQuery && fullText && searchState?.query === query) {
            for (const hit of searchState.results) {
                const workspace = workspaces.find(ws => ws.serverKind === 'local' && ws.workspaceId === hit.workspaceId);
                const started = Date.parse(hit.startTime);
                messageHits.push({
                    snippet: hit.snippet,
                    // A chat outside the recent list: only its start time is known.
                    item: asProjectChat({
                        key: `chat:${hit.processId}`, kind: 'chat', label: hit.processTitle || hit.promptPreview || tr('layout.untitledChat'),
                        hash: chatHash(hit.workspaceId, hit.processId),
                        detail: [workspace?.label ?? (hit.workspaceId === 'global-workspace-00' ? tr('layout.noProject') : hit.workspaceId), getHostname()].filter(Boolean).join(' · '),
                        ...(Number.isFinite(started) ? { recency: started, recencyIsStart: true } : {}),
                    }, hit.workspaceId, projectChats, localProjects.get(hit.workspaceId), projectsShell),
                });
            }
        }
        return rankQuickSwitcherItems(filtered, query, 60, now, messageHits);
    }, [items, category, query, trimmedQuery, fullText, searchState, workspaces, now, projectChats, localProjects, projectsShell]);

    useEffect(() => { setActive(0); }, [query, category]);
    const selectedIndex = Math.min(active, Math.max(0, results.length - 1));
    useEffect(() => {
        const el = listRef.current?.querySelector<HTMLElement>(`[data-index="${selectedIndex}"]`);
        el?.scrollIntoView?.({ block: 'nearest' });
    }, [selectedIndex, results]);

    const choose = useCallback((result: QuickSwitcherResult | undefined) => {
        if (!result) return;
        const item = result.item;
        onClose();
        window.location.hash = item.hash;
    }, [onClose]);

    const onKeyDown = (e: React.KeyboardEvent) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'ArrowDown') { e.preventDefault(); setActive(() => results.length ? (selectedIndex + 1) % results.length : 0); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(() => results.length ? (selectedIndex + results.length - 1) % results.length : 0); }
        else if (e.key === 'Enter') { e.preventDefault(); choose(results[selectedIndex]); }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); }
    };

    return (
        <Dialog open onClose={onClose} title={tr('layout.searchCoC')} id="quick-switcher" className="max-w-[760px] rounded-2xl" trapFocus borderless
            renderHeader={() => <div className="flex items-center gap-3 border-b border-[#e5e5e5] px-5 py-4 dark:border-line-dark">
                <PaletteIcon kind="search" />
                <input ref={inputRef} data-dialog-initial-focus role="combobox" aria-expanded="true" aria-autocomplete="list"
                    value={query} onChange={e => setQuery(e.target.value)} onKeyDown={onKeyDown}
                    placeholder={tr('layout.searchChatsProjectsOrJumpTo')} aria-label={tr('layout.searchCoC')} aria-controls="quick-switcher-results"
                    aria-activedescendant={results[selectedIndex] ? `quick-switcher-item-${selectedIndex}` : undefined}
                    data-testid="quick-switcher-input"
                    className="min-w-0 flex-1 bg-transparent py-1 text-[17px] text-ink outline-none dark:text-[#e0e0e0]" />
                <button type="button" onClick={onClose} aria-label={tr('layout.closeSearch')} className="rounded-md px-2 py-1 text-xl text-ink-faint hover:bg-black/5 focus-visible:outline focus-visible:outline-2 dark:hover:bg-white/10">×</button>
            </div>}>
            <div className="flex h-full flex-col md:h-auto" data-testid="global-search-palette">
                <div role="group" aria-label={tr('layout.searchCategories')} className="flex gap-1 overflow-x-auto border-b border-[#e5e5e5] px-4 py-2 dark:border-line-dark">
                    {([['all', tr('common.all')], ['chat', tr('layout.chats')], ['workspace', tr('layout.projectsRepos')], ['page', tr('layout.actions')]] as const).map(([value, label]) => (
                        <button key={value} type="button" aria-pressed={category === value} onClick={() => { setCategory(value); inputRef.current?.focus(); }}
                            className={cn('whitespace-nowrap rounded-lg px-3 py-1.5 text-[12px] focus-visible:outline focus-visible:outline-2', category === value ? 'bg-[#e9e9e9] font-semibold dark:bg-line-dark' : 'text-ink-faint hover:bg-black/5 dark:hover:bg-white/5')}>{label}</button>
                    ))}
                </div>
                <div role="status" aria-live="polite" className="px-5 text-xs text-ink-faint">
                    {(summaryLoading || searching) && <p className="my-2">{searching ? tr('layout.searchingChats') : tr('layout.loadingRecentChats')}</p>}
                    {!searching && !summaryLoading && <span className="sr-only">{tr('layout.countResults', { count: results.length })}</span>}
                    {trimmedQuery.length === 1 && (category === 'all' || category === 'chat') && <p className="my-2">{tr('layout.typeOneMoreCharacterToSearch')}</p>}
                </div>
                {(summaryError || (fullText && searchState?.query === query && searchState.error)) &&
                    <div role="alert" className="px-5 py-2 text-xs text-[#b91c1c] dark:text-danger-dark">{tr('layout.summaryErrorProjectsAndActionsAreStill', { summaryError: summaryError || searchState?.error })}</div>}
                <ul ref={listRef} id="quick-switcher-results" role="listbox" aria-label={tr('layout.searchResults')} aria-busy={summaryLoading || searching}
                    className="m-0 min-h-0 flex-1 list-none overflow-y-auto p-2 md:max-h-[min(52vh,480px)] md:min-h-[200px]" data-testid="quick-switcher-results">
                    {results.length === 0 && !searching && !summaryLoading && !(fullText && searchState?.query === query && searchState.error) && <li role="presentation" className="px-4 py-12 text-center text-sm text-ink-faint" data-testid="quick-switcher-empty">{tr('layout.noMatchesTryAnotherSearchOr')}</li>}
                    {results.map(({ item, section }, i) => (
                        <Fragment key={item.key}>
                            {section && section !== results[i - 1]?.section && <li role="presentation" data-testid="quick-switcher-section" className="px-3 pb-1 pt-3 text-[11px] font-medium text-ink-faint">{section}</li>}
                            <li id={`quick-switcher-item-${i}`} data-index={i} data-testid="quick-switcher-item" data-kind={item.kind}
                                role="option" aria-selected={i === selectedIndex} onMouseMove={() => setActive(i)} onClick={() => choose(results[i])}
                                className={cn('flex cursor-pointer items-center gap-3 rounded-xl px-3 py-3 text-sm', i === selectedIndex ? 'bg-[#eeeeee] dark:bg-[#37373d]' : 'hover:bg-[#f5f5f5] dark:hover:bg-hover-dark')}>
                                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-[#dedede] text-ink-faint dark:border-[#505050]"><PaletteIcon kind={item.kind} /></span>
                                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                                    <span className="truncate font-medium">{item.label}</span>
                                    <span data-testid="quick-switcher-detail" className="truncate text-xs text-ink-faint">{item.attention ? `${item.attention} · ` : ''}{item.detail}</span>
                                    {item.snippet && <span data-testid="quick-switcher-snippet" className="truncate text-xs text-ink-faint">{leadToFirstHit(snippetParts(item.snippet)).map((part, n) => part.hit ? <mark key={n} className="rounded bg-[#fff3b0] text-inherit dark:bg-[#5c4d00]">{part.text}</mark> : <span key={n}>{part.text}</span>)}</span>}
                                </span>
                                <span className="hidden shrink-0 text-[11px] text-ink-faint sm:inline">{item.kindLabel ?? KIND_LABEL[item.kind]}</span>
                                {item.kind === 'chat' && item.recency !== undefined
                                    ? <span data-testid="quick-switcher-activity" title={item.recencyIsStart ? tr('layout.started') : tr('layout.lastActivity')} className="shrink-0 text-[11px] text-ink-faint">{item.recencyIsStart ? `${tr('layout.started2')} ` : ''}{formatRelativeTime(new Date(item.recency).toISOString(), now)}</span>
                                    : item.lastUsed !== undefined && <span data-testid="quick-switcher-last-used" className="shrink-0 text-[11px] text-ink-faint">{formatRelativeTime(new Date(item.lastUsed).toISOString(), now)}</span>}
                            </li>
                        </Fragment>
                    ))}
                </ul>
                <div className="flex flex-wrap items-center gap-4 border-t border-[#e5e5e5] px-5 py-3 text-[11px] text-ink-faint dark:border-line-dark">
                    <span><Tr k="layout.navigate" tags={{ kbd: <kbd /> }} /></span><span><Tr k="layout.open" tags={{ kbd: <kbd /> }} /></span><span><Tr k="layout.escClose" tags={{ kbd: <kbd /> }} /></span>
                    <span className="ml-auto">{tr('layout.chatMessagesOnThisServer')}</span>
                </div>
            </div>
        </Dialog>
    );
}

function PaletteIcon({ kind }: { kind: QuickSwitcherItem['kind'] | 'search' }) {
    return <svg aria-hidden="true" width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        {kind === 'search' ? <><circle cx="8.5" cy="8.5" r="5.5" /><path d="m13 13 4 4" /></>
            : kind === 'chat' ? <path d="M3 3h14v10H8l-5 4z" />
                : kind === 'workspace' ? <path d="M2 5h6l2 2h8v10H2z" />
                    : <path d="m11 2-7 9h5l-1 7 8-10h-5z" />}
    </svg>;
}

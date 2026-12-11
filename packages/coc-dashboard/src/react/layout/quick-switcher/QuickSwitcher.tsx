/**
 * QuickSwitcher — Ctrl/Cmd+K search box that jumps to a workspace, a recent
 * chat on this server, or a dashboard page. Items the user opened recently
 * (anywhere in the dashboard, see quickSwitcherRecents) are listed first.
 *
 * Gated by the live `features.quickSwitcher` flag (off by default). The
 * shortcut is ignored while focus is in an input, textarea, contenteditable,
 * Monaco or a terminal, because those editors bind Ctrl/Cmd+K themselves.
 */

import { Fragment, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Dialog } from '../../ui/Dialog';
import { cn } from '../../ui/cn';
import { getSpaCocClient } from '../../api/cocClient';
import { getDashboardTopology, subscribeDashboardTopology } from '../../shared/dashboard-discovery/topology';
import { useQuickSwitcherEnabled } from '../../hooks/feature-flags/useQuickSwitcherEnabled';
import { getHostname } from '../../utils/config';
import { formatLastUsed, loadQuickSwitcherRecents, recordQuickSwitcherVisit } from './quickSwitcherRecents';
import {
    applyQuickSwitcherRecents,
    buildQuickSwitcherItems,
    isEditableTarget,
    isQuickSwitcherShortcut,
    rankQuickSwitcherItems,
    type QuickSwitcherChatInput,
    type QuickSwitcherItem,
    type QuickSwitcherResult,
} from './quickSwitcherModel';

const RECENT_CHAT_LIMIT = 200;
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const strOrNum = (v: unknown): string | number | undefined => (typeof v === 'string' || typeof v === 'number' ? v : undefined);

/** Narrow a loosely typed process summary to the fields the switcher reads. */
export function toChatInput(entry: Record<string, unknown> | null | undefined): QuickSwitcherChatInput | null {
    if (!entry) return null;
    const id = str(entry.id);
    const workspaceId = str(entry.workspaceId);
    if (!id || !workspaceId) return null;
    return {
        id, workspaceId,
        title: str(entry.title), customTitle: str(entry.customTitle), promptPreview: str(entry.promptPreview),
        lastEventAt: strOrNum(entry.lastEventAt), activityAt: strOrNum(entry.activityAt),
        parentProcessId: str(entry.parentProcessId), archived: entry.archived === true,
    };
}

const KIND_LABEL: Record<QuickSwitcherItem['kind'], string> = { workspace: 'Workspace', chat: 'Chat', page: 'Page' };

/** Global Ctrl/Cmd+K handler plus the dialog. Renders nothing while the flag is off. */
export function QuickSwitcher() {
    const enabled = useQuickSwitcherEnabled();
    const [open, setOpen] = useState(false);

    useEffect(() => {
        if (!enabled) return;
        const record = () => recordQuickSwitcherVisit(window.location.hash);
        record();
        window.addEventListener('hashchange', record);
        return () => window.removeEventListener('hashchange', record);
    }, [enabled]);

    useEffect(() => {
        if (!enabled) { setOpen(false); return; }
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.defaultPrevented || !isQuickSwitcherShortcut(e) || isEditableTarget(e.target)) return;
            e.preventDefault();
            setOpen(prev => !prev);
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [enabled]);

    if (!enabled || !open) return null;
    return <QuickSwitcherDialog onClose={() => setOpen(false)} />;
}

export function QuickSwitcherDialog({ onClose }: { onClose: () => void }) {
    const topology = useSyncExternalStore(subscribeDashboardTopology, getDashboardTopology);
    const [chats, setChats] = useState<QuickSwitcherChatInput[]>([]);
    const [query, setQuery] = useState('');
    const [recents] = useState(loadQuickSwitcherRecents);
    const [now] = useState(() => Date.now());
    const [active, setActive] = useState(0);
    const inputRef = useRef<HTMLInputElement>(null);
    const listRef = useRef<HTMLUListElement>(null);

    useEffect(() => {
        const controller = new AbortController();
        getSpaCocClient().processes.summaries({ type: 'chat', archived: false, limit: RECENT_CHAT_LIMIT }, { signal: controller.signal })
            .then(res => { if (!controller.signal.aborted) setChats(Array.isArray(res?.summaries) ? res.summaries.map(toChatInput).filter((c): c is QuickSwitcherChatInput => c !== null) : []); })
            .catch(() => { /* chats are optional; workspaces and pages still work */ });
        return () => controller.abort();
    }, []);

    useEffect(() => { inputRef.current?.focus(); }, []);

    const workspaces = useMemo(() => topology.routes.map(r => ({
        selectionId: r.selectionId,
        workspaceId: r.row.workspaceId,
        label: r.row.workspaceLabel,
        serverLabel: r.row.serverLabel,
        serverKind: r.row.serverKind,
        online: r.row.online,
        type: r.row.type,
    })), [topology]);
    const items = useMemo(
        () => applyQuickSwitcherRecents(buildQuickSwitcherItems(workspaces, chats, { localMachine: getHostname() }), recents),
        [workspaces, chats, recents],
    );
    const results = useMemo(() => rankQuickSwitcherItems(items, query, undefined, now), [items, query, now]);

    useEffect(() => { setActive(0); }, [query]);
    useEffect(() => {
        const el = listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`);
        el?.scrollIntoView?.({ block: 'nearest' });
    }, [active]);

    const choose = useCallback((result: QuickSwitcherResult | undefined) => {
        if (!result) return;
        const item = result.item;
        onClose();
        window.location.hash = item.hash;
    }, [onClose]);

    const onKeyDown = (e: React.KeyboardEvent) => {
        if (e.key === 'ArrowDown') { e.preventDefault(); setActive(i => Math.min(results.length - 1, i + 1)); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(i => Math.max(0, i - 1)); }
        else if (e.key === 'Enter') { e.preventDefault(); choose(results[active]); }
        else if (e.key === 'Escape') { e.preventDefault(); onClose(); }
    };

    return (
        <Dialog open onClose={onClose} title="Go to" id="quick-switcher" className="max-w-xl" trapFocus>
            <div className="flex flex-col gap-2" onKeyDown={onKeyDown}>
                <input
                    ref={inputRef}
                    type="text"
                    value={query}
                    onChange={e => setQuery(e.target.value)}
                    placeholder="Search workspaces, chats and pages"
                    aria-label="Quick switcher search"
                    aria-controls="quick-switcher-results"
                    aria-activedescendant={results[active] ? `quick-switcher-item-${active}` : undefined}
                    data-testid="quick-switcher-input"
                    className="w-full rounded border border-[#d0d7de] dark:border-[#3c3c3c] bg-white dark:bg-[#1e1e1e] px-3 py-2 text-sm outline-none focus:border-[#0078d4]"
                />
                <ul ref={listRef} id="quick-switcher-results" role="listbox" className="max-h-[50vh] overflow-y-auto" data-testid="quick-switcher-results">
                    {results.length === 0 && (
                        <li className="px-3 py-2 text-sm text-[#6e7781]" data-testid="quick-switcher-empty">No matches</li>
                    )}
                    {results.map(({ item, section }, i) => {
                        const on = i === active;
                        const header = section && section !== results[i - 1]?.section ? section : null;
                        return (
                            <Fragment key={item.key}>
                                {header && (
                                    <li role="presentation" data-testid="quick-switcher-section" className="px-3 pt-2 pb-0.5 text-[11px] uppercase tracking-wide text-[#6e7781]">
                                        {header}
                                    </li>
                                )}
                                <li
                                    id={`quick-switcher-item-${i}`}
                                    data-index={i}
                                    data-testid="quick-switcher-item"
                                    data-kind={item.kind}
                                    role="option"
                                    aria-selected={on}
                                    onMouseMove={() => setActive(i)}
                                    onClick={() => choose(results[i])}
                                    className={cn(
                                        'flex items-center gap-3 px-3 py-1.5 rounded cursor-pointer text-sm',
                                        on ? 'bg-[#0078d4] text-white' : 'hover:bg-[#f3f4f6] dark:hover:bg-[#2a2d2e]',
                                    )}
                                >
                                    <span className={cn('w-16 shrink-0 text-xs', on ? 'text-white/80' : 'text-[#6e7781]')}>{item.kindLabel ?? KIND_LABEL[item.kind]}</span>
                                    <span className="flex-1 min-w-0 flex flex-col">
                                        <span className="truncate">{item.label}</span>
                                        {item.detail && (
                                            <span data-testid="quick-switcher-detail" className={cn('truncate text-xs', on ? 'text-white/80' : 'text-[#6e7781]')}>{item.detail}</span>
                                        )}
                                    </span>
                                    {item.lastUsed !== undefined && (
                                        <span data-testid="quick-switcher-last-used" className={cn('shrink-0 text-[11px]', on ? 'text-white/80' : 'text-[#8c959f]')}>
                                            {formatLastUsed(item.lastUsed, now)}
                                        </span>
                                    )}
                                </li>
                            </Fragment>
                        );
                    })}
                </ul>
            </div>
        </Dialog>
    );
}

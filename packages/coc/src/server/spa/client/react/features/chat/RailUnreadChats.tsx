import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import { useApp } from '../../contexts/AppContext';
import { ToastContext } from '../../contexts/ToastContext';
import { useOptionalChatPrefs } from '../../contexts/chatPrefsConsumer';
import { queueJobHash } from '../../queue/queueJobRoute';
import { RailControlsContext, RailHoverPreview } from '../repo-detail/RailHoverPreview';
import { compareChatRecency, getChatRowTitle } from './latestSentinelChat';
import { markNativeTaskRead, markNativeUnreadRead, unreadRailTaskVisible } from './unreadMarkAllRead';
import type { RailPinnedTab } from './rail-pinned-jobs';

/** Upper bound for one Mark all read run, so a stalled owner cannot leave the action pending. */
export const MARK_ALL_READ_TIMEOUT_MS = 120_000;
const MARK_ALL_READ_TIMEOUT_MESSAGE = 'Marking conversations read timed out. Some may already be read; try again.';
const MARK_ROW_READ_TIMEOUT_MESSAGE = 'Marking the conversation read timed out. Try again.';

/**
 * Runs one read-state write under `controller`, bounded by MARK_ALL_READ_TIMEOUT_MS. Settles on
 * abort or deadline even if a stalled request ignores the signal. Resolves to the user-facing
 * failure message, or undefined on success or a deliberate abort (scope change, unmount).
 */
async function runBounded(run: (signal: AbortSignal) => Promise<void>, controller: AbortController,
    timeoutMessage: string, fallbackMessage: string): Promise<string | undefined> {
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, MARK_ALL_READ_TIMEOUT_MS);
    const stopped = new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true }));
    try {
        await Promise.race([run(controller.signal), stopped]);
        return undefined;
    } catch (error) {
        if (!timedOut && controller.signal.aborted) return undefined;
        return timedOut ? timeoutMessage : error instanceof Error ? error.message : fallbackMessage;
    } finally {
        clearTimeout(timer);
    }
}

export interface UnreadRailRow {
    key: string;
    title: string;
    href: string;
    meta?: ReactNode;
    open: () => void;
    /** Marks only this conversation read on its owner; omitted when the row cannot be written. */
    markRead?: (signal: AbortSignal) => Promise<void>;
}

/** A projection of the mounted list's unread state. Opening this UI performs no reads or writes. */
export function RailUnreadChats({ scopeKey, scopeLabel, rows, count = rows.length, partial = false, onMarkAllRead, markAllReadDisabledReason }: {
    scopeKey: string;
    scopeLabel: string;
    rows: readonly UnreadRailRow[];
    count?: number;
    partial?: boolean;
    onMarkAllRead?: (signal: AbortSignal) => Promise<void>;
    markAllReadDisabledReason?: string;
}) {
    const rail = useContext(RailControlsContext);
    const toast = useContext(ToastContext);
    const flight = useRef<AbortController | null>(null);
    const [pendingScope, setPendingScope] = useState<string | null>(null);
    const [failure, setFailure] = useState<{ scope: string; message: string } | null>(null);
    useEffect(() => {
        setPendingScope(null);
        setFailure(null);
        return () => { flight.current?.abort(); flight.current = null; };
    }, [scopeKey]);
    // Per-row writes run independently of Mark all read; all of them stop on scope change.
    const rowFlights = useRef(new Map<string, AbortController>());
    const [pendingRows, setPendingRows] = useState<ReadonlySet<string>>(new Set());
    useEffect(() => {
        setPendingRows(new Set());
        const flights = rowFlights.current;
        return () => { for (const controller of flights.values()) controller.abort(); flights.clear(); };
    }, [scopeKey]);
    const busy = pendingScope === scopeKey;
    const reportFailure = (message: string) => {
        setFailure({ scope: scopeKey, message });
        toast?.addToast(message, 'error');
    };
    const markAllRead = async () => {
        if (flight.current || !onMarkAllRead || count === 0 || markAllReadDisabledReason) return;
        const controller = new AbortController();
        flight.current = controller;
        setPendingScope(scopeKey);
        setFailure(null);
        const message = await runBounded(onMarkAllRead, controller, MARK_ALL_READ_TIMEOUT_MESSAGE, 'Could not mark conversations read.');
        if (message) reportFailure(message);
        if (flight.current === controller) {
            flight.current = null;
            setPendingScope(null);
        }
    };
    const markRowRead = async (row: UnreadRailRow) => {
        if (!row.markRead || rowFlights.current.has(row.key)) return;
        const controller = new AbortController();
        const flights = rowFlights.current;
        flights.set(row.key, controller);
        setPendingRows(prev => new Set(prev).add(row.key));
        setFailure(null);
        const message = await runBounded(row.markRead, controller, MARK_ROW_READ_TIMEOUT_MESSAGE, 'Could not mark the conversation read.');
        if (flights.get(row.key) !== controller) return;
        flights.delete(row.key);
        setPendingRows(prev => { const next = new Set(prev); next.delete(row.key); return next; });
        if (message) reportFailure(message);
    };
    if (!rail) return null;
    return <RailHoverPreview key={scopeKey} {...rail} scopeLabel={scopeLabel} controls={[{
        key: 'unread', count,
        label: `${count} unread ${count === 1 ? 'conversation' : 'conversations'}${partial ? ', partial' : ''}`,
        heading: 'Unread conversations',
        showWhenEmpty: true,
        clickOpensPreview: true,
        closeLabel: 'Close unread preview',
        description: 'Hover, focus or click to preview unread conversations.',
        className: 'border-[#d0d7de] bg-white text-[#0078d4] hover:bg-[#eaf4ff] dark:border-[#3c3c3c] dark:bg-[#252526] dark:text-[#3794ff] dark:hover:bg-[#19384f]',
        badgeClassName: 'bg-[#0078d4] dark:bg-[#3794ff]',
        icon: <span aria-hidden="true">●</span>,
        headerActions: onMarkAllRead && <button type="button" onClick={() => { void markAllRead(); }}
            disabled={busy || count === 0 || !!markAllReadDisabledReason} aria-busy={busy}
            title={markAllReadDisabledReason}
            className="rounded text-[10px] text-[#0078d4] hover:underline focus-visible:outline focus-visible:outline-[#007acc] disabled:cursor-default disabled:opacity-50 dark:text-[#3794ff]">
            {busy ? 'Marking…' : 'Mark all read'}
        </button>,
        renderRows: dismiss => <>
            {failure?.scope === scopeKey && <li role="alert" className="px-3 py-2 text-xs text-red-600 dark:text-red-400">{failure.message}</li>}
            {partial && <li role="status" className="px-3 py-2 text-xs text-[#848484]">Partial unread list.</li>}
            {rows.length === 0 && <li className="px-3 py-3 text-xs text-[#848484]">
                {count > 0 || partial ? 'No unread conversations in the loaded list.' : 'No unread conversations.'}
            </li>}
            {rows.map(row => <li key={row.key} className="flex items-start border-b border-[#e5e5e5] last:border-0 dark:border-[#3c3c3c]">
                <a href={row.href} className="block min-w-0 flex-1 px-3 py-2 text-xs hover:bg-[#eaf4ff] focus-visible:outline focus-visible:outline-[#007acc] dark:hover:bg-[#19384f]"
                    onClick={event => {
                        if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
                        event.preventDefault();
                        dismiss();
                        row.open();
                    }}>
                    <span className="line-clamp-2 break-words font-semibold">{row.title}</span>
                    {row.meta && <span className="mt-1 block text-[10px] text-[#656d76] dark:text-[#aaa]">{row.meta}</span>}
                </a>
                {row.markRead && <button type="button" onClick={() => { void markRowRead(row); }}
                    disabled={pendingRows.has(row.key)} aria-busy={pendingRows.has(row.key)}
                    aria-label={`Mark "${row.title}" read`} title="Mark read"
                    className="mr-1 mt-1 flex h-6 w-6 shrink-0 items-center justify-center rounded text-xs text-[#656d76] hover:bg-[#eaf4ff] hover:text-[#0078d4] focus-visible:outline focus-visible:outline-[#007acc] disabled:cursor-default disabled:opacity-50 dark:text-[#aaa] dark:hover:bg-[#19384f] dark:hover:text-[#3794ff]">
                    <span aria-hidden="true">{pendingRows.has(row.key) ? '…' : '✓'}</span>
                </button>}
            </li>)}
        </>,
    }]} />;
}

/** Reuses the native list's seen ids, archive preferences, tab and type exclusions. */
export function NativeRailUnreadChats({ history, unseenProcessIds, routeId, tab, onOpen, scopeKey, scopeLabel, client, workspaceId }: {
    history: readonly any[];
    unseenProcessIds: ReadonlySet<string>;
    routeId: string;
    tab: RailPinnedTab;
    onOpen: (task: any) => void;
    scopeKey: string;
    scopeLabel: string;
    client: CocClient;
    workspaceId: string;
}) {
    const prefs = useOptionalChatPrefs();
    const { state } = useApp();
    const excluded = new Set(state.myWorkExcludedTypes ?? []);
    const rows = history.filter(task => unseenProcessIds.has(task.id)
        && unreadRailTaskVisible(task, tab, excluded, prefs?.archivedChatIds))
        .sort(compareChatRecency)
        .map(task => ({ key: task.id, title: getChatRowTitle(task), href: queueJobHash(routeId, task, tab), open: () => onOpen(task),
            markRead: (signal: AbortSignal) => markNativeTaskRead({ client, workspaceId, task, signal }) }));
    return <RailUnreadChats scopeKey={`${scopeKey}:${tab}:${JSON.stringify([...excluded].sort())}`} scopeLabel={scopeLabel} rows={rows}
        onMarkAllRead={signal => markNativeUnreadRead({ client, workspaceId, tab, excluded, archived: prefs?.archivedChatIds, signal })} />;
}

/**
 * LogsView — top-level route component for #logs.
 *
 * Streams live server logs (ServerService.WatchLogs, api/logs.ts) and supports:
 * - Level threshold filter (All / Debug+ / Info+ / Warn+ / Error+)
 * - Free-text search (client-side, highlights matches)
 * - Pause / Resume auto-scroll
 * - Clear in-memory display
 *
 * Color-coded level badges:
 *   trace/debug → gray
 *   info        → blue
 *   warn        → amber
 *   error/fatal → red
 */

import { useState, useEffect, useRef, useCallback, useMemo, Fragment } from 'react';
import { useAdminServer } from '../../admin/adminTarget';
import { openLogStream } from '../../api/logs';
import { cn } from '../../ui/cn';
import { tr } from '../../../i18n';
import { Tr } from '../../../i18n/Tr';

// ── Types ──────────────────────────────────────────────────────────────────

type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

interface LogEntry {
    ts: string;
    level: LogLevel;
    component?: string;
    msg: string;
    [key: string]: unknown;
}

const LEVEL_NUM: Record<LogLevel, number> = {
    trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60,
};

// ── Known structured fields ────────────────────────────────────────────────

/** Fields rendered inline after msg. */
const KNOWN_INLINE_FIELDS = new Set(['method', 'path', 'status', 'durationMs', 'resource', 'id']);
/** All fields that are not "extra" (core meta + inline known fields). */
const CORE_FIELDS = new Set(['ts', 'level', 'component', 'msg', ...KNOWN_INLINE_FIELDS]);

// ── Level badge styles ─────────────────────────────────────────────────────

function levelBadgeClass(level: LogLevel): string {
    switch (level) {
        case 'fatal':
        case 'error':
            return 'bg-danger-bright/20 text-danger-bright dark:bg-[#f14c4c]/30 dark:text-danger-dark';
        case 'warn':
            return 'bg-[#cca700]/20 text-[#a07500] dark:bg-[#cca700]/30 dark:text-[#cca700]';
        case 'info':
            return 'bg-accent/15 text-accent dark:bg-accent/30 dark:text-[#4fc3f7]';
        default:
            return 'bg-[#888]/15 text-ink-soft dark:bg-[#888]/20 dark:text-ink-dark-faint';
    }
}

function rowTextClass(level: LogLevel): string {
    switch (level) {
        case 'fatal':
        case 'error':
            return 'text-danger-bright dark:text-danger-dark';
        case 'warn':
            return 'text-[#a07500] dark:text-[#cca700]';
        default:
            return '';
    }
}

function methodBadgeClass(method: string): string {
    switch (method.toUpperCase()) {
        case 'GET': return 'bg-accent/15 text-accent dark:bg-accent/30 dark:text-[#4fc3f7]';
        case 'POST': return 'bg-success/15 text-success dark:bg-[#16825d]/30 dark:text-[#89d185]';
        case 'PATCH':
        case 'PUT': return 'bg-[#cca700]/20 text-[#a07500] dark:bg-[#cca700]/30 dark:text-[#cca700]';
        case 'DELETE': return 'bg-danger-bright/20 text-danger-bright dark:bg-[#f14c4c]/30 dark:text-danger-dark';
        default: return 'bg-[#888]/15 text-ink-soft dark:bg-[#888]/20 dark:text-ink-dark-faint';
    }
}

function statusTextClass(status: number): string {
    if (status >= 500) return 'text-danger-bright dark:text-danger-dark';
    if (status >= 400) return 'text-[#a07500] dark:text-[#cca700]';
    return 'text-success dark:text-[#89d185]';
}

// ── Helpers ────────────────────────────────────────────────────────────────

function formatTs(iso: string): string {
    try {
        const d = new Date(iso);
        return d.toLocaleTimeString(undefined, { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })
            + '.' + String(d.getMilliseconds()).padStart(3, '0');
    } catch {
        return iso;
    }
}

function highlightText(text: string, query: string): JSX.Element | string {
    if (!query) return text;
    const lower = text.toLowerCase();
    const idx = lower.indexOf(query.toLowerCase());
    if (idx === -1) return text;
    return (
        <>
            {text.slice(0, idx)}
            <mark className="bg-yellow-200 dark:bg-yellow-700 rounded px-0.5">{text.slice(idx, idx + query.length)}</mark>
            {text.slice(idx + query.length)}
        </>
    );
}

// ── Level filter options ───────────────────────────────────────────────────

const FILTER_LEVELS: { label: string; value: LogLevel | 'all' }[] = [
    { label: tr('common.all'), value: 'all' },
    { label: tr('layout.debug'), value: 'debug' },
    { label: tr('layout.info'), value: 'info' },
    { label: tr('layout.warn'), value: 'warn' },
    { label: tr('layout.error'), value: 'error' },
];

// ── LogRow ─────────────────────────────────────────────────────────────────

function LogRow({ entry, search }: { entry: LogEntry; search: string }) {
    const [expanded, setExpanded] = useState(false);

    const method = typeof entry.method === 'string' ? entry.method : undefined;
    const path = typeof entry.path === 'string' ? entry.path : undefined;
    const status = typeof entry.status === 'number' ? entry.status : undefined;
    const durationMs = typeof entry.durationMs === 'number' ? entry.durationMs : undefined;
    const resource = typeof entry.resource === 'string' ? entry.resource : undefined;
    const id = entry.id !== undefined && entry.id !== null ? String(entry.id) : undefined;

    const unknownFields = Object.keys(entry).filter(k => !CORE_FIELDS.has(k));
    const hasUnknown = unknownFields.length > 0;

    return (
        <Fragment>
            <div
                className={cn(
                    'flex items-start gap-2 py-0.5 px-3 font-mono text-xs leading-5 hover:bg-black/[0.03] dark:hover:bg-white/[0.04]',
                    rowTextClass(entry.level),
                )}
                data-testid="log-row"
                data-level={entry.level}
            >
                <span className="shrink-0 text-[#888] dark:text-[#777] w-[90px]">{formatTs(entry.ts)}</span>
                <span className={cn('shrink-0 inline-block rounded px-1 text-[10px] font-semibold uppercase w-[44px] text-center', levelBadgeClass(entry.level))}>
                    {entry.level}
                </span>
                {entry.component && (
                    <span className="shrink-0 text-[#888] dark:text-[#666] w-[80px] truncate" title={entry.component}>
                        {entry.component}
                    </span>
                )}
                <span className="flex-1 min-w-0 break-words whitespace-pre-wrap">
                    {highlightText(entry.msg, search)}
                </span>
                {method && (
                    <span
                        className={cn('shrink-0 inline-block rounded px-1 text-[10px] font-semibold uppercase', methodBadgeClass(method))}
                        data-testid="log-field-method"
                    >
                        {method}
                    </span>
                )}
                {path && (
                    <span
                        className="shrink-0 text-[#888] dark:text-[#666] max-w-[200px] truncate"
                        title={path}
                        data-testid="log-field-path"
                    >
                        {path}
                    </span>
                )}
                {status !== undefined && (
                    <span
                        className={cn('shrink-0 font-semibold', statusTextClass(status))}
                        data-testid="log-field-status"
                    >
                        {status}
                    </span>
                )}
                {durationMs !== undefined && (
                    <span className="shrink-0 text-[#888] dark:text-[#666]" data-testid="log-field-duration">
                        {tr('layout.durationMsMs', { durationMs })}
                    </span>
                )}
                {resource && (
                    <span className="shrink-0 text-[#888] dark:text-[#666]" data-testid="log-field-resource">
                        {resource}
                    </span>
                )}
                {id && (
                    <span
                        className="shrink-0 text-[#888] dark:text-[#666] max-w-[80px] truncate"
                        title={id}
                        data-testid="log-field-id"
                    >
                        {id}
                    </span>
                )}
                {hasUnknown && (
                    <button
                        className="shrink-0 text-[#888] dark:text-[#666] hover:text-accent px-0.5 leading-none"
                        onClick={() => setExpanded(v => !v)}
                        title={expanded ? tr('layout.collapseDetails') : tr('layout.expandDetails')}
                        data-testid="log-expand-toggle"
                        aria-expanded={expanded}
                    >
                        ⋯
                    </button>
                )}
            </div>
            {expanded && hasUnknown && (
                <div
                    className="font-mono text-xs text-[#888] dark:text-[#666] bg-black/[0.03] dark:bg-white/[0.03] px-[130px] py-0.5 flex flex-wrap gap-x-4"
                    data-testid="log-row-details"
                >
                    {unknownFields.map(k => (
                        <span key={k}>
                            <span className="text-accent dark:text-[#4fc3f7]">{k}</span>
                            <span>{': '}</span>
                            <span>{JSON.stringify((entry as Record<string, unknown>)[k])}</span>
                        </span>
                    ))}
                </div>
            )}
        </Fragment>
    );
}

// ── Main component ─────────────────────────────────────────────────────────

export function LogsView() {
    const adminServer = useAdminServer();
    const [entries, setEntries] = useState<LogEntry[]>([]);
    const [filterLevel, setFilterLevel] = useState<LogLevel | 'all'>('all');
    const [search, setSearch] = useState('');
    const [paused, setPaused] = useState(false);
    const [sseStatus, setSseStatus] = useState<'connecting' | 'open' | 'closed'>('connecting');
    const [sessionFilter, setSessionFilter] = useState<string | null>(null);

    const listRef = useRef<HTMLDivElement>(null);
    const pausedRef = useRef(false);
    const entriesRef = useRef<LogEntry[]>([]);

    // Keep ref in sync
    pausedRef.current = paused;

    // Parse sessionId from URL hash on mount & hash changes
    useEffect(() => {
        const readHash = () => {
            const hash = location.hash.replace(/^#logs\??/, '');
            const params = new URLSearchParams(hash);
            setSessionFilter(params.get('sessionId') || null);
        };
        readHash();
        window.addEventListener('hashchange', readHash);
        return () => window.removeEventListener('hashchange', readHash);
    }, []);

    const scrollToBottom = useCallback(() => {
        if (!listRef.current) return;
        listRef.current.scrollTop = listRef.current.scrollHeight;
    }, []);

    const appendEntries = useCallback((incoming: LogEntry[]) => {
        setEntries(prev => {
            const next = [...prev, ...incoming].slice(-2000); // cap at 2000
            entriesRef.current = next;
            return next;
        });
        if (!pausedRef.current) {
            // defer scroll so DOM has updated
            requestAnimationFrame(scrollToBottom);
        }
    }, [scrollToBottom]);

    // Log stream — reconnects when sessionFilter changes or the stream drops.
    useEffect(() => {
        let disposed = false;
        let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
        let close: (() => void) | undefined;

        // Clear entries when filter changes
        setEntries([]);
        entriesRef.current = [];

        const connect = () => {
            if (disposed) return;
            setSseStatus('connecting');
            close = openLogStream({ apiBase: adminServer.apiBase, fetch: adminServer.fetch }, { sessionId: sessionFilter ?? undefined }, {
                onHistory: lines => appendEntries(lines as LogEntry[]),
                onEntries: lines => appendEntries(lines as LogEntry[]),
                onAlive: () => setSseStatus('open'),
                onClosed: () => {
                    setSseStatus('closed');
                    // Reconnect after 3 s
                    if (!disposed) reconnectTimer = setTimeout(connect, 3000);
                },
            });
        };

        connect();

        return () => {
            // A pending reconnect must not reopen a stream after unmount or a target change.
            disposed = true;
            if (reconnectTimer) clearTimeout(reconnectTimer);
            close?.();
        };
    }, [adminServer, appendEntries, sessionFilter]);

    // Auto-scroll when paused state changes from true→false
    useEffect(() => {
        if (!paused) {
            requestAnimationFrame(scrollToBottom);
        }
    }, [paused, scrollToBottom]);

    const handleClear = useCallback(() => {
        setEntries([]);
        entriesRef.current = [];
    }, []);

    const handleClearSessionFilter = useCallback(() => {
        location.hash = '#logs';
    }, []);

    // Filtered entries (client-side only)
    const filtered = useMemo(() => {
        const minLevelNum = filterLevel === 'all' ? 0 : (LEVEL_NUM[filterLevel as LogLevel] ?? 0);
        const q = search.trim().toLowerCase();
        return entries.filter(e => {
            if (LEVEL_NUM[e.level] < minLevelNum) return false;
            if (q) {
                const hay = (e.msg + ' ' + (e.component ?? '')).toLowerCase();
                if (!hay.includes(q)) return false;
            }
            return true;
        });
    }, [entries, filterLevel, search]);

    const statusDot = {
        connecting: 'bg-[#cca700] animate-pulse',
        open: 'bg-success dark:bg-[#89d185]',
        closed: 'bg-danger-bright',
    }[sseStatus];

    const statusLabel = {
        connecting: tr('layout.connecting'),
        open: tr('layout.live'),
        closed: tr('layout.disconnectedReconnecting'),
    }[sseStatus];

    return (
        <div id="view-logs" className="flex flex-col h-full overflow-hidden" data-testid="logs-view">
            {/* Toolbar */}
            <div className="flex flex-wrap items-center gap-2 px-3 py-2 border-b border-line dark:border-line-dark bg-panel dark:bg-panel-dark shrink-0">
                <div className="flex items-center gap-1">
                    {FILTER_LEVELS.map(({ label, value }) => (
                        <button
                            key={value}
                            className={cn(
                                'tap-target h-6 px-2 rounded text-xs font-medium transition-colors',
                                filterLevel === value
                                    ? 'bg-accent text-white'
                                    : 'text-ink-soft dark:text-ink-dark-faint hover:bg-black/[0.07] dark:hover:bg-white/[0.1]',
                            )}
                            data-testid={`level-filter-${value}`}
                            onClick={() => setFilterLevel(value)}
                        >
                            {label}
                        </button>
                    ))}
                </div>

                {/* Search */}
                <input
                    type="text"
                    className="tap-target h-6 px-2 rounded border border-line-strong dark:border-line-dark-strong bg-white dark:bg-page-dark text-xs placeholder-[#aaa] focus:outline-none focus:border-accent w-40"
                    placeholder={tr('layout.search')}
                    value={search}
                    onChange={e => setSearch(e.target.value)}
                    data-testid="log-search"
                />

                <div className="flex-1" />

                {/* Live indicator */}
                <div className="flex items-center gap-1.5 text-xs text-[#888]" data-testid="sse-status">
                    <span className={cn('w-2 h-2 rounded-full inline-block', statusDot)} />
                    {statusLabel}
                </div>

                {/* Pause / Resume */}
                <button
                    className={cn(
                        'tap-target h-6 px-2 rounded text-xs font-medium transition-colors',
                        paused
                            ? 'bg-accent text-white'
                            : 'text-ink-soft dark:text-ink-dark-faint hover:bg-black/[0.07] dark:hover:bg-white/[0.1]',
                    )}
                    data-testid="pause-btn"
                    onClick={() => setPaused(p => !p)}
                >
                    {paused ? tr('layout.resume') : tr('layout.pause')}
                </button>

                {/* Clear */}
                <button
                    className="tap-target h-6 px-2 rounded text-xs text-ink-soft dark:text-ink-dark-faint hover:bg-black/[0.07] dark:hover:bg-white/[0.1] transition-colors"
                    data-testid="clear-btn"
                    onClick={handleClear}
                >
                    {tr('common.clear')}
                </button>
            </div>

            {sessionFilter && (
                <div className="flex items-center gap-2 px-3 py-1.5 border-b border-line dark:border-line-dark bg-[#fff8e1] dark:bg-[#3e2c00] shrink-0" data-testid="session-filter-chip">
                    <span className="text-xs text-[#a07500] dark:text-[#cca700]"><Tr k="layout.sessionSessionFilter" vars={{ sessionFilter: sessionFilter.length > 20 ? sessionFilter.slice(0, 20) + '…' : sessionFilter }} tags={{ span: <span className="font-mono" /> }} />
                    </span>
                    <button
                        className="text-xs text-[#a07500] dark:text-[#cca700] hover:text-ink dark:hover:text-ink-dark transition-colors"
                        onClick={handleClearSessionFilter}
                        data-testid="clear-session-filter"
                    >
                        {tr('layout.clear')}
                    </button>
                </div>
            )}

            {/* Log list */}
            <div
                ref={listRef}
                className="flex-1 overflow-y-auto overflow-x-hidden py-1"
                data-testid="log-list"
            >
                {filtered.length === 0 ? (
                    <div className="flex flex-col items-center justify-center h-full text-[#888] dark:text-[#666] gap-2 text-sm" data-testid="log-empty-state">
                        <span className="text-2xl">📋</span>
                        {entries.length === 0
                            ? tr('layout.noLogEntriesYetLogsWill')
                            : tr('layout.noEntriesMatchTheCurrentFilter')}
                    </div>
                ) : (
                    filtered.map((entry, i) => (
                        <LogRow key={i} entry={entry} search={search.trim()} />
                    ))
                )}
            </div>

            {/* Footer: entry count */}
            <div className="shrink-0 px-3 py-1 border-t border-line dark:border-line-dark bg-panel dark:bg-panel-dark text-[10px] text-[#888]">
                {tr('layout.countEntriesShown', { count: filtered.length })}
                {entries.length !== filtered.length && ` ${tr('layout.countTotal', { count: entries.length })}`}
            </div>
        </div>
    );
}

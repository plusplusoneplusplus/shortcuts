import { useEffect, useId, useRef, useState } from 'react';
import type { BrowserHistoryResult, BrowserOperationResult, DesktopBrowserHistory } from '../../../shared/file-path/browser-bridge';
import { Dialog } from '../../../ui/Dialog';
import { nativeViewToolbarButton as button } from './NativeViewTab';
import { locale, tr } from '../../../../i18n';

const PAGE_SIZE = 50;

/** Bounded desktop queries; persistence and clear confirmation belong to main. */
export function BrowserHistoryPanel({ history, onOpen, onClose }: {
    history: DesktopBrowserHistory;
    onOpen(url: string): void;
    onClose(): void;
}) {
    const [search, setSearch] = useState('');
    const [offset, setOffset] = useState(0);
    const [refresh, setRefresh] = useState(0);
    const [result, setResult] = useState<BrowserHistoryResult | null>(null);
    const [loading, setLoading] = useState(true);
    const [pending, setPending] = useState(false);
    const [operationError, setOperationError] = useState<string | null>(null);
    const request = useRef(0);
    const mounted = useRef(false);
    const busy = useRef(false);
    const root = useRef<HTMLDivElement>(null);
    const searchRef = useRef<HTMLInputElement>(null);
    const titleId = useId();

    useEffect(() => {
        mounted.current = true;
        const previous = document.activeElement as HTMLElement | null;
        searchRef.current?.focus();
        return () => {
            mounted.current = false;
            ++request.current;
            if (previous?.isConnected) previous.focus();
        };
    }, []);

    const reload = () => {
        ++request.current;
        setLoading(true);
        setRefresh(value => value + 1);
    };
    useEffect(() => history.onChanged(reload), [history]);

    useEffect(() => {
        const revision = ++request.current;
        setLoading(true);
        void history.query(search, offset, PAGE_SIZE).then(reply => {
            if (!mounted.current || revision !== request.current) return;
            // Deletion/expiry may empty the last page; move to the last valid page.
            if (reply.ok && offset > 0 && offset >= reply.total) {
                setOffset(Math.max(0, Math.ceil(reply.total / PAGE_SIZE) - 1) * PAGE_SIZE);
                return;
            }
            setResult(reply);
            setLoading(false);
        }).catch(() => {
            if (!mounted.current || revision !== request.current) return;
            setResult({ ok: false, reason: 'query-failed', message: tr('repoDetail.couldNotLoadBrowserHistory') });
            setLoading(false);
        });
        return () => { ++request.current; };
    }, [history, search, offset, refresh]);

    const mutate = async (operation: () => Promise<BrowserOperationResult>) => {
        if (busy.current) return;
        busy.current = true;
        setPending(true);
        setOperationError(null);
        try {
            const reply = await operation();
            if (!mounted.current) return;
            if (reply.ok) reload();
            else if (reply.reason !== 'cancelled') setOperationError(reply.message ?? tr('repoDetail.couldNotChangeHistoryReason', { reason: reply.reason }));
        } catch {
            if (mounted.current) setOperationError(tr('repoDetail.couldNotChangeBrowserHistoryTry'));
        } finally {
            busy.current = false;
            if (mounted.current) setPending(false);
        }
    };

    return <Dialog open onClose={onClose} renderHeader={() => null} dense className="max-w-[720px]">
        <div ref={root} role="dialog" aria-modal="true" aria-labelledby={titleId} data-native-view-overlay
            className="flex min-h-0 flex-col gap-3" onKeyDown={event => {
                if (event.key !== 'Tab') return;
                const controls = Array.from(root.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input') ?? []);
                const first = controls[0];
                const last = controls[controls.length - 1];
                if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
                else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
            }}>
            <div className="flex items-center gap-2">
                <h2 id={titleId} className="flex-1 text-base font-semibold">{tr('repoDetail.history')}</h2>
                <button type="button" className={button} disabled={pending} onClick={() => { void mutate(() => history.clear()); }}>{tr('repoDetail.clearHistory')}</button>
                <button type="button" className={button} aria-label={tr('repoDetail.closeHistory')} onClick={onClose}>×</button>
            </div>
            <input ref={searchRef} type="search" aria-label={tr('repoDetail.searchHistory')} maxLength={8192} value={search}
                placeholder={tr('repoDetail.searchTitlesAndURLs')} className="w-full rounded border border-[#c8c8c8] bg-transparent px-2 py-1 dark:border-line-dark-strong"
                onChange={event => { ++request.current; setLoading(true); setSearch(event.target.value); setOffset(0); }} />
            {operationError && <p role="alert">{operationError}</p>}
            {result?.ok && result.storageError && <p role="alert">{tr('repoDetail.historyStorageErrorStorageError', { storageError: result.storageError })}</p>}
            {result?.ok && !result.recording && <p role="status">{tr('repoDetail.historyRecordingIsPaused')}</p>}
            {loading ? <p role="status">{tr('repoDetail.loadingHistory')}</p> : !result?.ok ? <div role="alert">
                <p>{result && !result.ok ? result.message ?? tr('repoDetail.couldNotLoadHistoryReason', { reason: result.reason }) : tr('repoDetail.couldNotLoadHistory')}</p>
                <button type="button" className={button} onClick={reload}>{tr('common.retry')}</button>
            </div> : result.entries.length === 0 ? <p role="status">{search ? tr('repoDetail.noMatchingHistory') : tr('repoDetail.noBrowserHistoryYet')}</p> : <>
                <ul aria-label={tr('repoDetail.historyEntries')} className="max-h-[55vh] overflow-y-auto divide-y divide-[#e5e5e5] dark:divide-[#333]">
                    {result.entries.map(entry => <li key={entry.url} className="flex items-center gap-2 py-2">
                        <button type="button" className={`min-w-0 flex-1 text-left ${button}`} onClick={() => { onOpen(entry.url); onClose(); }}>
                            <span className="block truncate">{entry.title || entry.url}</span>
                            <span className="block truncate text-xs text-ink-soft dark:text-ink-dark-muted">{entry.url}</span>
                            <time className="block text-xs" dateTime={new Date(entry.lastVisited).toISOString()}>{new Date(entry.lastVisited).toLocaleString(locale)}</time>
                        </button>
                        <button type="button" className={button} aria-label={tr('repoDetail.deleteTitle', { title: entry.title || entry.url })} disabled={pending}
                            onClick={() => { void mutate(() => history.delete(entry.url)); }}>{tr('common.delete')}</button>
                    </li>)}
                </ul>
                <div className="flex items-center justify-between gap-2">
                    <button type="button" className={button} disabled={offset === 0} onClick={() => { ++request.current; setLoading(true); setOffset(value => Math.max(0, value - PAGE_SIZE)); }}>{tr('common.previous')}</button>
                    <span>{tr('repoDetail.offsetOffset2OfTotal', { offset: offset + 1, offset2: offset + result.entries.length, total: result.total })}</span>
                    <button type="button" className={button} disabled={offset + PAGE_SIZE >= result.total} onClick={() => { ++request.current; setLoading(true); setOffset(value => value + PAGE_SIZE); }}>{tr('common.next')}</button>
                </div>
            </>}
        </div>
    </Dialog>;
}

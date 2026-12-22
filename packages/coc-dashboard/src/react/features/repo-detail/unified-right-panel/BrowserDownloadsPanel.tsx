import { useEffect, useRef, useState } from 'react';
import { browserEngineName, type BrowserDownloadAction, type BrowserDownloadsResult, type BrowserEngine, type DesktopBrowserDownloads } from '../../../shared/file-path/browser-bridge';
import { Dialog } from '../../../ui/Dialog';
import { locale, tr } from '../../../../i18n';

const button = 'rounded-full px-3 py-1.5 text-xs font-medium hover:bg-black/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#5b4bdb] disabled:opacity-40 disabled:cursor-not-allowed dark:hover:bg-white/10';
function bytes(value: number): string {
    if (value < 1024) { return `${value} B`; }
    if (value < 1024 * 1024) { return `${(value / 1024).toFixed(1)} KB`; }
    if (value < 1024 * 1024 * 1024) { return `${(value / (1024 * 1024)).toFixed(1)} MB`; }
    return `${(value / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}
const labels = { downloading: tr('repoDetail.downloading2'), paused: tr('repoDetail.paused'), completed: tr('repoDetail.completed'), cancelled: tr('repoDetail.cancelled'), interrupted: tr('repoDetail.interrupted'), failed: tr('repoDetail.failed') };

/** Desktop-global metadata and ID-only actions; engine limitations stay visible. */
export function BrowserDownloadsPanel({ downloads, engine, desktop, onClose }: {
    downloads?: DesktopBrowserDownloads;
    engine?: BrowserEngine;
    desktop: boolean;
    onClose(): void;
}) {
    const [result, setResult] = useState<BrowserDownloadsResult | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [pending, setPending] = useState(false);
    const [loading, setLoading] = useState(!!downloads);
    const [refresh, setRefresh] = useState(0);
    const revision = useRef(0);
    const mounted = useRef(false);
    const busy = useRef(false);
    useEffect(() => { mounted.current = true; return () => { mounted.current = false; ++revision.current; }; }, []);
    useEffect(() => {
        if (!downloads) { return; }
        const request = ++revision.current;
        void downloads.query().then(reply => {
            if (mounted.current && request === revision.current) { setResult(reply); setLoading(false); }
        }, () => {
            if (mounted.current && request === revision.current) { setResult({ ok: false, reason: 'unavailable', message: tr('repoDetail.couldNotLoadDownloads') }); setLoading(false); }
        });
        return () => { ++revision.current; };
    }, [downloads, refresh]);
    useEffect(() => downloads?.onChanged(() => { ++revision.current; setRefresh(value => value + 1); }), [downloads]);
    const action = async (id: string | null, operation: BrowserDownloadAction) => {
        if (!downloads || busy.current) { return; }
        busy.current = true; setPending(true); setError(null);
        try {
            const reply = await downloads.action(id, operation);
            if (!mounted.current) { return; }
            if (!reply.ok) {setError(reply.message ?? tr('repoDetail.thisDownloadActionIsUnavailable')); }
            ++revision.current; setRefresh(value => value + 1);
        } catch { if (mounted.current) {setError(tr('repoDetail.downloadActionFailedCheckItsState')); } }
        finally { busy.current = false; if (mounted.current) {setPending(false); } }
    };
    const entries = result?.ok ? result.entries : [];
    return <Dialog open title={tr('repoDetail.downloads')} onClose={onClose} trapFocus dense className="max-w-[640px] rounded-2xl">
        <div data-native-view-overlay className="flex min-h-0 flex-col gap-3">
            <p className="text-xs text-[#616161] dark:text-[#aaa]">{tr('repoDetail.downloadsOnThisDeviceSharedBy')}</p>
            {!downloads ? <p role="status">{desktop ? tr('repoDetail.thisDesktopVersionDoesNotSupport') : tr('repoDetail.downloadManagementIsAvailableInThe')}</p> : <>
                {(engine === 'webview2' || engine === 'wkwebview') && <p role="status" className="rounded-xl bg-black/5 p-3 text-xs dark:bg-white/5">{result?.ok && result.engines[engine] ? result.engines[engine].message : tr('repoDetail.loadingEngineDownloadCapabilities', { engine: browserEngineName(engine) })}</p>}
                <div className="flex flex-wrap justify-end gap-1">
                    <button type="button" className={button} disabled={pending} onClick={() => { ++revision.current; setRefresh(value => value + 1); }}>{tr('common.refresh')}</button>
                    <button type="button" className={button} disabled={pending || !entries.some(entry => !entry.active)} onClick={() => void action(null, 'clear')}>{tr('repoDetail.clearFinishedRecords')}</button>
                </div>
                {error && <p role="alert">{error}</p>}
                {result?.ok && result.storageError && <p role="alert">{result.storageError}</p>}
                {loading && <p role="status">{tr('repoDetail.loadingDownloads')}</p>}
                {result && !result.ok && <p role="alert">{result.message ?? tr('repoDetail.couldNotLoadDownloads')}</p>}
                {result?.ok && entries.length === 0 && <p role="status" className="py-8 text-center text-[#616161] dark:text-[#aaa]">{tr('repoDetail.noDownloadsYet')}</p>}
                {entries.length > 0 && <ul aria-label={tr('repoDetail.downloads')} className="max-h-[60vh] space-y-2 overflow-y-auto">
                    {entries.map(entry => <li key={entry.id} className="min-w-0 rounded-xl border border-black/10 bg-[#fafafa] p-3 dark:border-white/10 dark:bg-[#202020]">
                        <div className="break-words text-sm font-medium" dir="auto">{entry.filename}</div>
                        <div className="mt-1 flex flex-wrap gap-x-2 text-xs text-[#616161] dark:text-[#aaa]">
                            <span className="break-all">{entry.source}</span>
                            <span>{browserEngineName(entry.engine)}</span>
                            <time dateTime={new Date(entry.started).toISOString()}>{new Date(entry.started).toLocaleString(locale)}</time>
                        </div>
                        <div className="mt-2 flex flex-wrap justify-between gap-2 text-xs">
                            <span>{labels[entry.state]}</span>
                            <span>{bytes(entry.received)}{entry.total > 0 ? ` ${tr('repoDetail.ofTotal', { total: bytes(entry.total) })}` : ` ${tr('repoDetail.sizeUnknown')}`}</span>
                        </div>
                        {entry.active && <progress aria-label={tr('repoDetail.downloadProgressForFilename', { filename: entry.filename })} className="mt-2 h-1.5 w-full accent-[#777]" max={entry.total || undefined} value={entry.total > 0 ? Math.min(entry.received, entry.total) : undefined} />}
                        {entry.state === 'interrupted' && <p className="mt-1 text-xs text-[#616161] dark:text-[#aaa]">{tr('repoDetail.transferStoppedReturnToTheSource')}</p>}
                        {entry.state === 'completed' && !entry.fileAvailable && <p className="mt-1 text-xs text-[#616161] dark:text-[#aaa]">{tr('repoDetail.fileIsMissingOrHasChanged')}</p>}
                        <div role="group" aria-label={tr('repoDetail.actionsForFilename', { filename: entry.filename })} className="mt-2 flex flex-wrap justify-end gap-1">
                            {entry.canPause && <button type="button" className={button} disabled={pending} onClick={() => void action(entry.id, 'pause')}>{tr('repoDetail.pause')}</button>}
                            {entry.canResume && <button type="button" className={button} disabled={pending} onClick={() => void action(entry.id, 'resume')}>{tr('repoDetail.resume')}</button>}
                            {entry.active && <button type="button" className={button} disabled={pending} onClick={() => void action(entry.id, 'cancel')}>{tr('common.cancel')}</button>}
                            {entry.state === 'completed' && <>
                                <button type="button" className={button} disabled={pending || !entry.fileAvailable} onClick={() => void action(entry.id, 'open')}>{tr('common.open')}</button>
                                <button type="button" className={button} disabled={pending || !entry.fileAvailable} onClick={() => void action(entry.id, 'show')}>{tr('repoDetail.showInFolder')}</button>
                            </>}
                            {!entry.active && <button type="button" className={button} disabled={pending} onClick={() => void action(entry.id, 'remove')}>{tr('repoDetail.removeRecord')}</button>}
                        </div>
                    </li>)}
                </ul>}
            </>}
        </div>
    </Dialog>;
}

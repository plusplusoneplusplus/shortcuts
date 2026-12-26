import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { browserEngineName, type BrowserEngine, type BrowserPreferences, type DesktopBrowserBridge } from '../../../shared/file-path/browser-bridge';
import { useDismiss } from '../../../hooks/ui/useDismiss';
import { useAnchoredPanelPosition } from '../../../shared/useAnchoredPanelPosition';
import { NativeViewIcon, nativeViewIconButton, nativeViewToolbarButton } from './NativeViewTab';
import { tr } from '../../../../i18n';

export function BrowserToolbarMenu({ open, onOpenChange, engine, canOpenExternal, onOpenExternal, onImportCookies, onShareSignIn, onHistory, onDownloads, bridge, gitZoom }: {
    /** Undefined uses shared URL-guest zoom; null hides zoom for other CoC pages. */
    gitZoom?: { percent: number; onChange(percent: number): void } | null;
    open: boolean;
    onOpenChange(open: boolean): void;
    engine?: BrowserEngine;
    canOpenExternal: boolean;
    onOpenExternal(): void;
    onImportCookies?: () => void;
    onShareSignIn?: () => void;
    onHistory?(): void;
    onDownloads?(): void;
    bridge?: DesktopBrowserBridge;
}) {
    const triggerRef = useRef<HTMLButtonElement>(null);
    const panelRef = useRef<HTMLDivElement>(null);
    const id = useId();
    const position = useAnchoredPanelPosition({ open, placement: 'down', triggerRef, panelRef, margin: 4 });
    const [preferences, setPreferences] = useState<BrowserPreferences | null>(null);
    const [zoomError, setZoomError] = useState<string | null>(null);
    const [zoomBusy, setZoomBusy] = useState(false);
    const [zoomUnsupported, setZoomUnsupported] = useState(false);
    const zoomPending = useRef(false);
    const zoomRequest = useRef(0);

    const usesGuestZoom = gitZoom === undefined;
    useEffect(() => {
        if (!open || !usesGuestZoom || !bridge?.setPageZoom) return;
        let disposed = false;
        const refresh = async () => {
            const request = ++zoomRequest.current;
            try {
                const result = await bridge.getPreferences();
                if (!disposed && request === zoomRequest.current) setPreferences(result);
            } catch (error) {
                if (!disposed && request === zoomRequest.current) {
                    setPreferences(null);
                    setZoomError(error instanceof Error ? error.message : tr('repoDetail.couldNotReadWebPageZoom'));
                }
            }
        };
        void refresh();
        const off = bridge.onPreferencesChanged(() => { void refresh(); });
        return () => { disposed = true; ++zoomRequest.current; off(); };
    }, [open, bridge, usesGuestZoom]);

    const zoom = gitZoom ? { percent: gitZoom.percent, min: 50, max: 200, step: 25 } : preferences?.pageZoom;
    const zoomSubject = gitZoom ? tr('repoDetail.gitReview') : tr('repoDetail.allWebPages');
    const zoomAvailable = Boolean(gitZoom) || Boolean(!zoomUnsupported && bridge?.setPageZoom && zoom
        && preferences?.engines.some(item => item.engine === (engine ?? preferences.defaultEngine) && item.available));
    const changeZoom = async (percent: number) => {
        if (gitZoom) {
            gitZoom.onChange(percent);
            return;
        }
        if (!bridge?.setPageZoom || !zoomAvailable || zoomPending.current) return;
        zoomPending.current = true;
        setZoomBusy(true);
        setZoomError(null);
        try {
            const result = await bridge.setPageZoom(percent);
            if (!result.ok) {
                setZoomError(result.message ?? tr('repoDetail.couldNotChangeWebPageZoom', { reason: result.reason }));
                if (result.reason === 'unsupported') setZoomUnsupported(true);
            }
            const request = ++zoomRequest.current;
            const next = await bridge.getPreferences();
            if (request === zoomRequest.current) setPreferences(next);
        } catch (error) {
            setZoomError(error instanceof Error ? error.message : tr('repoDetail.couldNotChangeWebPageZoom2'));
        } finally {
            zoomPending.current = false;
            setZoomBusy(false);
        }
    };

    useEffect(() => {
        if (!open) return;
        (panelRef.current?.querySelector<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)') ?? panelRef.current)?.focus();
    }, [open, canOpenExternal]);

    useDismiss(open, [triggerRef, panelRef], () => onOpenChange(false), { escape: false });

    return <>
        <button
            ref={triggerRef}
            type="button"
            className={nativeViewIconButton}
            aria-label={tr('repoDetail.browserOptions')}
            title={tr('repoDetail.browserOptions')}
            aria-haspopup="menu"
            aria-expanded={open}
            aria-controls={open ? id : undefined}
            onClick={() => onOpenChange(!open)}
            onKeyDown={event => {
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                    event.preventDefault();
                    onOpenChange(true);
                }
            }}
        >
            <NativeViewIcon><path d="M3.5 8h.01M8 8h.01M12.5 8h.01" strokeWidth="2.2" /></NativeViewIcon>
        </button>
        {open && createPortal(
            <div
                ref={panelRef}
                id={id}
                role="menu"
                aria-label={tr('repoDetail.browserOptions')}
                tabIndex={-1}
                data-native-view-overlay
                style={position}
                className="fixed z-50 w-56 max-w-[calc(100vw-8px)] max-h-[25vh] overflow-auto rounded border border-[#c8c8c8] bg-white p-1 text-xs text-[#1f1f1f] shadow-lg dark:border-line-dark dark:bg-panel-dark dark:text-ink-dark"
                onBlur={event => {
                    const next = event.relatedTarget as Node | null;
                    if (!event.currentTarget.contains(next) && !triggerRef.current?.contains(next)) onOpenChange(false);
                }}
                onKeyDown={event => {
                    if (event.key === 'Escape') {
                        event.preventDefault();
                        event.stopPropagation();
                        onOpenChange(false);
                        triggerRef.current?.focus();
                    } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
                        event.preventDefault();
                        const actions = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)')];
                        const current = actions.indexOf(document.activeElement as HTMLButtonElement);
                        const next = event.key === 'Home' ? 0 : event.key === 'End' ? actions.length - 1
                            : (current + (event.key === 'ArrowUp' ? -1 : 1) + actions.length) % actions.length;
                        actions[next]?.focus();
                    }
                }}
            >
                {onHistory && <button type="button" role="menuitem" className={`w-full text-left ${nativeViewToolbarButton}`}
                    onClick={() => { onOpenChange(false); triggerRef.current?.focus(); onHistory(); }}>{tr('repoDetail.history')}</button>}
                {onDownloads && <button type="button" role="menuitem" className={`w-full text-left ${nativeViewToolbarButton}`}
                    onClick={() => { onOpenChange(false); triggerRef.current?.focus(); onDownloads(); }}>{tr('repoDetail.downloads')}</button>}
                {engine && <div role="presentation" className="px-2 py-1 text-ink-soft dark:text-ink-dark-muted" title={tr('repoDetail.thisTabsBrowserEngine')} data-testid="browser-engine">
                    {tr('repoDetail.engineEngine', { engine: browserEngineName(engine) })}
                </div>}
                {gitZoom !== null && <div role="group" aria-label={gitZoom ? tr('repoDetail.gitReviewZoom') : tr('repoDetail.webPageZoom')} className="border-b border-[#e5e5e5] px-2 py-1 dark:border-[#333]">
                    <div className="mb-1 text-ink-soft dark:text-ink-dark-muted" title={gitZoom
                        ? tr('repoDetail.onlyTheGitReviewInThis')
                        : tr('repoDetail.allEmbeddedWebPagesInEvery')}>
                        {gitZoom ? tr('repoDetail.gitReviewZoomThisTab') : tr('repoDetail.webPageZoomAllPages')}
                    </div>
                    <div className="flex items-center gap-1">
                        <button type="button" role="menuitem" className={nativeViewToolbarButton} aria-label={tr('repoDetail.zoomOutZoomSubject', { zoomSubject })}
                            disabled={!zoomAvailable || (!gitZoom && zoomBusy) || !zoom || zoom.percent <= zoom.min}
                            onClick={() => zoom && void changeZoom(zoom.percent - zoom.step)}>-</button>
                        <span className="min-w-10 text-center" aria-live="polite" data-testid="browser-page-zoom-percent">{zoomAvailable && zoom ? `${zoom.percent}%` : tr('repoDetail.unavailable')}</span>
                        <button type="button" role="menuitem" className={nativeViewToolbarButton} aria-label={tr('repoDetail.zoomInZoomSubject', { zoomSubject })}
                            disabled={!zoomAvailable || (!gitZoom && zoomBusy) || !zoom || zoom.percent >= zoom.max}
                            onClick={() => zoom && void changeZoom(zoom.percent + zoom.step)}>+</button>
                        <button type="button" role="menuitem" className={nativeViewToolbarButton} aria-label={tr('repoDetail.resetZoomSubjectTo100', { zoomSubject })}
                            disabled={!zoomAvailable || (!gitZoom && zoomBusy) || zoom?.percent === 100}
                            onClick={() => void changeZoom(100)}>{tr('common.reset')}</button>
                    </div>
                    {!gitZoom && zoomError && <div role="alert" className="mt-1 text-[#a1260d] dark:text-danger-dark">{zoomError}</div>}
                </div>}
                <button
                    type="button"
                    role="menuitem"
                    className={`w-full whitespace-normal text-left ${nativeViewToolbarButton}`}
                    disabled={!canOpenExternal}
                    onClick={() => {
                        onOpenChange(false);
                        triggerRef.current?.focus();
                        onOpenExternal();
                    }}
                    data-testid="browser-open-external"
                >{tr('repoDetail.openInSystemBrowser')}</button>
                {onImportCookies && <button type="button" role="menuitem" className={`w-full text-left ${nativeViewToolbarButton}`}
                    onClick={() => { onOpenChange(false); onImportCookies(); }} data-testid="browser-import-cookies">{tr('repoDetail.importCookies2')}</button>}
                {onShareSignIn && <button type="button" role="menuitem" className={`w-full text-left ${nativeViewToolbarButton}`}
                    onClick={() => { onOpenChange(false); triggerRef.current?.focus(); onShareSignIn(); }} data-testid="browser-share-sign-in">{tr('repoDetail.shareSignInWithServer')}</button>}
            </div>, document.body)}
    </>;
}

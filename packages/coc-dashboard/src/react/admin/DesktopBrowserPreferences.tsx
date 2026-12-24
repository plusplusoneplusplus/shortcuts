import { useCallback, useEffect, useRef, useState } from 'react';
import { browserEngineName, desktopBrowserBridge, openUrlInSystemBrowser, WEBVIEW2_INSTALL_URL, type BrowserEngine, type BrowserPreferences, type DesktopBrowserHistory, type BrowserOperationResult } from '../shared/file-path/browser-bridge';
import { SettingsCard } from './SettingsCard';
import { useAdminLocalBadge } from './adminTarget';
import { AdminRow, AdminToggle } from './adminControls';
import { tr } from '../../i18n';

/** Admin → Browser page sections, each the DOM id of a group the jump bar scrolls to. */
interface BrowserSection { id: string; label: string }

/**
 * Sections in page order: the desktop-installation groups (or their single availability notice outside the desktop
 * app), then the registry groups the "Browser features" card renders as `browser-group-<groupId>`.
 */
export function getBrowserSections(bridge = desktopBrowserBridge()): BrowserSection[] {
    const desktop: BrowserSection[] = !bridge
        ? [{ id: 'browser-group-desktop', label: tr('admin.desktopData') }]
        : [
            { id: 'browser-group-engine', label: tr('admin.engine') },
            { id: 'browser-group-profiles', label: tr('admin.profilesSignIns') },
            ...(bridge.history ? [{ id: 'browser-group-history', label: tr('admin.history') }] : []),
        ];
    return [
        ...desktop,
        { id: 'browser-group-browserAutomation', label: tr('admin.aiBrowserControl') },
        { id: 'browser-group-browserPages', label: tr('admin.pagesSearch') },
    ];
}

/** Compact in-page navigation for the Browser page's grouped sections. */
export function BrowserSectionNav() {
    return (
        <nav className="ar-section-jump" aria-label={tr('admin.browserSections')} data-testid="browser-section-nav">
            {getBrowserSections().map(section => (
                <button
                    key={section.id}
                    type="button"
                    className="ar-btn ar-btn-ghost ar-btn-sm"
                    onClick={() => document.getElementById(section.id)?.scrollIntoView({ block: 'start', behavior: 'smooth' })}
                    data-testid={`browser-jump-${section.id}`}
                >
                    {section.label}
                </button>
            ))}
        </nav>
    );
}

function BrowserGroup({ id, heading, children }: { id: string; heading: string; children: React.ReactNode }) {
    return (
        <div className="ar-feature-group" id={id} data-testid={id}>
            <div className="ar-feature-group-head">{heading}</div>
            {children}
        </div>
    );
}

const DESKTOP_CARD_DESCRIPTION = tr('admin.browserEnginesSignInsAndHistory');

export function DesktopBrowserPreferences() {
    // Desktop installation data: stays local whichever machine Admin configures.
    const localBadge = useAdminLocalBadge(tr('admin.badgeGlobal'));
    const bridge = desktopBrowserBridge();
    const [preferences, setPreferences] = useState<BrowserPreferences | null>(null);
    const [busy, setBusy] = useState<BrowserEngine | 'select' | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const mounted = useRef(false);
    const generation = useRef(0);

    useEffect(() => {
        if (!bridge) { return; }
        mounted.current = true;
        const load = () => {
            const current = ++generation.current;
            void bridge.getPreferences().then(value => {
                if (mounted.current && current === generation.current) { setPreferences(value); }
            }).catch(error => {
                if (mounted.current && current === generation.current) { setError(error instanceof Error ? error.message : tr('admin.couldNotLoadDesktopBrowserPreferences')); }
            });
        };
        load();
        const off = bridge.onPreferencesChanged(load);
        return () => { mounted.current = false; generation.current++; off(); };
    }, [bridge]);

    if (!bridge) {
        return (
            <SettingsCard title={tr('admin.desktopPreferences')} badge={tr('admin.desktopOnly')} description={DESKTOP_CARD_DESCRIPTION} data-testid="desktop-browser-preferences">
                <BrowserGroup id="browser-group-desktop" heading={tr('admin.desktopData')}>
                    <p role="status" className="ar-muted" data-testid="desktop-browser-unavailable">
                        {tr('admin.engineProfileAndHistorySettingsAre')}
                    </p>
                </BrowserGroup>
            </SettingsCard>
        );
    }
    const operate = async (kind: BrowserEngine | 'select', action: () => Promise<BrowserOperationResult>, success: string) => {
        setBusy(kind);
        setError(null);
        setNotice(null);
        try {
            const result = await action();
            if (!mounted.current) { return; }
            if (result.ok) {
                setNotice(success);
                const value = await bridge.getPreferences();
                if (mounted.current) { setPreferences(value); }
            } else if (result.reason !== 'cancelled') { setError(result.message ?? tr('admin.browserOperationFailedReasonRetryExplicitly', { reason: result.reason })); }
        } catch (error) {
            if (mounted.current) { setError(error instanceof Error ? error.message : tr('admin.desktopBrowserOperationFailed')); }
        } finally { if (mounted.current) { setBusy(null); } }
    };

    return (
        <SettingsCard title={tr('admin.desktopPreferences')} badge={localBadge} description={DESKTOP_CARD_DESCRIPTION} data-testid="desktop-browser-preferences">
            {!preferences ? <p role="status" className="ar-muted">{tr('admin.loadingBrowserEngines')}</p> : (
                <>
                    <BrowserGroup id="browser-group-engine" heading={tr('admin.engine')}>
                        <AdminRow name={tr('admin.defaultBrowserEngine')} hint={tr('admin.savedImmediatelyAppliesToNewTabs')}>
                            <select
                                aria-label={tr('admin.defaultBrowserEngine')} className="ar-select"
                                value={preferences.defaultEngine} disabled={busy !== null}
                                onChange={event => {
                                    const engine = event.target.value;
                                    if (engine === 'electron' || engine === 'webview2' || engine === 'wkwebview') { void operate('select', () => bridge.setDefaultEngine(engine), tr('admin.defaultBrowserEngineSavedExistingTabs')); }
                                }}
                            >
                                {preferences.engines.filter(engine => engine.reason !== 'unsupported-platform').map(engine => (
                                    <option key={engine.engine} value={engine.engine}>{browserEngineName(engine.engine)}{engine.available ? '' : ` ${tr('admin.unavailable')}`}</option>
                                ))}
                            </select>
                            {preferences.defaultFallback && (
                                <p role="status" className="ar-muted" data-testid="desktop-browser-default-fallback">{preferences.defaultFallback}</p>
                            )}
                        </AdminRow>
                        {preferences.clickOnce && bridge.setClickOnce && (
                            <AdminRow name={tr('admin.windowsClickOnce')} hint={tr('admin.appliesToNewTabsHttpsDeployment')}>
                                <AdminToggle aria-label={tr('admin.windowsClickOnce')} checked={preferences.clickOnce.enabled}
                                    disabled={busy !== null || !preferences.clickOnce.supported}
                                    onChange={enabled => { void operate('select', () => bridge.setClickOnce!(enabled), tr('admin.clickOncePreferenceSavedOpenANew')); }} />
                            </AdminRow>
                        )}
                    </BrowserGroup>
                    <BrowserGroup id="browser-group-profiles" heading={tr('admin.profilesSignIns')}>
                        {preferences.engines.map(engine => (
                            <AdminRow key={engine.engine} name={tr('admin.engineBrowserData', { engine: browserEngineName(engine.engine) })}
                                hint={engine.message ?? tr('admin.separatePersistentCookiesCacheAndSite')}>
                                {engine.reason === 'missing-runtime' && (
                                    <button className="ar-btn ar-btn-ghost ar-btn-sm" type="button" onClick={() => {
                                        void openUrlInSystemBrowser(WEBVIEW2_INSTALL_URL).then(ok => { if (!ok && mounted.current) { setError(tr('admin.couldNotOpenTheOfficialWebView2')); } });
                                    }}>{tr('admin.getWebView2Runtime')}</button>
                                )}
                                {engine.reason !== 'unsupported-platform' && (
                                    <button className="ar-btn ar-btn-danger-outline ar-btn-sm" type="button"
                                        disabled={busy !== null || preferences.clearing.includes(engine.engine)}
                                        onClick={() => { void operate(engine.engine, () => bridge.clearData(engine.engine), tr('admin.engineBrowserDataClearedAcrossAll', { engine: browserEngineName(engine.engine) })); }}>
                                        {busy === engine.engine || preferences.clearing.includes(engine.engine) ? tr('admin.clearing') : tr('admin.clearEngineData', { engine: browserEngineName(engine.engine) })}
                                    </button>
                                )}
                            </AdminRow>
                        ))}
                    </BrowserGroup>
                </>
            )}
            {bridge.history && (
                <BrowserGroup id="browser-group-history" heading={tr('admin.history')}>
                    <DesktopHistoryRecording history={bridge.history} />
                </BrowserGroup>
            )}
            {error && <p role="alert" style={{ color: 'var(--ar-danger)' }}>{error}</p>}
            {notice && <p role="status" className="ar-muted">{notice}</p>}
        </SettingsCard>
    );
}

function DesktopHistoryRecording({ history }: { history: DesktopBrowserHistory }) {
    const [recording, setRecording] = useState<boolean | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [storageError, setStorageError] = useState<string | null>(null);
    const mounted = useRef(false);
    const revision = useRef(0);
    const operating = useRef(false);
    const load = useCallback(async () => {
        const current = ++revision.current;
        try {
            const result = await history.query('', 0, 1);
            if (!mounted.current || current !== revision.current) { return; }
            if (result.ok) {
                setRecording(result.recording);
                setStorageError(result.storageError);
                setError(null);
            } else {
                setError(result.message ?? tr('admin.couldNotLoadHistoryRecordingReason', { reason: result.reason }));
            }
        } catch (error) {
            if (mounted.current && current === revision.current) {
                setError(error instanceof Error ? error.message : tr('admin.couldNotLoadHistoryRecording'));
            }
        }
    }, [history]);

    useEffect(() => {
        mounted.current = true;
        void load();
        const off = history.onChanged(() => { void load(); });
        return () => { mounted.current = false; revision.current++; off(); };
    }, [history, load]);

    const changeRecording = async (enabled: boolean) => {
        if (operating.current) { return; }
        operating.current = true;
        setBusy(true);
        setError(null);
        // Pending reads cannot overwrite the result of this mutation.
        revision.current++;
        try {
            const result = await history.setRecording(enabled);
            if (!mounted.current) { return; }
            if (result.ok) { await load(); }
            else { setError(result.message ?? tr('admin.couldNotSaveHistoryRecordingReason', { reason: result.reason })); }
        } catch (error) {
            if (mounted.current) {
                setError(error instanceof Error ? error.message : tr('admin.couldNotSaveHistoryRecording'));
            }
        } finally {
            operating.current = false;
            if (mounted.current) { setBusy(false); }
        }
    };

    return (
        <>
            <AdminRow name={tr('admin.recordBrowserHistory')} hint={tr('admin.savedOnThisDesktopAcrossAll')}>
                {recording === null ? <span role="status" className="ar-muted">{error ? tr('admin.historyRecordingUnavailable') : tr('admin.loadingHistoryRecording')}</span> : (
                    <AdminToggle aria-label={tr('admin.recordBrowserHistory')} checked={recording} disabled={busy}
                        onChange={enabled => { void changeRecording(enabled); }} />
                )}
            </AdminRow>
            {storageError && <p role="alert" style={{ color: 'var(--ar-danger)' }}>{tr('admin.historyCouldNotBeSavedStorageError', { storageError })}</p>}
            {error && (
                <p role="alert" style={{ color: 'var(--ar-danger)' }}>
                    {error} <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" disabled={busy}
                        onClick={() => { void load(); }}>{tr('admin.retryHistoryRecording')}</button>
                </p>
            )}
        </>
    );
}

/**
 * Admin → Voice: one-click whisper.cpp model downloads and the model picker.
 *
 * "Download" starts the download on the server (it keeps going if this page closes) and a progress bar fills in while
 * it runs. The first model downloaded while the selected one is missing is selected automatically, so setup is a
 * single click.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Code, ConnectError } from '@connectrpc/connect';
import { ServerService, type Voice } from '@plusplusoneplusplus/coc-api';
import { getSpaCocClientErrorMessage } from '../api/cocClient';
import { createRpcClient } from '../api/rpc';
import { SettingsCard } from './SettingsCard';
import { AdminRow } from './adminControls';
import { useAdminServer } from './adminTarget';
import { updateServerConfig } from '../api/settings';
import { startLiveRead } from '../api/liveRead';
import { tr } from '../../i18n';
import { Tr } from '../../i18n/Tr';

const POLL_MS = 1000;

export function formatModelSize(mb: number): string {
    return mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

/** Percent done (0–100) of a download, or undefined when the total is unknown. */
export function downloadPercent(download: { receivedBytes: bigint | number; totalBytes?: bigint | number }, fallbackMB?: number): number | undefined {
    const total = Number(download.totalBytes) || (fallbackMB ? fallbackMB * 1024 * 1024 : 0);
    if (!total) return undefined;
    return Math.max(0, Math.min(100, Math.floor((Number(download.receivedBytes) / total) * 100)));
}

/**
 * Which model to select automatically after downloads finish: the first newly
 * downloaded model, but only while the selected model is not on disk.
 */
export function pickAutoSelect(data: { model: string; models: readonly { id: string; downloaded: boolean }[] }, requested: ReadonlySet<string>): string | undefined {
    const selected = data.models.find(m => m.id === data.model);
    if (selected?.downloaded) return undefined;
    return data.models.find(m => requested.has(m.id) && m.downloaded)?.id;
}

interface VoiceModelsCardProps {
    addToast: (message: string, type: 'success' | 'error') => void;
}

export function VoiceModelsCard({ addToast }: VoiceModelsCardProps) {
    const adminServer = useAdminServer();
    const rpc = useCallback(() => createRpcClient(ServerService, adminServer), [adminServer]);
    const [data, setData] = useState<Voice | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const mounted = useRef(false);
    /** Models this page asked to download, for the one-click auto-select. */
    const requested = useRef(new Set<string>());

    const select = useCallback(async (model: string) => {
        setBusy(model);
        try {
            await updateServerConfig({ 'voice.model': model }, adminServer.client);
            if (!mounted.current) return;
            setData(prev => (prev ? { ...prev, model } : prev));
            addToast(tr('admin.voiceDictationNowUsesModel', { model }), 'success');
        } catch (err) {
            addToast(getSpaCocClientErrorMessage(err, tr('admin.couldNotSelectTheModel')), 'error');
        } finally {
            if (mounted.current) setBusy(null);
        }
    }, [adminServer, addToast]);

    const apply = useCallback((next: Voice | undefined) => {
        if (!next) return;
        setData(next);
        setError(null);
        for (const m of next.models) {
            if (!requested.current.has(m.id) || m.download) continue;
            if (m.error) {
                requested.current.delete(m.id);
                addToast(tr('admin.downloadOfIdFailedError', { id: m.id, error: m.error }), 'error');
            }
        }
        const auto = pickAutoSelect(next, requested.current);
        for (const m of next.models) if (m.downloaded) requested.current.delete(m.id);
        if (auto) void select(auto);
    }, [addToast, select]);

    const load = useCallback(async () => {
        try {
            const next = (await rpc().getServer({ readMask: { paths: ['voice'] } })).server?.voice;
            if (mounted.current) apply(next);
        } catch (err) {
            if (mounted.current) setError(tr('admin.couldNotLoadVoiceModelsMessage', { message: (err as Error).message }));
        }
    }, [rpc, apply]);

    useEffect(() => {
        mounted.current = true;
        void load();
        return () => { mounted.current = false; };
    }, [load]);

    const installing = data?.install?.status === 'running';
    const downloading = !!data?.models.some(m => m.download) || installing;
    // Tell the person once when an install they started here finishes.
    const sawInstallRunning = useRef(false);
    useEffect(() => {
        if (installing) { sawInstallRunning.current = true; return; }
        if (!sawInstallRunning.current || !data?.install) return;
        sawInstallRunning.current = false;
        if (data.install.status === 'done') addToast(tr('admin.whisperCppInstalled'), 'success');
    }, [installing, data?.install, addToast]);

    const install = async () => {
        setBusy('install');
        try {
            const next = (await rpc().installVoice({})).voice;
            if (mounted.current) apply(next);
        } catch (err) {
            // An install already running: show its progress.
            if (err instanceof ConnectError && err.code === Code.AlreadyExists) { await load(); return; }
            if (mounted.current) setError(tr('admin.couldNotStartTheInstallMessage', { message: (err as Error).message }));
        } finally {
            if (mounted.current) setBusy(null);
        }
    };
    useEffect(() => {
        if (!downloading) return;
        return startLiveRead({ read: load, everyMs: POLL_MS, readNow: false, inAdmin: true }).stop;
    }, [downloading, load]);

    const download = async (model: string) => {
        setBusy(model);
        requested.current.add(model);
        try {
            const next = (await rpc().installVoice({ model })).voice;
            if (mounted.current) apply(next);
        } catch (err) {
            requested.current.delete(model);
            if (mounted.current) setError(tr('admin.couldNotStartTheDownloadMessage', { message: (err as Error).message }));
        } finally {
            if (mounted.current) setBusy(null);
        }
    };

    const remove = async (model: string) => {
        setBusy(model);
        try {
            const next = (await rpc().deleteVoiceModel({ model })).voice;
            if (mounted.current) apply(next);
        } catch (err) {
            if (mounted.current) setError(tr('admin.couldNotDeleteModelMessage', { model, message: (err as Error).message }));
        } finally {
            if (mounted.current) setBusy(null);
        }
    };

    return (
        <SettingsCard
            title={tr('admin.speechModels')}
            description={tr('admin.whisperCppModelsRunOnThis')}
            badge={tr('admin.badgeGlobal')}
            data-testid="voice-models"
        >
            {data?.engine === 'foundry-local' && (
                <div className="ar-section">
                    <p className="ar-muted" data-testid="voice-models-foundry-note">
                        {tr('admin.theEngineIsFoundryLocalSo')}
                    </p>
                </div>
            )}
            {data?.problem && data && (
                <div className="ar-section" data-testid="voice-models-binary-missing">
                    <p style={{ color: 'var(--ar-danger)' }}>{tr('admin.whisperCppIsNotInstalledOn')}</p>
                    {data.installer && data.installer !== 'none' && (
                        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', margin: '6px 0' }}>
                            <button
                                type="button"
                                className="ar-btn ar-btn-primary ar-btn-sm"
                                disabled={installing || busy !== null}
                                onClick={() => { void install(); }}
                                data-testid="voice-install"
                            >
                                {installing ? tr('admin.installing2') : data.install?.status === 'failed' ? tr('admin.retryInstall') : tr('admin.installWhisperCpp')}
                            </button>
                            {installing && data.install && (
                                <span className="ar-muted" role="status" data-testid="voice-install-status">
                                    {data.install.step}
                                    {data.install.receivedBytes > 0n && (() => {
                                        const pct = downloadPercent(data.install!);
                                        return pct !== undefined ? ` ${pct}%` : '';
                                    })()}
                                </span>
                            )}
                        </div>
                    )}
                    {data.install?.status === 'failed' && data.install.error && (
                        <p style={{ color: 'var(--ar-danger)' }} data-testid="voice-install-error">{tr('admin.installFailedError', { error: data.install.error })}</p>
                    )}
                    <p className="ar-muted">
                        {data.installer === 'zip' && <>{tr('admin.installDownloadsTheOfficialWhisperCpp')}{' '}</>}
                        {data.installer === 'brew' && <><Tr k="admin.installRunsBrewInstallWhisperCpp" vars={{ homebrewInstallCommand: data.homebrewInstallCommand }} tags={{ code: <code className="ar-mono" /> }} />{' '}</>}
                        {(data.installer || 'none') === 'none' && <><Tr k="admin.installWhisperCppWithYourPackage" tags={{ code: <code className="ar-mono" /> }} />{' '}</>}
                    </p>
                    <button
                        type="button"
                        className="ar-btn ar-btn-sm"
                        disabled={installing}
                        onClick={() => { void load(); }}
                        data-testid="voice-models-check-again"
                    >
                        {tr('admin.checkAgain')}
                    </button>
                </div>
            )}
            {data?.binary && (
                <div className="ar-section">
                    <p className="ar-muted" data-testid="voice-models-binary"><Tr k="admin.whisperCppFoundAtBinary" vars={{ binary: data.binary }} tags={{ code: <code className="ar-mono" /> }} /></p>
                </div>
            )}
            {data === null && !error && <p role="status" className="ar-muted">{tr('admin.loadingSpeechModels')}</p>}
            {data?.models.map(m => {
                const inUse = data.model === m.id;
                const pct = m.download ? downloadPercent(m.download, m.sizeMb) : undefined;
                const size = formatModelSize(m.sizeBytes ? Number(m.sizeBytes) / (1024 * 1024) : m.sizeMb);
                return (
                    <AdminRow
                        key={m.id}
                        name={<>
                            {m.id}
                            {m.recommended && <span className="ar-badge" style={{ marginLeft: 8 }}>{tr('admin.recommended')}</span>}
                            {inUse && <span className="ar-badge" style={{ marginLeft: 8 }} data-testid={`voice-model-in-use-${m.id}`}>{tr('admin.inUse')}</span>}
                        </>}
                        hint={<>
                            {size} · {m.englishOnly ? tr('admin.englishOnly') : tr('admin.multilingual')} · {m.note}
                            {m.download && (
                                <span style={{ display: 'block', marginTop: 6 }}>
                                    <progress
                                        max={100}
                                        value={pct}
                                        style={{ width: '100%', maxWidth: 320 }}
                                        aria-label={tr('admin.downloadingId', { id: m.id })}
                                        data-testid={`voice-model-progress-${m.id}`}
                                    />
                                    <span className="ar-muted" style={{ marginLeft: 8 }}>
                                        {pct !== undefined ? `${pct}%` : formatModelSize(Number(m.download.receivedBytes) / (1024 * 1024))}
                                    </span>
                                </span>
                            )}
                            {m.error && !m.download && <span style={{ display: 'block', color: 'var(--ar-danger)' }}>{tr('admin.lastDownloadFailedError', { error: m.error })}</span>}
                        </>}
                        keywords="voice dictation whisper speech model download"
                        data-testid={`voice-model-${m.id}`}
                    >
                        <div style={{ display: 'flex', gap: 6 }}>
                            {!m.downloaded && !m.download && (
                                <button
                                    type="button"
                                    className="ar-btn ar-btn-primary ar-btn-sm"
                                    disabled={busy !== null}
                                    onClick={() => { void download(m.id); }}
                                    data-testid={`voice-model-download-${m.id}`}
                                >
                                    {tr('common.download')}
                                </button>
                            )}
                            {m.download && (
                                <button type="button" className="ar-btn ar-btn-sm" disabled>{tr('admin.downloading')}</button>
                            )}
                            {m.downloaded && !inUse && (
                                <button
                                    type="button"
                                    className="ar-btn ar-btn-primary ar-btn-sm"
                                    disabled={busy !== null}
                                    onClick={() => { void select(m.id); }}
                                    data-testid={`voice-model-use-${m.id}`}
                                >
                                    {tr('admin.use')}
                                </button>
                            )}
                            {m.downloaded && !inUse && (
                                <button
                                    type="button"
                                    className="ar-btn ar-btn-danger-outline ar-btn-sm"
                                    disabled={busy !== null}
                                    aria-label={tr('admin.deleteId', { id: m.id })}
                                    onClick={() => { void remove(m.id); }}
                                    data-testid={`voice-model-delete-${m.id}`}
                                >
                                    {tr('common.delete')}
                                </button>
                            )}
                        </div>
                    </AdminRow>
                );
            })}
            {error && <p role="alert" style={{ color: 'var(--ar-danger)' }}>{error}</p>}
        </SettingsCard>
    );
}

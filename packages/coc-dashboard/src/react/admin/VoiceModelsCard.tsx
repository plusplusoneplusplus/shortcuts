/**
 * Admin → Voice: one-click whisper.cpp model downloads and the model picker.
 *
 * Each model row shows its size and state. "Download" starts the download on
 * the server (it keeps going if this page closes) and a progress bar fills in
 * while it runs. Once a model is on disk, "Use" makes it the dictation model.
 * The first model downloaded while the selected one is missing is selected
 * automatically, so setup is a single click.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { getSpaCocClientErrorMessage } from '../api/cocClient';
import { SettingsCard } from './SettingsCard';
import { AdminRow } from './adminControls';
import { useAdminServer } from './adminTarget';
import { updateServerConfig } from '../api/settings';

const MODELS_PATH = '/api/voice/models';
const POLL_MS = 1000;

export interface VoiceModelDownload {
    receivedBytes: number;
    totalBytes?: number;
}

export interface VoiceModelEntry {
    id: string;
    sizeMB: number;
    englishOnly: boolean;
    note: string;
    recommended: boolean;
    downloaded: boolean;
    sizeBytes?: number;
    download?: VoiceModelDownload;
    error?: string;
}

export interface VoiceInstallState {
    status: 'running' | 'failed' | 'done';
    step: string;
    receivedBytes?: number;
    totalBytes?: number;
    error?: string;
}

export interface VoiceModelsResponse {
    selected: string;
    engine: 'whisper-cpp' | 'foundry-local';
    binary?: string;
    problem?: string;
    installer?: 'zip' | 'brew' | 'none';
    homebrewInstallCommand?: string;
    install?: VoiceInstallState;
    models: VoiceModelEntry[];
}

export function formatModelSize(mb: number): string {
    return mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

/** Percent done (0–100) of a download, or undefined when the total is unknown. */
export function downloadPercent(download: VoiceModelDownload, fallbackMB?: number): number | undefined {
    const total = download.totalBytes ?? (fallbackMB ? fallbackMB * 1024 * 1024 : undefined);
    if (!total) return undefined;
    return Math.max(0, Math.min(100, Math.floor((download.receivedBytes / total) * 100)));
}

/**
 * Which model to select automatically after downloads finish: the first newly
 * downloaded model, but only while the selected model is not on disk.
 */
export function pickAutoSelect(data: VoiceModelsResponse, requested: ReadonlySet<string>): string | undefined {
    const selected = data.models.find(m => m.id === data.selected);
    if (selected?.downloaded) return undefined;
    return data.models.find(m => requested.has(m.id) && m.downloaded)?.id;
}

interface VoiceModelsCardProps {
    addToast: (message: string, type: 'success' | 'error') => void;
}

export function VoiceModelsCard({ addToast }: VoiceModelsCardProps) {
    const adminServer = useAdminServer();
    const [data, setData] = useState<VoiceModelsResponse | null>(null);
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
            setData(prev => (prev ? { ...prev, selected: model } : prev));
            addToast(`Voice dictation now uses ${model}`, 'success');
        } catch (err) {
            addToast(getSpaCocClientErrorMessage(err, 'Could not select the model'), 'error');
        } finally {
            if (mounted.current) setBusy(null);
        }
    }, [adminServer, addToast]);

    const apply = useCallback((next: VoiceModelsResponse) => {
        setData(next);
        setError(null);
        for (const m of next.models) {
            if (!requested.current.has(m.id) || m.download) continue;
            if (m.error) {
                requested.current.delete(m.id);
                addToast(`Download of ${m.id} failed: ${m.error}`, 'error');
            }
        }
        const auto = pickAutoSelect(next, requested.current);
        for (const m of next.models) if (m.downloaded) requested.current.delete(m.id);
        if (auto) void select(auto);
    }, [addToast, select]);

    const load = useCallback(async () => {
        try {
            const res = await adminServer.fetch(adminServer.resolveUrl(MODELS_PATH));
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const next = await res.json() as VoiceModelsResponse;
            if (mounted.current) apply(next);
        } catch (err) {
            if (mounted.current) setError(`Could not load voice models: ${(err as Error).message}`);
        }
    }, [adminServer, apply]);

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
        if (data.install.status === 'done') addToast('whisper.cpp installed', 'success');
    }, [installing, data?.install, addToast]);

    const install = async () => {
        setBusy('install');
        try {
            const res = await adminServer.fetch(adminServer.resolveUrl('/api/voice/install'), { method: 'POST' });
            if (!res.ok && res.status !== 409) throw new Error(`HTTP ${res.status}`);
            if (res.ok && mounted.current) apply(await res.json() as VoiceModelsResponse);
            else await load();
        } catch (err) {
            if (mounted.current) setError(`Could not start the install: ${(err as Error).message}`);
        } finally {
            if (mounted.current) setBusy(null);
        }
    };
    useEffect(() => {
        if (!downloading) return;
        const timer = setInterval(() => { void load(); }, POLL_MS);
        return () => clearInterval(timer);
    }, [downloading, load]);

    const download = async (model: string) => {
        setBusy(model);
        requested.current.add(model);
        try {
            const res = await adminServer.fetch(adminServer.resolveUrl(`${MODELS_PATH}/download`), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ model }),
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            if (mounted.current) apply(await res.json() as VoiceModelsResponse);
        } catch (err) {
            requested.current.delete(model);
            if (mounted.current) setError(`Could not start the download: ${(err as Error).message}`);
        } finally {
            if (mounted.current) setBusy(null);
        }
    };

    const remove = async (model: string) => {
        setBusy(model);
        try {
            const res = await adminServer.fetch(adminServer.resolveUrl(`${MODELS_PATH}/${encodeURIComponent(model)}`), { method: 'DELETE' });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            if (mounted.current) apply(await res.json() as VoiceModelsResponse);
        } catch (err) {
            if (mounted.current) setError(`Could not delete ${model}: ${(err as Error).message}`);
        } finally {
            if (mounted.current) setBusy(null);
        }
    };

    return (
        <SettingsCard
            title="Speech models"
            description="whisper.cpp models run on this machine. Click Download, and the first model you download is used automatically. Bigger models are more accurate but slower."
            badge="Global"
            data-testid="voice-models"
        >
            {data?.engine === 'foundry-local' && (
                <div className="ar-section">
                    <p className="ar-muted" data-testid="voice-models-foundry-note">
                        The engine is Foundry Local, so these models are not used. Switch the engine to whisper.cpp to use them.
                    </p>
                </div>
            )}
            {data?.problem && data && (
                <div className="ar-section" data-testid="voice-models-binary-missing">
                    <p style={{ color: 'var(--ar-danger)' }}>whisper.cpp is not installed on this machine, so dictation can't run yet.</p>
                    {data.installer && data.installer !== 'none' && (
                        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', margin: '6px 0' }}>
                            <button
                                type="button"
                                className="ar-btn ar-btn-primary ar-btn-sm"
                                disabled={installing || busy !== null}
                                onClick={() => { void install(); }}
                                data-testid="voice-install"
                            >
                                {installing ? 'Installing...' : data.install?.status === 'failed' ? 'Retry install' : 'Install whisper.cpp'}
                            </button>
                            {installing && data.install && (
                                <span className="ar-muted" role="status" data-testid="voice-install-status">
                                    {data.install.step}
                                    {data.install.receivedBytes !== undefined && (() => {
                                        const pct = downloadPercent({ receivedBytes: data.install!.receivedBytes!, totalBytes: data.install!.totalBytes });
                                        return pct !== undefined ? ` ${pct}%` : '';
                                    })()}
                                </span>
                            )}
                        </div>
                    )}
                    {data.install?.status === 'failed' && data.install.error && (
                        <p style={{ color: 'var(--ar-danger)' }} data-testid="voice-install-error">Install failed: {data.install.error}</p>
                    )}
                    <p className="ar-muted">
                        {data.installer === 'zip' && <>Install downloads the official whisper.cpp build for Windows into the CoC data folder. </>}
                        {data.installer === 'brew' && <>Install runs <code className="ar-mono">brew install whisper-cpp</code>. It needs Homebrew; to install Homebrew, run <code className="ar-mono">{data.homebrewInstallCommand}</code> in Terminal. </>}
                        {(data.installer ?? 'none') === 'none' && <>Install whisper.cpp with your package manager (for example <code className="ar-mono">brew install whisper-cpp</code>), or set voice.whisperPath in the CoC config. </>}
                    </p>
                    <button
                        type="button"
                        className="ar-btn ar-btn-sm"
                        disabled={installing}
                        onClick={() => { void load(); }}
                        data-testid="voice-models-check-again"
                    >
                        Check again
                    </button>
                </div>
            )}
            {data?.binary && (
                <div className="ar-section">
                    <p className="ar-muted" data-testid="voice-models-binary">whisper.cpp found at <code className="ar-mono">{data.binary}</code>.</p>
                </div>
            )}
            {data === null && !error && <p role="status" className="ar-muted">Loading speech models...</p>}
            {data?.models.map(m => {
                const inUse = data.selected === m.id;
                const pct = m.download ? downloadPercent(m.download, m.sizeMB) : undefined;
                const size = formatModelSize(m.sizeBytes ? m.sizeBytes / (1024 * 1024) : m.sizeMB);
                return (
                    <AdminRow
                        key={m.id}
                        name={<>
                            {m.id}
                            {m.recommended && <span className="ar-badge" style={{ marginLeft: 8 }}>recommended</span>}
                            {inUse && <span className="ar-badge" style={{ marginLeft: 8 }} data-testid={`voice-model-in-use-${m.id}`}>in use</span>}
                        </>}
                        hint={<>
                            {size} · {m.englishOnly ? 'English only' : 'multilingual'} · {m.note}
                            {m.download && (
                                <span style={{ display: 'block', marginTop: 6 }}>
                                    <progress
                                        max={100}
                                        value={pct}
                                        style={{ width: '100%', maxWidth: 320 }}
                                        aria-label={`Downloading ${m.id}`}
                                        data-testid={`voice-model-progress-${m.id}`}
                                    />
                                    <span className="ar-muted" style={{ marginLeft: 8 }}>
                                        {pct !== undefined ? `${pct}%` : formatModelSize(m.download.receivedBytes / (1024 * 1024))}
                                    </span>
                                </span>
                            )}
                            {m.error && !m.download && <span style={{ display: 'block', color: 'var(--ar-danger)' }}>Last download failed: {m.error}</span>}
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
                                    Download
                                </button>
                            )}
                            {m.download && (
                                <button type="button" className="ar-btn ar-btn-sm" disabled>Downloading...</button>
                            )}
                            {m.downloaded && !inUse && (
                                <button
                                    type="button"
                                    className="ar-btn ar-btn-primary ar-btn-sm"
                                    disabled={busy !== null}
                                    onClick={() => { void select(m.id); }}
                                    data-testid={`voice-model-use-${m.id}`}
                                >
                                    Use
                                </button>
                            )}
                            {m.downloaded && !inUse && (
                                <button
                                    type="button"
                                    className="ar-btn ar-btn-danger-outline ar-btn-sm"
                                    disabled={busy !== null}
                                    aria-label={`Delete ${m.id}`}
                                    onClick={() => { void remove(m.id); }}
                                    data-testid={`voice-model-delete-${m.id}`}
                                >
                                    Delete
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

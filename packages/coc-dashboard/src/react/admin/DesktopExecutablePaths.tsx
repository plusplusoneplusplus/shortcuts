/**
 * Admin → Server: installation-wide executable search paths of the CoC desktop app.
 *
 * A Finder/Dock-launched desktop app inherits a short PATH, so the local server it starts cannot find tools such as
 * Homebrew's `gh`. These folders are added after the inherited PATH of that server and every process it runs. They
 * are saved by the desktop main process (never on a server or per workspace) and apply the next time the app starts
 * its own server.
 */
import { useEffect, useRef, useState } from 'react';
import { SettingsCard } from './SettingsCard';
import { useAdminLocalBadge } from './adminTarget';
import { AdminRow } from './adminControls';
import { tr } from '../../i18n';

export interface ExecutablePathsState {
    paths: string[];
    custom: boolean;
    defaults: string[];
    platform: string;
    server: { ownership: 'owned' | 'external' | 'starting'; appliedPaths: string[] | null };
    restartRequired: boolean;
}

export type ExecutablePathsSaveResult =
    | { ok: true; state: ExecutablePathsState }
    | { ok: false; reason: string; message?: string; errors?: { index: number | null; message: string }[] };

export interface DesktopExecutablePathsBridge {
    get(): Promise<ExecutablePathsState>;
    set(paths: string[] | null): Promise<ExecutablePathsSaveResult>;
}

/** The desktop preload bridge, or undefined in a browser or an older desktop build. */
export function desktopExecutablePathsBridge(): DesktopExecutablePathsBridge | undefined {
    if (typeof window === 'undefined') return undefined;
    const bridge = (window as unknown as { cocDesktop?: { executablePaths?: DesktopExecutablePathsBridge } }).cocDesktop?.executablePaths;
    return bridge && typeof bridge.get === 'function' && typeof bridge.set === 'function' ? bridge : undefined;
}

const PLATFORM_NAMES: Record<string, string> = { darwin: 'macOS', win32: tr('admin.windows'), linux: tr('admin.linux') };

const DESCRIPTION = tr('admin.foldersAddedToThePathOf');

const OWNERSHIP_TEXT: Record<ExecutablePathsState['server']['ownership'], { label: string; hint: string }> = {
    owned: { label: tr('admin.startedByThisApp'), hint: tr('admin.usesThesePathsSavedChangesApply') },
    external: { label: tr('admin.externalServer'), hint: tr('admin.thisAppAttachedToAServer') },
    starting: { label: tr('admin.starting'), hint: tr('admin.theLocalServerHasNotFinished') },
};

function sameList(a: string[], b: string[]): boolean {
    return a.length === b.length && a.every((value, index) => value === b[index]);
}

export function DesktopExecutablePaths({ bridge = desktopExecutablePathsBridge() }: { bridge?: DesktopExecutablePathsBridge }) {
    const badge = useAdminLocalBadge(tr('admin.badgeDesktop'));
    const [state, setState] = useState<ExecutablePathsState | null>(null);
    const [draft, setDraft] = useState<string[]>([]);
    const [rowErrors, setRowErrors] = useState<Record<number, string>>({});
    const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
    const [saving, setSaving] = useState(false);
    const mounted = useRef(true);

    useEffect(() => {
        mounted.current = true;
        if (!bridge) return () => { mounted.current = false; };
        bridge.get().then(value => {
            if (!mounted.current) return;
            setState(value);
            setDraft(value.paths);
        }).catch((error: unknown) => {
            if (mounted.current) setMessage({ tone: 'error', text: error instanceof Error ? error.message : tr('admin.couldNotLoadExecutableSearchPaths') });
        });
        return () => { mounted.current = false; };
    }, [bridge]);

    if (!bridge) return null;

    const save = async (paths: string[] | null) => {
        // Blank rows are dropped; errors map back to the row they came from.
        const rowIndexes: number[] = [];
        const submitted: string[] = [];
        if (paths) {
            paths.forEach((value, index) => {
                if (value.trim()) {
                    rowIndexes.push(index);
                    submitted.push(value.trim());
                }
            });
        }
        setSaving(true);
        setRowErrors({});
        setMessage(null);
        try {
            const result = await bridge.set(paths ? submitted : null);
            if (!mounted.current) return;
            if (result.ok) {
                setState(result.state);
                setDraft(result.state.paths);
                setMessage({
                    tone: 'ok',
                    text: result.state.restartRequired
                        ? tr('admin.savedQuitAndReopenCoCDesktop')
                        : tr('admin.saved'),
                });
            } else {
                const rows: Record<number, string> = {};
                let other: string | undefined;
                for (const error of result.errors ?? []) {
                    const row = error.index === null ? undefined : rowIndexes[error.index];
                    if (row === undefined) other ??= error.message;
                    else rows[row] = error.message;
                }
                setRowErrors(rows);
                setMessage({ tone: 'error', text: other ?? result.message ?? tr('admin.couldNotSaveExecutableSearchPaths') });
            }
        } catch (error) {
            if (mounted.current) setMessage({ tone: 'error', text: error instanceof Error ? error.message : tr('admin.couldNotSaveExecutableSearchPaths') });
        } finally {
            if (mounted.current) setSaving(false);
        }
    };

    const trimmedDraft = draft.map(value => value.trim()).filter(Boolean);
    const changed = !!state && !sameList(trimmedDraft, state.paths);
    const ownership = state ? OWNERSHIP_TEXT[state.server.ownership] : null;
    const platformName = state ? PLATFORM_NAMES[state.platform] ?? state.platform : '';

    return (
        <SettingsCard title={tr('admin.executableSearchPaths')} badge={badge} description={DESCRIPTION} data-testid="desktop-executable-paths">
            {!state ? (
                <p role="status" className="ar-muted">{message?.text ?? tr('admin.loadingExecutableSearchPaths')}</p>
            ) : (
                <>
                    <AdminRow name={tr('admin.localServer')} hint={ownership!.hint} data-testid="desktop-executable-paths-ownership">
                        <span className="ar-pill"><span className="ar-pill-dot" /> {ownership!.label}</span>
                    </AdminRow>
                    {state.restartRequired && (
                        <div className="ar-tip-banner" role="status" data-testid="desktop-executable-paths-restart">
                            {tr('admin.savedPathsDifferFromTheOnes')}
                        </div>
                    )}
                    <AdminRow
                        name={tr('admin.folders')}
                        hint={tr('admin.valueOneAbsoluteFolderPerRow', { value: state.custom ? tr('admin.customList') : tr('admin.platformNameDefaults', { platformName }) })}
                    >
                        <span className={`ar-badge ${state.custom ? 'ar-badge-accent' : ''}`}>{state.custom ? tr('admin.custom') : tr('common.default')}</span>
                    </AdminRow>
                    <div className="ar-section ar-vstack" id="desktop-executable-paths-list">
                        {draft.length === 0 && <p className="ar-muted" data-testid="desktop-executable-paths-empty">{tr('admin.noFoldersTheServerUsesOnly')}</p>}
                        {draft.map((value, index) => (
                            <div key={index} className="ar-vstack" style={{ gap: 4 }}>
                                <div className="ar-hstack">
                                    <input
                                        type="text"
                                        className="ar-input ar-long ar-mono"
                                        style={{ flex: 1 }}
                                        value={value}
                                        placeholder={state.defaults[0] ?? '/usr/local/bin'}
                                        disabled={saving}
                                        spellCheck={false}
                                        autoComplete="off"
                                        aria-label={tr('admin.executableSearchPathIndex', { index: index + 1 })}
                                        aria-invalid={rowErrors[index] ? true : undefined}
                                        aria-errormessage={rowErrors[index] ? `desktop-executable-path-error-${index}` : undefined}
                                        onChange={event => {
                                            const next = [...draft];
                                            next[index] = event.target.value;
                                            setDraft(next);
                                        }}
                                    />
                                    <button
                                        type="button"
                                        className="ar-btn ar-btn-ghost ar-btn-sm"
                                        disabled={saving}
                                        aria-label={tr('admin.removeExecutableSearchPathIndex', { index: index + 1 })}
                                        onClick={() => { setDraft(draft.filter((_, i) => i !== index)); setRowErrors({}); }}
                                    >{tr('common.remove')}</button>
                                </div>
                                {rowErrors[index] && (
                                    <span id={`desktop-executable-path-error-${index}`} style={{ color: 'var(--ar-danger)', fontSize: 12 }}>{rowErrors[index]}</span>
                                )}
                            </div>
                        ))}
                        <div className="ar-hstack">
                            <button type="button" className="ar-btn ar-btn-secondary ar-btn-sm" disabled={saving} onClick={() => setDraft([...draft, ''])}>{tr('admin.addFolder')}</button>
                            <button
                                type="button"
                                className="ar-btn ar-btn-ghost ar-btn-sm"
                                disabled={saving || (!state.custom && !changed)}
                                onClick={() => { void save(null); }}
                            >{tr('admin.resetToPlatformNameDefaults', { platformName })}</button>
                            <span style={{ flex: 1 }} />
                            <button
                                type="button"
                                className="ar-btn ar-btn-primary ar-btn-sm"
                                disabled={saving || !changed}
                                onClick={() => { void save(draft); }}
                            >{saving ? tr('common.savingDots') : tr('common.save')}</button>
                        </div>
                    </div>
                </>
            )}
            <div role="status" aria-live="polite">
                {state && message && (
                    <p className="ar-muted" style={message.tone === 'error' ? { color: 'var(--ar-danger)' } : undefined} data-testid="desktop-executable-paths-message">{message.text}</p>
                )}
            </div>
        </SettingsCard>
    );
}

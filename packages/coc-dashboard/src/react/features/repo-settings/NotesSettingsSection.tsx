/**
 * NotesSettingsSection — Notes preferences panel within Repo Settings.
 *
 * Shows:
 *   - Additional Notes Roots: add/remove repo-folder roots (up to 10).
 *   - Git Version Tracking controls (applies only to default managed root):
 *     - If git not initialized: inline "Initialize Git Tracking" button.
 *     - Enable/disable auto-commit toggle.
 *     - Interval dropdown (1 min to 1 hour) when auto-commit is enabled.
 *     - Last-committed timestamp and last-error display.
 *     - Danger zone with "Disable Git Tracking" (with confirmation) when initialized.
 */

import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { useNotesAutoCommit } from '../notes/hooks/useNotesAutoCommit';
import { createNotesApi, notesApi as defaultNotesApi, type NotesRootEntry } from '../notes/notesApi';
import { getWorkspacePreferences, patchWorkspacePreferences } from '../../hooks/preferences/preferencesApi';
import { useWorkspaceOwner } from '../../repos/workspaceOwnerContext';
import type { NotesGitConfig } from '@plusplusoneplusplus/coc-shared/coc';
import { useGlobalToast } from '../../contexts/ToastContext';
import { formatRelativeTime } from '../../utils/format';
import { tr } from '../../../i18n';
import { Tr } from '../../../i18n/Tr';

// ── Shared CSS constants (mirrors RepoPreferencesSection) ────────────────────
const labelClass = 'text-xs w-28 shrink-0 text-[#616161] dark:text-[#999]';
const selectClass =
    'flex-1 px-2 py-0.5 text-sm rounded border border-[#e0e0e0] dark:border-[#3c3c3c] bg-white dark:bg-[#3c3c3c] text-[#1e1e1e] dark:text-[#cccccc] w-full';
const sectionHeadClass =
    'text-xs font-semibold text-[#616161] dark:text-[#999] uppercase tracking-wide mb-2';

const INTERVAL_OPTIONS: { label: string; value: number }[] = [
    { label: tr('repoSettings.n1Min'),  value:    60_000 },
    { label: tr('repoSettings.n2Min'),  value:   120_000 },
    { label: tr('repoSettings.n5Min'),  value:   300_000 },
    { label: tr('repoSettings.n10Min'), value:   600_000 },
    { label: tr('repoSettings.n15Min'), value:   900_000 },
    { label: tr('repoSettings.n30Min'), value: 1_800_000 },
    { label: tr('repoSettings.n1Hour'), value: 3_600_000 },
];

interface NotesSettingsSectionProps {
    workspaceId: string;
}

export function NotesSettingsSection({ workspaceId }: NotesSettingsSectionProps) {
    const { addToast } = useGlobalToast();
    const client = useWorkspaceOwner(workspaceId)?.client;
    const notesApi = useMemo(() => client ? createNotesApi(() => client) : defaultNotesApi, [client]);

    const {
        autoCommitEnabled,
        intervalMs,
        lastCommittedAt,
        lastError,
        loading: autoCommitLoading,
        enabling,
        enable,
        disable,
        updateInterval,
    } = useNotesAutoCommit(workspaceId, true, notesApi);

    const [gitInitialized, setGitInitialized] = useState<boolean | null>(null);
    const [gitStatusLoading, setGitStatusLoading] = useState(true);
    const [notesRoot, setNotesRoot] = useState<string | null>(null);
    const [initBusy, setInitBusy] = useState(false);
    const [deinitBusy, setDeinitBusy] = useState(false);
    const [confirmingDeinit, setConfirmingDeinit] = useState(false);

    // ── Additional Notes Roots state ─────────────────────────────────────────
    const [roots, setRoots] = useState<NotesRootEntry[]>([]);
    const [maxAdditionalRoots, setMaxAdditionalRoots] = useState(10);
    const [rootsLoading, setRootsLoading] = useState(true);
    const [newRootPath, setNewRootPath] = useState('');
    const [addingRoot, setAddingRoot] = useState(false);
    const [removingRoot, setRemovingRoot] = useState<string | null>(null);

    // ── Origin (Reset from origin) state ─────────────────────────────────────
    // Full persisted notesGit config, so saving remoteUrl/branch preserves siblings.
    const [notesGitConfig, setNotesGitConfig] = useState<NotesGitConfig | null>(null);
    const [remoteUrl, setRemoteUrl] = useState('');
    const [branch, setBranch] = useState('');
    const [savingOrigin, setSavingOrigin] = useState(false);

    const additionalRoots = roots.filter(r => !r.isDefault);

    const fetchRoots = useCallback(async () => {
        setRootsLoading(true);
        try {
            const data = await notesApi.listRoots(workspaceId);
            setRoots(data.roots);
            setMaxAdditionalRoots(data.maxAdditionalRoots);
        } catch {
            // ignore — roots will remain empty
        } finally {
            setRootsLoading(false);
        }
    }, [workspaceId, notesApi]);

    // Load the persisted notesGit origin config (best-effort).
    useEffect(() => {
        let cancelled = false;
        (client ? getWorkspacePreferences(workspaceId, client) : getWorkspacePreferences(workspaceId))
            .then(prefs => {
                if (cancelled) return;
                const cfg = prefs?.notesGit ?? null;
                setNotesGitConfig(cfg);
                setRemoteUrl(cfg?.remoteUrl ?? '');
                setBranch(cfg?.branch ?? '');
            })
            .catch(() => { /* leave origin fields empty on failure */ });
        return () => { cancelled = true; };
    }, [workspaceId, client]);

    // Persist remoteUrl + branch as a full notesGit block so autoCommit/enabled survive.
    const saveOrigin = useCallback(async (nextUrl: string, nextBranch: string) => {
        const trimmedUrl = nextUrl.trim();
        const trimmedBranch = nextBranch.trim();
        // No-op if unchanged from persisted config.
        if (trimmedUrl === (notesGitConfig?.remoteUrl ?? '') &&
            trimmedBranch === (notesGitConfig?.branch ?? '')) {
            return;
        }
        const config: NotesGitConfig = {
            enabled: notesGitConfig?.enabled ?? false,
            ...(notesGitConfig?.autoCommit ? { autoCommit: notesGitConfig.autoCommit } : {}),
            remoteUrl: trimmedUrl || undefined,
            branch: trimmedBranch || undefined,
        };
        setSavingOrigin(true);
        try {
            if (client) await patchWorkspacePreferences(workspaceId, { notesGit: config }, client);
            else await patchWorkspacePreferences(workspaceId, { notesGit: config });
            setNotesGitConfig(config);
            addToast(tr('repoSettings.originSettingsSaved'), 'success');
        } catch (e: any) {
            addToast(e?.message ?? tr('repoSettings.failedToSaveOriginSettings'), 'error');
        } finally {
            setSavingOrigin(false);
        }
    }, [workspaceId, notesGitConfig, addToast, client]);

    const handleAddRoot = async () => {
        const trimmed = newRootPath.trim();
        if (!trimmed) return;
        setAddingRoot(true);
        try {
            await notesApi.addRoot(workspaceId, trimmed);
            setNewRootPath('');
            await fetchRoots();
            addToast(tr('repoSettings.rootTrimmedAdded', { trimmed }), 'success');
        } catch (e: any) {
            addToast(e?.message ?? tr('repoSettings.failedToAddRoot'), 'error');
        } finally {
            setAddingRoot(false);
        }
    };

    const handleRemoveRoot = async (rootPath: string) => {
        setRemovingRoot(rootPath);
        try {
            await notesApi.removeRoot(workspaceId, rootPath);
            await fetchRoots();
            addToast(tr('repoSettings.rootRootPathRemoved', { rootPath }), 'success');
        } catch (e: any) {
            addToast(e?.message ?? tr('repoSettings.failedToRemoveRoot'), 'error');
        } finally {
            setRemovingRoot(null);
        }
    };

    useEffect(() => {
        let cancelled = false;
        setGitStatusLoading(true);
        Promise.all([
            notesApi
                .getGitStatus(workspaceId)
                .then(s => { if (!cancelled) setGitInitialized(s.initialized); })
                .catch(() => { if (!cancelled) setGitInitialized(false); }),
            notesApi
                .getTree(workspaceId)
                .then(t => { if (!cancelled) setNotesRoot(t.notesRoot); })
                .catch(() => {}),
        ]).finally(() => { if (!cancelled) setGitStatusLoading(false); });
        fetchRoots();
        return () => { cancelled = true; };
    }, [workspaceId, fetchRoots]);

    const handleInitGit = async () => {
        setInitBusy(true);
        try {
            await notesApi.initializeGit(workspaceId);
            setGitInitialized(true);
        } catch (e: any) {
            addToast(e?.message ?? tr('repoSettings.failedToInitializeGitTracking'), 'error');
        } finally {
            setInitBusy(false);
        }
    };

    const handleDeinitGit = async () => {
        setDeinitBusy(true);
        try {
            // If auto-commit is on, disable it first to avoid stale state
            if (autoCommitEnabled) {
                try { await disable(); } catch { /* best effort */ }
            }
            await notesApi.deinitGit(workspaceId);
            setGitInitialized(false);
            setConfirmingDeinit(false);
            addToast(tr('repoSettings.gitTrackingDisabled'), 'success');
        } catch (e: any) {
            addToast(e?.message ?? tr('repoSettings.failedToDisableGitTracking'), 'error');
        } finally {
            setDeinitBusy(false);
        }
    };

    const handleToggle = async (checked: boolean) => {
        try {
            if (checked) {
                await enable(intervalMs ?? 1_800_000);
            } else {
                await disable();
            }
        } catch (e: any) {
            addToast(e?.message ?? tr('repoSettings.failedToUpdateAutoCommit'), 'error');
        }
    };

    const handleIntervalChange = async (ms: number) => {
        try {
            await updateInterval(ms);
        } catch (e: any) {
            addToast(e?.message ?? tr('repoSettings.failedToUpdateInterval'), 'error');
        }
    };

    const isLoading = autoCommitLoading || gitStatusLoading;

    return (
        <div data-testid="notes-settings-section">
            {/* Notes location */}
            {notesRoot && (
                <div className="flex flex-col md:flex-row items-start md:items-center gap-1 md:gap-2 mb-3">
                    <label className={labelClass}>{tr('repoSettings.location')}</label>
                    <span
                        className="text-xs text-[#616161] dark:text-[#999] font-mono break-all"
                        data-testid="notes-absolute-path"
                        title={notesRoot}
                    >
                        {notesRoot}
                    </span>
                </div>
            )}

            <div className={sectionHeadClass} data-testid="section-additional-roots">
                {tr('repoSettings.additionalNotesRoots')}
            </div>

            <div className="flex flex-col gap-2 mb-4" data-testid="additional-roots-section">
                <div className="text-xs text-[#616161] dark:text-[#cccccc] mb-1">
                    {tr('repoSettings.addSubfoldersFromTheWorkspaceGit')}
                </div>

                {/* Existing additional roots list */}
                {rootsLoading ? (
                    <div className="text-xs text-[#848484]" data-testid="roots-loading">{tr('common.loading')}</div>
                ) : additionalRoots.length > 0 ? (
                    <div className="flex flex-col gap-1" data-testid="roots-list">
                        {additionalRoots.map(root => (
                            <div
                                key={root.rootId}
                                className="flex items-center gap-2 px-2 py-1 rounded border border-[#e0e0e0] dark:border-[#3c3c3c] bg-[#fafafa] dark:bg-[#252526]"
                                data-testid={`root-item-${root.rootId}`}
                            >
                                <span className="text-xs font-mono text-[#1e1e1e] dark:text-[#cccccc] flex-1 break-all">
                                    {root.label}
                                </span>
                                <button
                                    type="button"
                                    disabled={removingRoot === root.rootId}
                                    onClick={() => handleRemoveRoot(root.rootId)}
                                    className="px-1.5 py-0.5 text-xs rounded text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-[#3c1f1f] disabled:opacity-60 disabled:cursor-not-allowed shrink-0"
                                    data-testid={`root-remove-${root.rootId}`}
                                    title={tr('repoSettings.removeLabel', { label: root.label })}
                                >
                                    {removingRoot === root.rootId ? '…' : '✕'}
                                </button>
                            </div>
                        ))}
                    </div>
                ) : (
                    <div className="text-xs text-[#848484]" data-testid="roots-empty">
                        {tr('repoSettings.noAdditionalRootsConfigured')}
                    </div>
                )}

                {/* Add root input */}
                {!rootsLoading && additionalRoots.length < maxAdditionalRoots && (
                    <div className="flex items-center gap-2" data-testid="add-root-form">
                        <input
                            type="text"
                            value={newRootPath}
                            onChange={e => setNewRootPath(e.target.value)}
                            onKeyDown={e => { if (e.key === 'Enter' && newRootPath.trim()) handleAddRoot(); }}
                            placeholder={tr('repoSettings.relativePathFromGitRootE')}
                            disabled={addingRoot}
                            className="flex-1 px-2 py-1 text-xs rounded border border-[#e0e0e0] dark:border-[#3c3c3c] bg-white dark:bg-[#3c3c3c] text-[#1e1e1e] dark:text-[#cccccc] placeholder:text-[#999]"
                            data-testid="add-root-input"
                        />
                        <button
                            type="button"
                            disabled={addingRoot || !newRootPath.trim()}
                            onClick={handleAddRoot}
                            className="px-3 py-1 text-xs rounded bg-[#5b4bdb] text-white hover:bg-[#4a3bcc] disabled:opacity-60 disabled:cursor-not-allowed shrink-0"
                            data-testid="add-root-button"
                        >
                            {addingRoot ? tr('repoSettings.adding') : tr('repoSettings.addRoot')}
                        </button>
                    </div>
                )}

                {!rootsLoading && additionalRoots.length >= maxAdditionalRoots && (
                    <div className="text-xs text-[#848484]" data-testid="roots-max-reached">
                        {tr('repoSettings.maximumOfMaxAdditionalRootsAdditionalRootsReached', { maxAdditionalRoots })}
                    </div>
                )}
            </div>

            {/* Origin (Reset from origin) */}
            <div className={sectionHeadClass} data-testid="section-notes-origin">
                {tr('repoSettings.origin')}
            </div>
            <div className="flex flex-col gap-2 mb-4" data-testid="notes-origin-section">
                <div className="text-xs text-[#616161] dark:text-[#cccccc] mb-1">
                    {tr('repoSettings.configureAGitHubRemoteToEnable')}
                </div>
                <div className="flex flex-col md:flex-row items-start md:items-center gap-1 md:gap-2">
                    <label className={labelClass} htmlFor="notes-origin-remote-url">{tr('repoSettings.remoteUrl')}</label>
                    <input
                        id="notes-origin-remote-url"
                        type="text"
                        value={remoteUrl}
                        onChange={e => setRemoteUrl(e.target.value)}
                        onBlur={e => saveOrigin(e.target.value, branch)}
                        onKeyDown={e => {
                            if (e.key === 'Enter') {
                                e.preventDefault();
                                saveOrigin((e.target as HTMLInputElement).value, branch);
                            }
                        }}
                        placeholder="https://github.com/owner/repo.git"
                        disabled={savingOrigin}
                        className={selectClass}
                        data-testid="notes-origin-remote-url"
                    />
                </div>
                <div className="flex flex-col md:flex-row items-start md:items-center gap-1 md:gap-2">
                    <label className={labelClass} htmlFor="notes-origin-branch">{tr('repoSettings.branch')}</label>
                    <input
                        id="notes-origin-branch"
                        type="text"
                        value={branch}
                        onChange={e => setBranch(e.target.value)}
                        onBlur={e => saveOrigin(remoteUrl, e.target.value)}
                        onKeyDown={e => {
                            if (e.key === 'Enter') {
                                e.preventDefault();
                                saveOrigin(remoteUrl, (e.target as HTMLInputElement).value);
                            }
                        }}
                        placeholder="main"
                        disabled={savingOrigin}
                        className={selectClass}
                        data-testid="notes-origin-branch"
                    />
                </div>
            </div>

            <div className={sectionHeadClass} data-testid="section-git-tracking">
                {tr('repoSettings.gitVersionTracking')}
            </div>

            {isLoading ? (
                <div className="text-xs text-[#848484]" data-testid="notes-settings-loading">
                    {tr('common.loading')}
                </div>
            ) : gitInitialized === false ? (
                <div
                    className="flex flex-col gap-2 p-3 rounded border border-[#e0e0e0] dark:border-[#3c3c3c] bg-[#fafafa] dark:bg-[#252526]"
                    data-testid="notes-git-not-initialized"
                >
                    <div className="text-xs text-[#616161] dark:text-[#cccccc]">
                        <Tr k="repoSettings.trackChangesToNotesWithGit" tags={{ span: <span className="mr-1" aria-hidden /> }} /></div>
                    <div>
                        <button
                            type="button"
                            disabled={initBusy}
                            onClick={handleInitGit}
                            className="px-3 py-1 text-xs rounded bg-[#5b4bdb] text-white hover:bg-[#4a3bcc] disabled:opacity-60 disabled:cursor-not-allowed"
                            data-testid="notes-git-init-button"
                        >
                            {initBusy ? tr('repoSettings.initializing') : tr('repoSettings.initializeGitTracking')}
                        </button>
                    </div>
                </div>
            ) : (
                <div className="flex flex-col gap-2 mb-1">
                    {/* Enable toggle */}
                    <div className="flex flex-col md:flex-row items-start md:items-center gap-1 md:gap-2">
                        <label className={labelClass}>{tr('repoSettings.autoCommit')}</label>
                        <div className="flex items-center gap-2 flex-1">
                            <input
                                type="checkbox"
                                checked={autoCommitEnabled}
                                disabled={enabling}
                                onChange={e => handleToggle(e.target.checked)}
                                className="w-4 h-4 accent-[#5b4bdb]"
                                data-testid="auto-commit-toggle"
                            />
                            <span className="text-xs text-[#616161] dark:text-[#999]">
                                {autoCommitEnabled ? tr('common.enabled') : tr('common.disabled')}
                            </span>
                        </div>
                    </div>

                    {/* Interval dropdown — only shown when enabled */}
                    {autoCommitEnabled && (
                        <div className="flex flex-col md:flex-row items-start md:items-center gap-1 md:gap-2">
                            <label className={labelClass}>{tr('repoSettings.interval')}</label>
                            <select
                                className={selectClass}
                                value={intervalMs ?? 1_800_000}
                                onChange={e => handleIntervalChange(Number(e.target.value))}
                                data-testid="auto-commit-interval"
                            >
                                {INTERVAL_OPTIONS.map(opt => (
                                    <option key={opt.value} value={opt.value}>
                                        {opt.label}
                                    </option>
                                ))}
                            </select>
                        </div>
                    )}

                    {/* Last committed timestamp */}
                    {autoCommitEnabled && lastCommittedAt && (
                        <div className="flex flex-col md:flex-row items-start md:items-center gap-1 md:gap-2">
                            <label className={labelClass}>{tr('repoSettings.lastCommitted')}</label>
                            <span
                                className="text-xs text-[#616161] dark:text-[#999]"
                                data-testid="last-committed-at"
                            >
                                {formatRelativeTime(lastCommittedAt)}
                            </span>
                        </div>
                    )}

                    {autoCommitEnabled && lastError && (
                        <div className="flex flex-col md:flex-row items-start md:items-center gap-1 md:gap-2">
                            <label className={labelClass}>{tr('repoSettings.lastError')}</label>
                            <span
                                className="text-xs text-red-500 dark:text-red-400"
                                data-testid="last-error"
                            >
                                {lastError}
                            </span>
                        </div>
                    )}

                    {/* Danger Zone — disable git tracking */}
                    <div className="mt-3 pt-3 border-t border-[#e0e0e0] dark:border-[#3c3c3c]" data-testid="notes-git-danger-zone">
                        <div className={sectionHeadClass}>{tr('repoSettings.dangerZone')}</div>
                        {!confirmingDeinit ? (
                            <div className="flex flex-col gap-1">
                                <button
                                    type="button"
                                    onClick={() => setConfirmingDeinit(true)}
                                    className="self-start px-2 py-0.5 text-xs rounded border border-transparent text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-[#3c1f1f]"
                                    data-testid="notes-git-deinit-button"
                                >
                                    {tr('repoSettings.disableGitTracking')}
                                </button>
                                <span className="text-xs text-[#848484]">
                                    {tr('repoSettings.removesVersionHistoryForNotesNotes')}
                                </span>
                            </div>
                        ) : (
                            <div
                                className="flex flex-col gap-2 p-2 rounded border border-red-300 dark:border-red-800 bg-red-50 dark:bg-[#3c1f1f]"
                                data-testid="notes-git-deinit-confirm"
                            >
                                <span className="text-xs text-red-700 dark:text-red-300">
                                    {tr('repoSettings.thisWillRemoveAllVersionHistory')}
                                </span>
                                <div className="flex gap-2">
                                    <button
                                        type="button"
                                        disabled={deinitBusy}
                                        onClick={handleDeinitGit}
                                        className="px-2 py-0.5 text-xs rounded bg-red-600 text-white hover:bg-red-700 disabled:opacity-60 disabled:cursor-not-allowed"
                                        data-testid="notes-git-deinit-confirm-button"
                                    >
                                        {deinitBusy ? tr('repoSettings.disabling') : tr('repoSettings.yesDisable')}
                                    </button>
                                    <button
                                        type="button"
                                        disabled={deinitBusy}
                                        onClick={() => setConfirmingDeinit(false)}
                                        className="px-2 py-0.5 text-xs rounded border border-[#e0e0e0] dark:border-[#3c3c3c] text-[#1e1e1e] dark:text-[#cccccc] hover:bg-[#f0f0f0] dark:hover:bg-[#2a2a2a] disabled:opacity-60"
                                        data-testid="notes-git-deinit-cancel-button"
                                    >
                                        {tr('common.cancel')}
                                    </button>
                                </div>
                            </div>
                        )}
                    </div>
                </div>
            )}
        </div>
    );
}

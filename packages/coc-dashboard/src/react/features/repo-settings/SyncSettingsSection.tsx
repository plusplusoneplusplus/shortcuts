/** SyncSettingsSection — Per-workspace sync configuration for virtual workspaces (My Work / My Life). */

import { useState, useEffect, useCallback, useRef } from 'react';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { useWorkspaceSettingsClient } from './workspaceSettingsClient';
import { getRepoPreferences, patchRepoPreferences } from '../../api/repoPreferences';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { GitService, type NotesMirror, type NotesMirrorReconcile, type NotesMirrorResolution } from '@plusplusoneplusplus/coc-api';
import { createRpcClient, rpcTargetOf } from '../../api/rpc';
import { useGlobalToast } from '../../contexts/ToastContext';
import { startLiveRead } from '../../api/liveRead';
import { locale, tr } from '../../../i18n';

const labelClass = 'text-xs w-28 shrink-0 text-ink-soft dark:text-ink-dark-faint';
const inputClass =
    'flex-1 px-2 py-0.5 text-sm rounded border border-line dark:border-line-dark bg-white dark:bg-line-dark text-ink dark:text-ink-dark';
const sectionHeadClass =
    'text-xs font-semibold text-ink-soft dark:text-ink-dark-faint uppercase tracking-wide mb-2';
const POLL_INTERVAL_MS = 30_000;

interface SyncSettingsSectionProps {
    workspaceId: string;
}

export function SyncSettingsSection({ workspaceId }: SyncSettingsSectionProps) {
    const { addToast } = useGlobalToast();
    const client = useWorkspaceSettingsClient(workspaceId);
    const [gitRemote, setGitRemote] = useState('');
    const [intervalMinutes, setIntervalMinutes] = useState('5');
    const [saving, setSaving] = useState(false);
    const [triggering, setTriggering] = useState(false);
    const [status, setStatus] = useState<NotesMirror | null>(null);
    const [snapshot, setSnapshot] = useState({ gitRemote: '', intervalMinutes: '5' });
    const mountedRef = useRef(true);

    const fetchStatus = useCallback(async () => {
        try {
            const { notesMirror } = await createRpcClient(GitService, rpcTargetOf(client)).getStatus({ repoId: workspaceId, notesMirror: true });
            if (mountedRef.current) setStatus(notesMirror ?? null);
        } catch {
            // Sync may not be configured yet
        }
    }, [workspaceId, client]);

    // Load current preferences and start status polling
    useEffect(() => {
        mountedRef.current = true;
        // Load per-workspace sync preferences
        getRepoPreferences(client, workspaceId)
            .then(prefs => {
                if (!mountedRef.current) return;
                const sync = (prefs as Record<string, unknown>)?.sync as { gitRemote?: string; intervalMinutes?: number } | undefined;
                const remote = sync?.gitRemote ?? '';
                const interval = String(sync?.intervalMinutes ?? 5);
                setGitRemote(remote);
                setIntervalMinutes(interval);
                setSnapshot({ gitRemote: remote, intervalMinutes: interval });
            })
            .catch(() => {});
        const live = startLiveRead({ read: fetchStatus, everyMs: POLL_INTERVAL_MS });
        return () => {
            mountedRef.current = false;
            live.stop();
        };
    }, [workspaceId, fetchStatus, client]);

    const dirty = gitRemote !== snapshot.gitRemote || intervalMinutes !== snapshot.intervalMinutes;

    const handleSave = useCallback(async () => {
        const interval = Number(intervalMinutes);
        if (intervalMinutes.trim() !== '' && (isNaN(interval) || !Number.isInteger(interval) || interval < 1)) {
            addToast(tr('repoSettings.syncIntervalMustBeAPositive'), 'error');
            return;
        }
        setSaving(true);
        try {
            await patchRepoPreferences(client, workspaceId, {
                sync: {
                    gitRemote,
                    intervalMinutes: interval || 5,
                },
            });
            addToast(tr('repoSettings.syncSettingsSaved'), 'success');
            setSnapshot({ gitRemote, intervalMinutes });
            fetchStatus();
        } catch (err: unknown) {
            addToast(getSpaCocClientErrorMessage(err, tr('common.saveFailed')), 'error');
        } finally {
            setSaving(false);
        }
    }, [workspaceId, gitRemote, intervalMinutes, addToast, fetchStatus, client]);

    const handleCancel = useCallback(() => {
        setGitRemote(snapshot.gitRemote);
        setIntervalMinutes(snapshot.intervalMinutes);
    }, [snapshot]);

    const handleTriggerSync = useCallback(async () => {
        setTriggering(true);
        try {
            const result = (await createRpcClient(GitService, rpcTargetOf(client)).run({ repoId: workspaceId, op: { case: 'syncNotesMirror', value: {} } })).notesMirror;
            setStatus(result ?? null);
            if (result?.lastError) {
                addToast(tr('repoSettings.syncErrorLastError', { lastError: result.lastError }), 'error');
            } else {
                addToast(tr('repoSettings.syncCompleted'), 'success');
            }
        } catch (err: unknown) {
            addToast(getSpaCocClientErrorMessage(err, tr('repoSettings.syncTriggerFailed')), 'error');
        } finally {
            setTriggering(false);
        }
    }, [workspaceId, addToast, client]);

    return (
        <div className="flex flex-col gap-4" data-testid="sync-settings-section">
            <p className={sectionHeadClass}>{tr('repoSettings.gitSync')}</p>

            {/* Git Remote URL */}
            <div className="flex items-start gap-2">
                <span className={labelClass}>{tr('repoSettings.gitRemote')}</span>
                <input
                    className={`${inputClass} w-full`}
                    type="text"
                    value={gitRemote}
                    onChange={e => setGitRemote(e.target.value)}
                    placeholder="git@github.com:user/my-coc-notes.git"
                    data-testid="input-sync-git-remote"
                />
            </div>

            {/* Sync Interval */}
            <div className="flex items-start gap-2">
                <span className={labelClass}>{tr('repoSettings.interval')}</span>
                <div className="flex items-center gap-1">
                    <input
                        className={`${inputClass}`}
                        type="number"
                        min={1}
                        value={intervalMinutes}
                        onChange={e => setIntervalMinutes(e.target.value)}
                        style={{ width: 70 }}
                        data-testid="input-sync-interval"
                    />
                    <span className="text-xs text-ink-soft dark:text-ink-dark-faint">{tr('repoSettings.min')}</span>
                </div>
            </div>

            {/* Save / Cancel */}
            {dirty && (
                <div className="flex items-center gap-2">
                    <button
                        type="button"
                        className="px-3 py-1 text-xs font-medium rounded bg-[#1f883d] text-white hover:bg-[#1a7f37] disabled:opacity-50"
                        onClick={handleSave}
                        disabled={saving}
                        data-testid="btn-sync-save"
                    >
                        {saving ? tr('common.saving') : tr('common.save')}
                    </button>
                    <button
                        type="button"
                        className="px-3 py-1 text-xs font-medium rounded border border-gh-line dark:border-line-dark text-gh-ink-soft dark:text-ink-dark-faint hover:bg-gh-panel dark:hover:bg-hover-dark-soft"
                        onClick={handleCancel}
                        data-testid="btn-sync-cancel"
                    >
                        {tr('common.cancel')}
                    </button>
                </div>
            )}

            {status && (
                <div className="flex items-start gap-2">
                    <span className={labelClass}>{tr('repoSettings.status')}</span>
                    <div className="flex items-center gap-2">
                        <StatusPill status={status} />
                        {status.enabled && (
                            <button
                                type="button"
                                className="px-2 py-0.5 text-xs font-medium rounded border border-gh-line dark:border-line-dark text-gh-ink-soft dark:text-ink-dark-faint hover:bg-gh-panel dark:hover:bg-hover-dark-soft disabled:opacity-50"
                                onClick={handleTriggerSync}
                                disabled={triggering || status.inProgress}
                                data-testid="btn-sync-trigger"
                            >
                                {triggering ? tr('repoSettings.syncing') : tr('repoSettings.syncNow')}
                            </button>
                        )}
                    </div>
                </div>
            )}

            {/* Last sync info */}
            {status?.lastSyncTime && (
                <div className="flex items-start gap-2">
                    <span className={labelClass}>{tr('repoSettings.lastSync')}</span>
                    <span className="text-xs text-gh-ink-soft dark:text-ink-dark-faint">
                        {timestampDate(status.lastSyncTime).toLocaleString(locale)}
                    </span>
                </div>
            )}
            {status?.lastError && (
                <div className="flex items-start gap-2">
                    <span className={labelClass}>{tr('common.error')}</span>
                    <span className="text-xs text-gh-danger dark:text-[#f85149]">{status.lastError}</span>
                </div>
            )}
            {status?.pushPending && status.lastPushError && (
                <div className="flex items-start gap-2" data-testid="sync-push-pending-detail">
                    <span className={labelClass}>{tr('repoSettings.push')}</span>
                    <span className="text-xs text-[#9a6700] dark:text-[#d29922]">
                        {tr('repoSettings.lastPushFailedAndWillRetry', { lastPushError: status.lastPushError })}
                    </span>
                </div>
            )}

            {/* The most recent steady-state auto-merge: which notes were combined,
                and — set apart — any whose local edit was dropped. */}
            {status?.lastResolution && <ResolutionReportRow report={status.lastResolution} />}

            {/* The one-time initial merge: what it is doing, then what it did. Never both at once — a merge that
                re-runs to heal an unrelated remote has last time's report sitting on the status already. */}
            {status?.reconcileInProgress ? (
                <div className="flex items-start gap-2" data-testid="sync-reconcile-progress">
                    <span className={labelClass}>{tr('repoSettings.firstMerge')}</span>
                    <span className="text-xs text-[#9a6700] dark:text-[#d29922]">
                        {tr('repoSettings.mergingThisDevicesNotesWithThe')}
                    </span>
                </div>
            ) : status?.reconcileReport ? (
                <ReconcileReportRow report={status.reconcileReport} />
            ) : null}
        </div>
    );
}

/**
 * The merge summary in one sentence.
 *
 * States all four counts even when zero: "0 identical" is what tells the user the merge weighed that case and found
 * nothing, where a dropped clause reads as a number the panel forgot. The combined notes are named inline rather than
 * counted, because "1 combined by AI" is only reviewable if it says which one.
 */
export function reconcileSummaryText(report: NotesMirrorReconcile): string {
    const count = (outcome: string) => report.counts[outcome] ?? 0;
    const combinedNames = report.combined.length > 0 ? ` (${report.combined.join(', ')})` : '';
    const sentence =
        tr('repoSettings.mergedCountNotesValueIdenticalValue2', { count: report.total, value: count('identical'), value2: count('addedFromLocal'), value3: count('keptFromRemote'), value4: count('combined'), combinedNames });
    const needsReview = report.combined.length > 0 || report.flagged.length > 0;
    return needsReview ? tr('repoSettings.sentenceReviewRecommended', { sentence }) : sentence;
}

function ReconcileReportRow({ report }: { report: NotesMirrorReconcile }) {
    return (
        <div className="flex items-start gap-2" data-testid="sync-reconcile-report">
            <span className={labelClass}>{tr('repoSettings.firstMerge')}</span>
            <div className="flex flex-col gap-1">
                <span className="text-xs text-gh-ink-soft dark:text-ink-dark-faint" data-testid="sync-reconcile-summary">
                    {reconcileSummaryText(report)}
                </span>
                {report.flagged.length > 0 && (
                    <ul className="flex flex-col gap-0.5" data-testid="sync-reconcile-flagged">
                        {report.flagged.map(f => (
                            <li key={f.path} className="text-xs text-[#9a6700] dark:text-[#d29922]">
                                {tr('repoSettings.pathBothVersionsDifferAndCant', { path: f.path, localVariantPath: f.localVariantPath })}
                            </li>
                        ))}
                    </ul>
                )}
                {report.backupTag && (
                    <span className="text-xs text-gh-ink-soft dark:text-ink-dark-faint" data-testid="sync-reconcile-backup">
                        {tr('repoSettings.theRemotesPreMergeStateIs', { backupTag: report.backupTag })}
                    </span>
                )}
            </div>
        </div>
    );
}

/** How a resolution strategy reads on the panel; the fallback is lossy, so it stands out. */
function resolutionStrategyText(strategy: string): string {
    switch (strategy) {
        case 'ai': return tr('repoSettings.combinedAi');
        case 'simple': return tr('repoSettings.combinedTextual');
        case 'keptRemoteFallback': return tr('repoSettings.keptRemoteCopyThisDevicesEdit');
        default: return strategy;
    }
}

/**
 * The steady-state auto-merge summary: one line per note the last conflicting tick resolved. The `keptRemoteFallback`
 * case is shown red because it discarded this device's edit — the one outcome the user needs to notice.
 */
function ResolutionReportRow({ report }: { report: NotesMirrorResolution }) {
    return (
        <div className="flex items-start gap-2" data-testid="sync-resolution-report">
            <span className={labelClass}>{tr('repoSettings.lastMerge')}</span>
            <ul className="flex flex-col gap-0.5" data-testid="sync-resolution-files">
                {report.files.map(f => {
                    const lossy = f.strategy === 'keptRemoteFallback';
                    return (
                        <li
                            key={f.path}
                            className={lossy
                                ? 'text-xs text-gh-danger dark:text-[#f85149]'
                                : 'text-xs text-gh-ink-soft dark:text-ink-dark-faint'}
                        >
                            {f.path} — {resolutionStrategyText(f.strategy)}
                        </li>
                    );
                })}
            </ul>
        </div>
    );
}

function StatusPill({ status }: { status: NotesMirror }) {
    // Checked before inProgress: both are true during the merge, and the merge is
    // the one that runs long enough for a plain "Syncing…" to look stuck.
    if (status.reconcileInProgress) {
        return <span className="inline-flex items-center gap-1 px-2 py-0.5 text-xs rounded-full bg-[#fff8c5] dark:bg-[#3d2e00] text-[#9a6700] dark:text-[#d29922]" data-testid="sync-status-pill">{tr('repoSettings.mergingNotes')}</span>;
    }
    if (status.inProgress) {
        return <span className="inline-flex items-center gap-1 px-2 py-0.5 text-xs rounded-full bg-[#fff8c5] dark:bg-[#3d2e00] text-[#9a6700] dark:text-[#d29922]" data-testid="sync-status-pill">{tr('repoSettings.syncing2')}</span>;
    }
    if (status.lastError) {
        return <span className="inline-flex items-center gap-1 px-2 py-0.5 text-xs rounded-full bg-[#ffebe9] dark:bg-[#3d1c1c] text-gh-danger dark:text-[#f85149]" data-testid="sync-status-pill">{tr('repoSettings.error')}</span>;
    }
    // Soft, retrying state: the local sync completed but the commit hasn't reached
    // the remote. Amber rather than red — sync isn't broken, the push just didn't
    // land yet — and below a hard error, which means the tick didn't complete.
    if (status.pushPending) {
        return <span className="inline-flex items-center gap-1 px-2 py-0.5 text-xs rounded-full bg-[#fff8c5] dark:bg-[#3d2e00] text-[#9a6700] dark:text-[#d29922]" data-testid="sync-status-pill">{tr('repoSettings.pushPending')}</span>;
    }
    if (status.enabled) {
        return <span className="inline-flex items-center gap-1 px-2 py-0.5 text-xs rounded-full bg-[#dafbe1] dark:bg-[#1a3524] text-[#1a7f37] dark:text-success-dark" data-testid="sync-status-pill">{tr('repoSettings.ok')}</span>;
    }
    return <span className="inline-flex items-center gap-1 px-2 py-0.5 text-xs rounded-full bg-gh-panel dark:bg-hover-dark-soft text-gh-ink-soft dark:text-ink-dark-faint" data-testid="sync-status-pill">{tr('repoSettings.disabled')}</span>;
}

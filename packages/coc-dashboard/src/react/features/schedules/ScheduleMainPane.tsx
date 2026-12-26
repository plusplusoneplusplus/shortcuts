/**
 * ScheduleMainPane — the schedule create / view-edit surface rendered in the chat-list "main pane" (RepoChatTab's
 * detail region).
 *
 * This is the host that AC-02 (create) and AC-03 (view/edit) mount into. It reuses the existing schedule components —
 * `ScheduleForm` for the create / edit form and `ScheduleDetail` for the read view + action bar — and drives them
 * through the schedules API (`api/automations`), so no schedule backend or UI is rebuilt. The chat-list "Scheduled"
 * slide is the list surface (the sidebar); this component owns only the right/main pane for one active schedule at a
 * time.
 *
 * Routing: the pane is driven purely by the `#repos/{ws}/schedules/...` hash (parsed by
 * `parseScheduleMainPaneRoute`), so it is deep-linkable and survives reloads.
 */

import { subscribeWorkspaceChanges } from '../../repos/workspaceChanges';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useCocClient } from '../../repos/cloneRouting';
import { useApp } from '../../contexts/AppContext';
import { ScheduleDetail } from './ScheduleDetail';
import { ScheduleForm } from './ScheduleForm';
import type { Schedule, RunRecord } from './scheduleTypes';
import { schedulesApi } from '../../api/automations';
import { tr } from '../../../i18n';
import { errorMessage } from '../../utils/errorMessage';
import { decodeSegment, hasInvalidHashPath } from '../../layout/routePath';

/** Confirm text shown when navigating away from a form with unsaved edits. */
const DISCARD_CONFIRM = tr('schedules.discardChangesYourUnsavedEditsWill');

/**
 * Parsed schedule main-pane route:
 *  - `new` → `#repos/{ws}/schedules/new` (create form)
 *  - `detail` → `#repos/{ws}/schedules/{id}` (read view / inline edit) A bare `#repos/{ws}/schedules` (no id) yields
 *    `null` — there is no active schedule in the main pane (the Scheduled slide is the landing surface).
 */
export type ScheduleMainPaneRoute =
    | { kind: 'new' }
    | { kind: 'detail'; scheduleId: string };

export function parseScheduleMainPaneRoute(hash: string, workspaceId: string): ScheduleMainPaneRoute | null {
    const clean = hash.replace(/^#/, '').split('?')[0];
    const parts = clean.split('/');
    if (parts[0] !== 'repos' || !parts[1]) return null;
    if (decodeSegment(parts[1]) !== workspaceId) return null;
    if (parts[2] !== 'schedules') return null;
    if (!parts[3]) return null;
    if (parts[3] === 'new') return { kind: 'new' };
    const scheduleId = decodeSegment(parts[3]);
    return scheduleId === null ? null : { kind: 'detail', scheduleId };
}

/**
 * True when `hash` addresses the schedules family for `workspaceId` — the bare `#repos/{ws}/schedules` landing hash
 * OR any `#repos/{ws}/schedules/...` deep link (new / detail). Unlike `parseScheduleMainPaneRoute` (which returns
 * null for the bare hash, meaning "no active schedule in the main pane"), this covers the whole family so the
 * chat-list "Scheduled" slide can be forced active whenever the schedules surface is the active route (AC-03
 * deep-link / AC-04 redirect target).
 */
export function isSchedulesRoute(hash: string, workspaceId: string): boolean {
    if (hasInvalidHashPath(hash)) return false;
    const clean = hash.replace(/^#/, '').split('?')[0];
    const parts = clean.split('/');
    if (parts[0] !== 'repos' || !parts[1]) return false;
    if (decodeSegment(parts[1]) !== workspaceId) return false;
    return parts[2] === 'schedules';
}

interface ScheduleMainPaneProps {
    workspaceId: string;
    route: ScheduleMainPaneRoute;
}

export function ScheduleMainPane({ workspaceId, route }: ScheduleMainPaneProps) {
    const client = useCocClient(workspaceId);
    const { dispatch } = useApp();
    const [schedules, setSchedules] = useState<Schedule[]>([]);
    const [loaded, setLoaded] = useState(false);
    // Reason the last list load failed; null after a successful load. A failed refresh keeps the last good list.
    const [loadError, setLoadError] = useState<string | null>(null);
    const [history, setHistory] = useState<RunRecord[]>([]);
    // Reason the last run-history load failed; null after a successful load. A failed refresh keeps the shown runs.
    const [historyError, setHistoryError] = useState<string | null>(null);
    const [editingId, setEditingId] = useState<string | null>(null);
    // Id of a schedule just created into the repo store — drives the
    // "commit to share" reminder shown once on its fresh detail view.
    const [commitReminderId, setCommitReminderId] = useState<string | null>(null);
    // True while the open create/edit form has unsaved edits — gates the "Discard changes?" prompt on navigate-away
    // (Close / Cancel / Esc, plus out-of-pane navigations intercepted via `hashchange` below).
    const [formDirty, setFormDirty] = useState(false);
    // Mirror of `formDirty` for synchronous reads inside the `hashchange` interceptor. Kept fresh both by an effect
    // (for keystroke-driven changes) and imperatively at every in-pane navigation, so a programmatic hash update
    // never races the effect into a spurious prompt.
    const formDirtyRef = useRef(false);
    useEffect(() => { formDirtyRef.current = formDirty; }, [formDirty]);

    const selectedId = route.kind === 'detail' ? route.scheduleId : null;
    const scheduleBase = '#repos/' + encodeURIComponent(workspaceId) + '/schedules';

    const fetchSchedules = useCallback(async () => {
        try {
            setSchedules(await schedulesApi(client).list(workspaceId));
            setLoadError(null);
        } catch (err) {
            // Keep the schedules already shown so an open detail / edit form (and its unsaved edits) survives.
            setLoadError(errorMessage(err) || tr('schedules.unknownError'));
        }
        setLoaded(true);
    }, [workspaceId, client]);

    useEffect(() => { fetchSchedules(); }, [fetchSchedules]);

    // Refresh the open detail's run history in place. Keeps the currently visible history on a failure (unlike the
    // initial load, which resets when the selected schedule changes) so a live WS refresh never blanks the list, and
    // records why so the list can say so.
    const fetchHistory = useCallback(async () => {
        if (!selectedId) return;
        try {
            setHistory(await schedulesApi(client).history(workspaceId, selectedId));
            setHistoryError(null);
        } catch (err) {
            setHistoryError(errorMessage(err) || tr('schedules.unknownError'));
        }
    }, [selectedId, workspaceId, client]);

    // Live-refresh the sidebar list AND the open detail's run history on schedule mutations (create / run
    // start-finish / pause) broadcast over the WS. An open edit form keeps its own field state (ScheduleForm seeds
    // from props once via useState initializers), so refreshing the list / history never clobbers unsaved edits.
    useEffect(() => subscribeWorkspaceChanges(workspaceId, 'schedules', () => { fetchSchedules(); fetchHistory(); }),
        [workspaceId, fetchSchedules, fetchHistory]);

    // Reset any inline-edit state when the route target changes.
    useEffect(() => { setEditingId(null); }, [route.kind, selectedId]);

    // Load run history when the selected schedule changes (resets on switch).
    useEffect(() => {
        setHistoryError(null);
        if (!selectedId) { setHistory([]); return; }
        let cancelled = false;
        schedulesApi(client).history(workspaceId, selectedId)
            .then(next => { if (!cancelled) setHistory(next); })
            .catch((err: unknown) => {
                if (cancelled) return;
                setHistory([]);
                setHistoryError(errorMessage(err) || tr('schedules.unknownError'));
            });
        return () => { cancelled = true; };
    }, [selectedId, workspaceId, client]);

    const navigate = useCallback((hash: string) => { location.hash = hash; }, []);

    // Navigate back to the Scheduled slide, discarding any form state. The
    // unguarded variant used after a successful create/delete (no prompt).
    const doCloseToSlide = useCallback(() => {
        formDirtyRef.current = false;
        setFormDirty(false);
        setCommitReminderId(null);
        dispatch({ type: 'SET_SELECTED_SCHEDULE', id: null });
        navigate(scheduleBase);
    }, [dispatch, navigate, scheduleBase]);

    // Close control (header "← Schedules" / create Cancel): prompt before leaving a dirty form; silent when clean.
    const closeToSlide = useCallback(() => {
        if (formDirty && !confirm(DISCARD_CONFIRM)) return;
        doCloseToSlide();
    }, [formDirty, doCloseToSlide]);

    // Leave inline edit back to the read view, guarding a dirty editor.
    const cancelEdit = useCallback(() => {
        if (formDirty && !confirm(DISCARD_CONFIRM)) return;
        formDirtyRef.current = false;
        setFormDirty(false);
        setEditingId(null);
    }, [formDirty]);

    // Last failed Run now / Pause / Resume / Delete: the reason shown on the page and a retry of the same action.
    const [actionError, setActionError] = useState<{ message: string; retry: () => void } | null>(null);

    // Drop a failed-action notice when the open schedule changes.
    useEffect(() => { setActionError(null); }, [route.kind, selectedId]);

    const actionFailed = useCallback((err: unknown, describe: (reason: string) => string, retry: () => void) => {
        setActionError({ message: describe(errorMessage(err) || tr('schedules.unknownError')), retry });
    }, []);

    const scheduleName = useCallback((scheduleId: string) =>
        schedules.find(s => s.id === scheduleId)?.name ?? scheduleId, [schedules]);

    const handleRunNow = useCallback(async (scheduleId: string): Promise<void> => {
        setActionError(null);
        try {
            await schedulesApi(client).run(workspaceId, scheduleId);
        } catch (err) {
            const name = scheduleName(scheduleId);
            actionFailed(err, reason => tr('schedules.couldntRunScheduleReason', { name, reason }), () => { void handleRunNow(scheduleId); });
            return;
        }
        fetchSchedules();
        if (selectedId === scheduleId) await fetchHistory();
    }, [client, workspaceId, fetchSchedules, fetchHistory, selectedId, actionFailed, scheduleName]);

    const handlePauseResume = useCallback(async (schedule: Schedule): Promise<void> => {
        setActionError(null);
        const pausing = schedule.status === 'active';
        try {
            if (pausing) {
                await schedulesApi(client).disable(workspaceId, schedule.id);
            } else {
                await schedulesApi(client).enable(workspaceId, schedule.id);
            }
        } catch (err) {
            const name = schedule.name;
            actionFailed(err, reason => pausing
                ? tr('schedules.couldntPauseScheduleReason', { name, reason })
                : tr('schedules.couldntResumeScheduleReason', { name, reason }), () => { void handlePauseResume(schedule); });
            return;
        }
        fetchSchedules();
    }, [client, workspaceId, fetchSchedules, actionFailed]);

    const handleDelete = useCallback(async (scheduleId: string): Promise<void> => {
        const schedule = schedules.find(s => s.id === scheduleId);
        const slug = scheduleId.replace(/^repo:/, '');
        const message = schedule?.source === 'repo'
            ? tr('schedules.thisWillPermanentlyDeleteGithubSchedules', { slug })
            : tr('schedules.deleteThisSchedule');
        if (!confirm(message)) return;
        setActionError(null);
        try {
            await schedulesApi(client).delete(workspaceId, scheduleId);
        } catch (err) {
            // Keep the schedule open so the user can read the reason and retry.
            const name = schedule?.name ?? scheduleId;
            actionFailed(err, reason => tr('schedules.couldntDeleteScheduleReason', { name, reason }), () => { void handleDelete(scheduleId); });
            return;
        }
        fetchSchedules();
        doCloseToSlide();
    }, [schedules, client, workspaceId, fetchSchedules, doCloseToSlide, actionFailed]);

    // Esc closes an open form (create → back to slide; edit → back to read
    // view), routed through the same dirty guard.
    const formOpen = route.kind === 'new' || (route.kind === 'detail' && editingId != null && editingId === selectedId);
    useEffect(() => {
        if (!formOpen) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key !== 'Escape') return;
            if (route.kind === 'new') closeToSlide();
            else cancelEdit();
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [formOpen, route.kind, closeToSlide, cancelEdit]);

    // Cross-route / browser-back dirty guard. Navigations that originate OUTSIDE this pane — clicking another
    // schedule row, clicking a chat, or the browser Back button — all change `location.hash` and fire `hashchange`.
    // While an open form is dirty and the hash moves away from the form's own hash, prompt to discard: on decline
    // restore the form's hash so the edits survive; on accept clear the dirty flag and let the navigation proceed.
    // In-pane controls (Close / Cancel / Esc / create-success / delete) clear `formDirtyRef` before they navigate, so
    // this never double-prompts.
    useEffect(() => {
        if (!formOpen) return;
        const formHash = location.hash;
        const onHashChange = () => {
            if (!formDirtyRef.current) return;
            if (location.hash === formHash) return;
            if (confirm(DISCARD_CONFIRM)) {
                formDirtyRef.current = false;
                setFormDirty(false);
            } else {
                location.hash = formHash;
            }
        };
        window.addEventListener('hashchange', onHashChange);
        return () => window.removeEventListener('hashchange', onHashChange);
    }, [formOpen, route.kind, selectedId]);

    // ── Create ────────────────────────────────────────────────────────────
    if (route.kind === 'new') {
        return (
            <div
                className="flex flex-col h-full min-h-0 overflow-y-auto bg-white dark:bg-page-dark"
                data-testid="schedule-main-pane"
                data-schedule-pane-mode="new"
            >
                <ScheduleMainPaneHeader title={tr('schedules.newSchedule')} onClose={closeToSlide} />
                <div className="px-4 py-3 max-w-3xl w-full">
                    <ScheduleForm
                        workspaceId={workspaceId}
                        mode="create"
                        storePicker
                        onDirtyChange={setFormDirty}
                        onCreated={(created) => {
                            formDirtyRef.current = false;
                            setFormDirty(false);
                            fetchSchedules();
                            if (created?.id) {
                                if (created.source === 'repo') setCommitReminderId(created.id);
                                dispatch({ type: 'SET_SELECTED_SCHEDULE', id: created.id });
                                navigate(scheduleBase + '/' + encodeURIComponent(created.id));
                            } else {
                                doCloseToSlide();
                            }
                        }}
                        onCancel={closeToSlide}
                    />
                </div>
            </div>
        );
    }

    // ── View / edit ───────────────────────────────────────────────────────
    const selectedSchedule = selectedId ? schedules.find(s => s.id === selectedId) ?? null : null;

    return (
        <div
            className="flex flex-col h-full min-h-0 overflow-y-auto bg-white dark:bg-page-dark"
            data-testid="schedule-main-pane"
            data-schedule-pane-mode="detail"
        >
            <ScheduleMainPaneHeader title={tr('schedules.schedule')} onClose={closeToSlide} />
            <div className="max-w-3xl w-full">
                {commitReminderId != null && commitReminderId === selectedId && (
                    <div
                        className="mx-5 mt-3 px-3 py-2 rounded text-xs bg-teal-50 dark:bg-teal-900/30 text-teal-700 dark:text-teal-300 border border-teal-200 dark:border-teal-800 flex items-start gap-2"
                        data-testid="schedule-main-pane-commit-reminder"
                    >
                        <span className="flex-1">
                            {tr('schedules.scheduleSavedTo')}{' '}<code className="font-mono">{tr('schedules.githubSchedules')}</code>{' '}{tr('schedules.commitToShareWithYourTeam')}
                        </span>
                        <button
                            type="button"
                            className="text-teal-500 hover:text-teal-700 dark:hover:text-teal-200 font-bold leading-none flex-shrink-0"
                            onClick={() => setCommitReminderId(null)}
                            aria-label={tr('schedules.dismissReminder')}
                            data-testid="schedule-main-pane-commit-reminder-dismiss"
                        >
                            ×
                        </button>
                    </div>
                )}
                {actionError != null && selectedSchedule != null && (
                    <div
                        role="alert"
                        className="mx-5 mt-3 px-3 py-2 rounded text-xs bg-[#fef2f2] dark:bg-red-900/30 text-[#b91c1c] dark:text-red-300 border border-[#fecaca] dark:border-red-800 flex items-start gap-2"
                        data-testid="schedule-main-pane-action-error"
                    >
                        <span className="flex-1">{actionError.message}</span>
                        <button
                            type="button"
                            className="font-semibold hover:underline flex-shrink-0"
                            onClick={actionError.retry}
                            data-testid="schedule-main-pane-action-retry"
                        >
                            {tr('schedules.retry')}
                        </button>
                    </div>
                )}
                {selectedSchedule ? (
                    <ScheduleDetail
                        schedule={selectedSchedule}
                        workspaceId={workspaceId}
                        history={history}
                        historyError={historyError}
                        onRefreshHistory={fetchHistory}
                        editingId={editingId}
                        showDuplicate={false}
                        onEditDirtyChange={setFormDirty}
                        onRunNow={handleRunNow}
                        onPauseResume={handlePauseResume}
                        onEdit={(id) => setEditingId(id)}
                        onDuplicate={() => { /* out of scope for the Scheduled-slide main pane */ }}
                        onDelete={handleDelete}
                        onCancelEdit={cancelEdit}
                        onSaved={() => { formDirtyRef.current = false; setFormDirty(false); setEditingId(null); fetchSchedules(); }}
                    />
                ) : !loaded ? (
                    <div className="p-6 text-sm text-gh-ink-soft dark:text-ink-faint" data-testid="schedule-main-pane-loading">
                        {tr('schedules.loadingSchedule')}
                    </div>
                ) : loadError != null ? (
                    <div className="p-6 text-sm text-gh-ink-soft dark:text-ink-faint" data-testid="schedule-main-pane-load-error">
                        {tr('schedules.couldntLoadScheduleReason', { reason: loadError })}{' '}
                        <button
                            type="button"
                            className="text-accent dark:text-[#4fc3f7] hover:underline"
                            onClick={() => { fetchSchedules(); }}
                            data-testid="schedule-main-pane-retry"
                        >
                            {tr('schedules.retry')}
                        </button>
                        {' '}
                        <button
                            type="button"
                            className="text-accent dark:text-[#4fc3f7] hover:underline"
                            onClick={closeToSlide}
                            data-testid="schedule-main-pane-back"
                        >
                            {tr('schedules.backToSchedules')}
                        </button>
                    </div>
                ) : (
                    <div className="p-6 text-sm text-gh-ink-soft dark:text-ink-faint" data-testid="schedule-main-pane-not-found">
                        {tr('schedules.scheduleNotFound')}{' '}
                        <button
                            type="button"
                            className="text-accent dark:text-[#4fc3f7] hover:underline"
                            onClick={closeToSlide}
                            data-testid="schedule-main-pane-back"
                        >
                            {tr('schedules.backToSchedules')}
                        </button>
                    </div>
                )}
            </div>
        </div>
    );
}

function ScheduleMainPaneHeader({ title, onClose }: { title: string; onClose: () => void }) {
    return (
        <div className="flex items-center gap-2 px-4 py-2 border-b border-[#eaeef2] dark:border-line-dark flex-shrink-0 bg-white dark:bg-page-dark">
            <button
                type="button"
                className="inline-flex items-center gap-1 text-xs text-accent dark:text-[#4fc3f7] hover:underline"
                onClick={onClose}
                data-testid="schedule-main-pane-close"
            >
                {tr('schedules.schedules')}
            </button>
            <span className="text-xs font-semibold text-gh-ink dark:text-ink-dark truncate">{title}</span>
        </div>
    );
}

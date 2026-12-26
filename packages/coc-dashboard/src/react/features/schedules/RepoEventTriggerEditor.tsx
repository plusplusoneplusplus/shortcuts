import { useState } from 'react';
import { REPO_EVENT_ACTIONS, REPO_EVENT_FILTER_FIELDS, REPO_EVENT_FILTER_OPS, MAX_REPO_EVENT_TRIGGERS, MAX_REPO_EVENT_FILTERS, parseRepoEventTriggers, type RepoEventFilterField, type RepoEventFilterOp, type RepoEventKind, type RepoEventTrigger } from '@plusplusoneplusplus/coc-shared/coc';
import { Button } from '../../ui';
import { tr } from '../../../i18n';

/** Editor labels for event kinds; the chip text comes from describeEventTrigger. */
export const REPO_EVENT_KIND_OPTIONS: ReadonlyArray<{ value: RepoEventKind; label: string }> = [
    { value: 'pull_request', label: tr('schedules.pullRequest') },
    { value: 'issues', label: tr('schedules.issue') },
    { value: 'release', label: tr('schedules.release') },
    { value: 'workflow_run', label: tr('schedules.workflowRun') },
];

const LIST_OPS: readonly RepoEventFilterOp[] = ['one_of', 'not_one_of'];

export interface DraftFilter {
    field: RepoEventFilterField;
    op: RepoEventFilterOp;
    /** Comma-separated for list ops. */
    value: string;
}

export interface DraftTrigger {
    event: RepoEventKind;
    actions: string[];
    filters: DraftFilter[];
}

function toDraft(trigger: RepoEventTrigger): DraftTrigger {
    return {
        event: trigger.event,
        actions: [...(trigger.actions ?? [])],
        filters: (trigger.filters ?? []).map(f => ({
            field: f.field,
            op: f.op,
            value: Array.isArray(f.value) ? f.value.join(', ') : f.value,
        })),
    };
}

/** Turn editor rows into the raw `events` value the server validates. */
export function draftsToRaw(drafts: DraftTrigger[]): unknown[] {
    return drafts.map(d => ({
        event: d.event,
        ...(d.actions.length ? { actions: d.actions } : {}),
        ...(d.filters.length ? {
            filters: d.filters.map(f => ({
                field: f.field,
                op: f.op,
                value: LIST_OPS.includes(f.op)
                    ? f.value.split(',').map(v => v.trim()).filter(Boolean)
                    : f.value.trim(),
            })),
        } : {}),
    }));
}

function newTrigger(): DraftTrigger {
    return { event: 'pull_request', actions: ['opened'], filters: [] };
}

const selectClass = 'px-2 py-1 border border-line-strong dark:border-line-dark-strong rounded bg-white dark:bg-hover-dark-soft text-ink dark:text-ink-dark text-xs';

export interface RepoEventTriggerEditorProps {
    triggers: RepoEventTrigger[];
    /** Persist the validated list; reject to show the error. */
    onSave: (events: RepoEventTrigger[]) => Promise<void>;
    onCancel: () => void;
}

/** Edit a schedule's repo-event triggers: event, actions and filters per row. */
export function RepoEventTriggerEditor({ triggers, onSave, onCancel }: RepoEventTriggerEditorProps) {
    const [drafts, setDrafts] = useState<DraftTrigger[]>(() => (triggers.length ? triggers.map(toDraft) : [newTrigger()]));
    const [error, setError] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);

    const update = (i: number, fn: (d: DraftTrigger) => DraftTrigger) =>
        setDrafts(prev => prev.map((d, j) => (j === i ? fn(d) : d)));

    const save = async () => {
        if (drafts.some(d => d.filters.some(f => !f.value.trim()))) {
            setError(tr('schedules.fillInEveryFilterValueOr'));
            return;
        }
        const parsed = parseRepoEventTriggers(draftsToRaw(drafts));
        if (!parsed.ok) {
            setError(parsed.error);
            return;
        }
        setSaving(true);
        setError(null);
        try {
            await onSave(parsed.value);
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSaving(false);
        }
    };

    return (
        <div className="flex flex-col gap-3" data-testid="repo-event-editor">
            {drafts.map((d, i) => {
                const fields = REPO_EVENT_FILTER_FIELDS[d.event];
                return (
                    <div key={i} className="border border-gh-line dark:border-line-dark rounded p-2.5 flex flex-col gap-2" data-testid={`repo-event-row-${i}`}>
                        <div className="flex items-center gap-2">
                            <span className="text-xs text-gh-ink-soft dark:text-ink-faint">{tr('schedules.whenA')}</span>
                            <select
                                className={selectClass}
                                value={d.event}
                                aria-label={tr('schedules.event')}
                                data-testid={`repo-event-kind-${i}`}
                                onChange={e => {
                                    const event = e.target.value as RepoEventKind;
                                    update(i, () => ({ event, actions: [], filters: [] }));
                                }}
                            >
                                {REPO_EVENT_KIND_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                            </select>
                            <span className="flex-1" />
                            <button
                                type="button"
                                className="text-xs text-gh-danger hover:underline"
                                onClick={() => setDrafts(prev => prev.filter((_, j) => j !== i))}
                                data-testid={`repo-event-remove-${i}`}
                            >
                                {tr('common.remove')}
                            </button>
                        </div>
                        <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs" role="group" aria-label={tr('schedules.actions')}>
                            {REPO_EVENT_ACTIONS[d.event].map(action => (
                                <label key={action} className="inline-flex items-center gap-1 text-gh-ink dark:text-ink-dark">
                                    <input
                                        type="checkbox"
                                        checked={d.actions.includes(action)}
                                        data-testid={`repo-event-action-${i}-${action}`}
                                        onChange={e => update(i, cur => ({
                                            ...cur,
                                            actions: e.target.checked
                                                ? [...cur.actions, action]
                                                : cur.actions.filter(a => a !== action),
                                        }))}
                                    />
                                    {action.replace(/_/g, ' ')}
                                </label>
                            ))}
                            <span className="text-gh-ink-soft dark:text-ink-faint">{d.actions.length ? '' : tr('schedules.noneCheckedAnyChange')}</span>
                        </div>
                        {d.filters.map((f, k) => (
                            <div key={k} className="flex items-center gap-1.5" data-testid={`repo-event-filter-${i}-${k}`}>
                                <span className="text-xs text-gh-ink-soft dark:text-ink-faint">{k === 0 ? tr('schedules.where') : tr('schedules.and')}</span>
                                <select
                                    className={selectClass}
                                    value={f.field}
                                    aria-label={tr('schedules.filterField')}
                                    onChange={e => update(i, cur => ({
                                        ...cur,
                                        filters: cur.filters.map((g, m) => (m === k ? { ...g, field: e.target.value as RepoEventFilterField } : g)),
                                    }))}
                                >
                                    {fields.map(field => <option key={field} value={field}>{field}</option>)}
                                </select>
                                <select
                                    className={selectClass}
                                    value={f.op}
                                    aria-label={tr('schedules.filterOperator')}
                                    onChange={e => update(i, cur => ({
                                        ...cur,
                                        filters: cur.filters.map((g, m) => (m === k ? { ...g, op: e.target.value as RepoEventFilterOp } : g)),
                                    }))}
                                >
                                    {REPO_EVENT_FILTER_OPS.map(op => <option key={op} value={op}>{op.replace(/_/g, ' ')}</option>)}
                                </select>
                                <input
                                    className={`${selectClass} flex-1 min-w-0`}
                                    value={f.value}
                                    aria-label={tr('schedules.filterValue')}
                                    placeholder={LIST_OPS.includes(f.op) ? 'a, b, c' : tr('schedules.value')}
                                    data-testid={`repo-event-filter-value-${i}-${k}`}
                                    onChange={e => update(i, cur => ({
                                        ...cur,
                                        filters: cur.filters.map((g, m) => (m === k ? { ...g, value: e.target.value } : g)),
                                    }))}
                                />
                                <button
                                    type="button"
                                    className="text-xs text-gh-ink-soft hover:text-gh-danger"
                                    aria-label={tr('schedules.removeFilter')}
                                    onClick={() => update(i, cur => ({ ...cur, filters: cur.filters.filter((_, m) => m !== k) }))}
                                >
                                    ×
                                </button>
                            </div>
                        ))}
                        {d.filters.length < MAX_REPO_EVENT_FILTERS && (
                            <button
                                type="button"
                                className="self-start text-xs text-accent hover:underline"
                                data-testid={`repo-event-add-filter-${i}`}
                                onClick={() => update(i, cur => ({
                                    ...cur,
                                    filters: [...cur.filters, { field: REPO_EVENT_FILTER_FIELDS[cur.event][0], op: 'equals', value: '' }],
                                }))}
                            >
                                {tr('schedules.filter')}
                            </button>
                        )}
                    </div>
                );
            })}
            {drafts.length < MAX_REPO_EVENT_TRIGGERS && (
                <button
                    type="button"
                    className="self-start text-xs text-accent hover:underline"
                    onClick={() => setDrafts(prev => [...prev, newTrigger()])}
                    data-testid="repo-event-add"
                >
                    {tr('schedules.event2')}
                </button>
            )}
            {error && <div className="text-xs text-gh-danger" role="alert" data-testid="repo-event-error">{error}</div>}
            <div className="flex items-center gap-2">
                <Button size="sm" variant="primary" disabled={saving} onClick={save} data-testid="repo-event-save">
                    {saving ? tr('common.saving') : tr('common.save')}
                </Button>
                <Button size="sm" variant="secondary" onClick={onCancel}>{tr('common.cancel')}</Button>
            </div>
        </div>
    );
}

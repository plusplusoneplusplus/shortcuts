/** ScheduleForm — create or edit a schedule: a recurring AI prompt (the default) or a shell command (Script). */

import { listProviderModels, providerTargetFor } from '../../api/providerModels';
import { useState, useEffect, useRef } from 'react';
import { type RepoEventTrigger, type ScheduleChatPolicy } from '@plusplusoneplusplus/coc-shared/coc';
import { AUTOMATION_TEMPLATES, type AutomationTemplate } from './automationTemplates';
import { Button, cn } from '../../ui';
import { SegmentedControl } from '../../ui/SegmentedControl';
import { useCocClient } from '../../repos/cloneRouting';
import { getCocClientFor } from '../../api/cocClient';
import { getActiveProvider } from '../../utils/config';
import type { ConcreteChatProvider } from '../../utils/providerSelection';
import { ScheduleTriggerPanel } from './ScheduleTriggerPanel';
import { describeClockNote, describeScheduleClock } from './scheduleClock';
import { useServerTimeZone } from './useServerTimeZone';
import { useCronCheck } from './useCronCheck';
import { ScheduleInstructionsRefinePanel } from './ScheduleInstructionsRefinePanel';
import {
    PROMPT_SCHEDULE_PRESETS,
    WEEKDAY_CHIPS,
    presetToCron,
    inferPresetFromCron,
    describePromptSchedule,
} from './schedulePresets';
import type { PromptSchedulePreset } from './schedulePresets';
import { describeEventTrigger, normalizePromptScheduleMode } from './scheduleTypes';
import type { PromptScheduleMode, Schedule } from './scheduleTypes';
import { schedulesApi } from '../../api/automations';
import { tr } from '../../../i18n';
import { Tr } from '../../../i18n/Tr';

export interface ScheduleFormValues {
    name?: string;
    target?: string;
    /** `script` runs `target` as a shell command; anything else is a prompt. */
    targetType?: 'prompt' | 'script';
    /** Script params (e.g. `workingDirectory`); kept as-is on save. */
    params?: Record<string, string>;
    cron?: string;
    model?: string;
    provider?: ConcreteChatProvider;
    chatMode?: PromptScheduleMode;
    outputFolder?: string;
    onFailure?: string;
}

/** Selectable AI providers for a scheduled routine. Empty value = server default. */
const SCHEDULE_PROVIDERS: ReadonlyArray<{ value: ConcreteChatProvider; label: string }> = [
    { value: 'copilot', label: 'Copilot' },
    { value: 'codex', label: 'Codex' },
    { value: 'claude', label: 'Claude' },
    { value: 'freehand', label: 'Freehand' },
];

function defaultOutputFolder(workspaceId: string): string {
    return `~/.coc/repos/${workspaceId}/tasks`;
}

/** Form values for editing (or duplicating) an existing schedule. */
export function scheduleFormValues(schedule: Partial<Schedule>): ScheduleFormValues {
    return {
        name: schedule.name,
        target: schedule.target,
        targetType: schedule.targetType === 'script' ? 'script' : 'prompt',
        params: schedule.params ? { ...schedule.params } : undefined,
        cron: schedule.cron ?? undefined,
        model: schedule.model,
        provider: schedule.provider,
        chatMode: normalizePromptScheduleMode(schedule.mode, 'ask'),
        outputFolder: schedule.outputFolder,
        onFailure: schedule.onFailure,
    };
}

/** Determine whether to show the controls-drawer on mount. */
function hasNonDefaultOptions(vals: ScheduleFormValues | undefined, workspaceId: string): boolean {
    if (!vals) return false;
    return Boolean(
        vals.params?.workingDirectory
        || vals.model
        || (vals.outputFolder && vals.outputFolder !== defaultOutputFolder(workspaceId))
        || (vals.onFailure && vals.onFailure !== 'notify'),
    );
}

export function ScheduleForm({ workspaceId, baseUrl, onCreated, onCancel, mode: formMode = 'create', scheduleId, initialValues, storePicker = false, onDirtyChange }: {
    workspaceId: string;
    /** Explicit owner server for schedules opened from the cross-server Scheduled page. */
    baseUrl?: string;
    /** Called after a successful create or edit. */
    onCreated: (created?: { id?: string; source?: 'user' | 'repo' }) => void;
    onCancel: () => void;
    mode?: 'create' | 'edit';
    scheduleId?: string;
    initialValues?: ScheduleFormValues;
    /**
     * When `true` (create mode only), render a "Store in: My / Repo" picker. Defaults to `false` so the classic Repo
     * ▸ Schedules tab (which manages the My/Repo split at the list level) is unchanged.
     */
    storePicker?: boolean;
    /**
     * Notified whenever the form's dirty state changes — `true` once any field differs from its initial value,
     * `false` when it matches (and once on unmount). Optional, so the classic Repo ▸ Schedules tab is unaffected.
     */
    onDirtyChange?: (dirty: boolean) => void;
}) {
    // Schedule create/update/disable target the selected clone's server.
    const workspaceClient = useCocClient(workspaceId);
    const cloneClient = baseUrl ? getCocClientFor(baseUrl) : workspaceClient;
    const serverZone = useServerTimeZone(cloneClient);
    // Infer preset from the existing cron on edit; an edited schedule without one is 'manual'.
    const inferred = initialValues?.cron
        ? inferPresetFromCron(initialValues.cron)
        : formMode === 'edit' ? { preset: 'manual' as const, hour: 9, minute: 0, dayOfWeek: '1' } : null;

    const [kind, setKind] = useState<'prompt' | 'script'>(initialValues?.targetType === 'script' ? 'script' : 'prompt');
    const isScript = kind === 'script';
    const [workingDirectory, setWorkingDirectory] = useState(initialValues?.params?.workingDirectory ?? '');
    const [name, setName] = useState(initialValues?.name ?? '');
    const [instructions, setInstructions] = useState(initialValues?.target ?? '');
    const [chatMode, setChatMode] = useState<PromptScheduleMode>(normalizePromptScheduleMode(initialValues?.chatMode, 'ask'));
    const [model, setModel] = useState(initialValues?.model ?? '');
    const [provider, setProvider] = useState<ConcreteChatProvider | ''>(initialValues?.provider ?? '');
    const [outputFolder, setOutputFolder] = useState(initialValues?.outputFolder ?? defaultOutputFolder(workspaceId));
    const [onFailure, setOnFailure] = useState(initialValues?.onFailure ?? 'notify');
    const [models, setModels] = useState<string[]>([]);
    const [preset, setPreset] = useState<PromptSchedulePreset>(inferred?.preset ?? 'daily');
    // Repo-event triggers from a starter template (create only; edit them in the Triggers card).
    const [events, setEvents] = useState<RepoEventTrigger[]>([]);
    const [templateId, setTemplateId] = useState<string | null>(null);
    const [chatPolicy, setChatPolicy] = useState<ScheduleChatPolicy | undefined>(undefined);
    const [hour, setHour] = useState(inferred?.hour ?? 9);
    const [minute, setMinute] = useState(inferred?.minute ?? 0);
    const [dayOfWeek, setDayOfWeek] = useState(inferred?.dayOfWeek ?? '1');
    // Custom schedule state (only used when preset === 'custom')
    const [customTimingMode, setCustomTimingMode] = useState<'interval' | 'cron'>('cron');
    const [customCron, setCustomCron] = useState(initialValues?.cron ?? '0 9 * * *');
    const [customIntervalValue, setCustomIntervalValue] = useState('1');
    const [customIntervalUnit, setCustomIntervalUnit] = useState('hours');
    const [optionsOpen, setOptionsOpen] = useState(hasNonDefaultOptions(initialValues, workspaceId));

    const [error, setError] = useState('');
    const cronCheck = useCronCheck(cloneClient, customCron, preset === 'custom' && customTimingMode === 'cron');
    const [submitting, setSubmitting] = useState(false);
    const [refineOpen, setRefineOpen] = useState(false);
    // Where a newly-created schedule is stored (create mode + `storePicker`
    // only). 'user' → schedules.json; 'repo' → .github/schedules/ via a move.
    const [store, setStore] = useState<'user' | 'repo'>('user');

    // Baseline snapshot of every editable field (mirrors the useState initializers above). The form is "dirty" when
    // any current value diverges from this — used to gate a "Discard changes?" prompt on navigate-away.
    const initial = {
        kind: initialValues?.targetType === 'script' ? 'script' : 'prompt',
        workingDirectory: initialValues?.params?.workingDirectory ?? '',
        name: initialValues?.name ?? '',
        instructions: initialValues?.target ?? '',
        chatMode: normalizePromptScheduleMode(initialValues?.chatMode, 'ask'),
        model: initialValues?.model ?? '',
        provider: (initialValues?.provider ?? '') as ConcreteChatProvider | '',
        outputFolder: initialValues?.outputFolder ?? defaultOutputFolder(workspaceId),
        onFailure: initialValues?.onFailure ?? 'notify',
        preset: inferred?.preset ?? ('daily' as PromptSchedulePreset),
        hour: inferred?.hour ?? 9,
        minute: inferred?.minute ?? 0,
        dayOfWeek: inferred?.dayOfWeek ?? '1',
        customTimingMode: 'cron' as 'interval' | 'cron',
        customCron: initialValues?.cron ?? '0 9 * * *',
        customIntervalValue: '1',
        customIntervalUnit: 'hours',
        store: 'user' as 'user' | 'repo',
    };

    const dirty =
        kind !== initial.kind
        || workingDirectory !== initial.workingDirectory
        || name !== initial.name
        || instructions !== initial.instructions
        || chatMode !== initial.chatMode
        || model !== initial.model
        || provider !== initial.provider
        || outputFolder !== initial.outputFolder
        || onFailure !== initial.onFailure
        || preset !== initial.preset
        || hour !== initial.hour
        || minute !== initial.minute
        || dayOfWeek !== initial.dayOfWeek
        || customTimingMode !== initial.customTimingMode
        || customCron !== initial.customCron
        || customIntervalValue !== initial.customIntervalValue
        || customIntervalUnit !== initial.customIntervalUnit
        || store !== initial.store
        || events.length > 0;

    // Report dirty transitions (ref-guarded so an unstable `onDirtyChange`
    // identity does not churn the effect); always reset to clean on unmount.
    const onDirtyChangeRef = useRef(onDirtyChange);
    onDirtyChangeRef.current = onDirtyChange;
    useEffect(() => { onDirtyChangeRef.current?.(dirty); }, [dirty]);
    useEffect(() => () => { onDirtyChangeRef.current?.(false); }, []);

    // Ask AI to rewrite the rough instructions into a clearer prompt. Routed to the selected clone's server and
    // scoped to this workspace; respects the model selected in the form.
    const handleRefineInstructions = (hint: string, signal: AbortSignal): Promise<string> =>
        schedulesApi(cloneClient)
            .refine(
                workspaceId,
                { instructions, hint: hint || undefined, model: model.trim() || undefined },
                { signal },
            )
            .then(result => result.refined);

    // Load available models for the selected provider (or the server default when no provider override is chosen), so
    // the Model dropdown always matches the provider the routine will actually run under.
    useEffect(() => {
        let cancelled = false;
        listProviderModels(provider || getActiveProvider(), baseUrl ? providerTargetFor(baseUrl) : undefined)
            .then(data => {
                if (!cancelled) setModels(Array.isArray(data.models) ? data.models.map((m: any) => m.id ?? m) : []);
            })
            .catch(() => { /* model override stays optional */ });
        return () => { cancelled = true; };
    }, [provider]);

    // Switching provider clears any model override — model ids are provider-scoped,
    // so a stale override would no longer be valid under the new provider.
    const handleProviderChange = (next: ConcreteChatProvider | '') => {
        setProvider(next);
        setModel('');
    };

    const showTimePicker = preset === 'daily' || preset === 'weekdays' || preset === 'weekly';
    const showDayPicker = preset === 'weekly';

    const scheduleSummary = preset === 'custom'
        ? tr('schedules.customSchedule')
        : `${describeScheduleClock(describePromptSchedule(preset, hour, minute, dayOfWeek).replace(/\.$/, ''), { serverZone })}.`;

    const modeSummary = isScript ? '' : chatMode === 'ask' ? tr('schedules.modeAsk') : tr('schedules.modeAutopilot');

    // Create stays off until the server says the expression is right (unchecked or failed lookups block too).
    // A saved expression left as it is stays savable: the server only checks one that changed.
    const cronUnchanged = formMode === 'edit' && !!initialValues?.cron && customCron.trim() === initialValues.cron.trim();
    const cronBlocked = preset === 'custom' && customTimingMode === 'cron' && !cronUnchanged && (!customCron.trim() || cronCheck.state !== 'ok');

    const validate = (): string | null => {
        if (!name.trim()) return tr('schedules.giveYourRoutineAName');
        if (!instructions.trim()) return isScript ? tr('schedules.enterTheCommandToRun') : tr('schedules.writeThePromptInstructions');
        if (preset === 'custom') {
            const cronExpr = customTimingMode === 'interval'
                ? `${customIntervalValue} * * * *`  // simplified check
                : customCron;
            if (customTimingMode === 'cron') {
                if (!cronExpr.trim()) return tr('schedules.enterAValid5FieldCron');
                if (cronCheck.error) return cronCheck.error;
            }
        }
        return null;
    };

    const applyTemplate = (template: AutomationTemplate) => {
        setTemplateId(template.id);
        setName(template.name);
        setInstructions(template.instructions);
        setPreset(template.preset);
        if (template.hour !== undefined) setHour(template.hour);
        setMinute(0);
        if (template.dayOfWeek !== undefined) setDayOfWeek(template.dayOfWeek);
        setEvents(template.events.map(e => ({ ...e })));
        setChatPolicy(template.chatPolicy);
    };

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        const validationError = validate();
        if (validationError) { setError(validationError); return; }
        setSubmitting(true);
        setError('');

        let cronExpr: string | null;
        if (preset === 'custom') {
            if (customTimingMode === 'interval') {
                const val = parseInt(customIntervalValue, 10) || 1;
                switch (customIntervalUnit) {
                    case 'minutes': cronExpr = `*/${val} * * * *`; break;
                    case 'hours': cronExpr = `0 */${val} * * *`; break;
                    case 'days': cronExpr = `0 0 */${val} * *`; break;
                    default: cronExpr = `0 */${val} * * *`;
                }
            } else {
                cronExpr = customCron;
            }
        } else {
            cronExpr = presetToCron(preset, hour, minute, dayOfWeek);
        }

        try {
            const params: Record<string, string> = isScript ? { ...initialValues?.params } : {};
            if (isScript) {
                if (workingDirectory.trim()) params.workingDirectory = workingDirectory.trim();
                else delete params.workingDirectory;
            }
            const payload = {
                name: name.trim(),
                target: instructions.trim(),
                targetType: kind,
                params,
                onFailure,
                outputFolder: isScript ? undefined : outputFolder.trim() || undefined,
                model: isScript ? undefined : model.trim() || undefined,
                provider: isScript ? undefined : provider || undefined,
                mode: isScript ? undefined : chatMode,
            };
            if (formMode === 'edit' && scheduleId) {
                // `cron: null` removes the timer; event and API triggers are kept.
                await schedulesApi(cloneClient).update(workspaceId, scheduleId, { ...payload, cron: cronExpr });
                onCreated();
            } else {
                const result = await schedulesApi(cloneClient).create(workspaceId, {
                    ...payload,
                    ...(cronExpr ? { cron: cronExpr } : {}),
                    ...(events.length ? { events } : {}),
                    ...(events.length && chatPolicy ? { chatPolicy } : {}),
                });
                // `create` resolves to `{ schedule }`, so the new id lives at `result.schedule.id` (not `result.id`).
                let createdId = result?.schedule?.id;
                let createdSource: 'user' | 'repo' = 'user';
                // Store=Repo: create lands in the user store, then move it to `.github/schedules/`. The move re-keys
                // the schedule (repo ids are `repo:<slug>`), so navigate to the moved id.
                if (store === 'repo' && createdId) {
                    const moved = await schedulesApi(cloneClient).move(workspaceId, createdId, 'repo');
                    createdId = moved?.schedule?.id ?? createdId;
                    createdSource = 'repo';
                }
                onCreated(createdId ? { id: createdId, source: createdSource } : undefined);
            }
        } catch (err) {
            setError(err instanceof Error ? err.message : formMode === 'edit' ? tr('schedules.failedToUpdateSchedule') : tr('schedules.failedToCreateSchedule'));
        } finally {
            setSubmitting(false);
        }
    };

    return (
        <form onSubmit={handleSubmit} className="flex flex-col gap-4" data-testid="prompt-schedule-form">
            {/* Local-only notice */}
            {!baseUrl && (
                <div className="flex items-start gap-2 px-3 py-2 rounded bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 text-xs text-amber-700 dark:text-amber-300" data-testid="local-notice">
                    <span className="flex-shrink-0 mt-0.5">🕐</span>
                    <span>{tr('schedules.localSchedulesOnlyRunWhileThis')}</span>
                </div>
            )}

            {/* Store picker (create-in-slide only) */}
            {storePicker && formMode === 'create' && (
                <div className="flex flex-col gap-1" data-testid="prompt-store-picker">
                    <SegmentedControl
                        label={tr('schedules.storeIn')}
                        value={store}
                        onChange={setStore}
                        options={[
                            { value: 'user', label: tr('schedules.my'), testId: 'prompt-store-my' },
                            { value: 'repo', label: tr('schedules.repo'), testId: 'prompt-store-repo' },
                        ] as const}
                    />
                    {store === 'repo' && (
                        <span className="text-[10px] text-ink-soft dark:text-ink-dark-faint" data-testid="prompt-store-repo-hint"><Tr k="schedules.savedToGithubSchedulesCommitTo" tags={{ code: <code className="font-mono" /> }} /></span>
                    )}
                </div>
            )}

            {/* Header */}
            <div className="flex items-center justify-between">
                <div className="text-sm font-medium text-ink dark:text-ink-dark">
                    {formMode === 'edit' ? tr('schedules.editRoutine') : tr('schedules.newRoutine')}
                </div>
                <SegmentedControl
                    label={tr('schedules.runs')}
                    value={kind}
                    onChange={setKind}
                    options={[
                        { value: 'prompt', label: tr('schedules.prompt'), testId: 'schedule-kind-prompt' },
                        { value: 'script', label: tr('schedules.script'), testId: 'schedule-kind-script' },
                    ] as const}
                />
            </div>

            {/* Starter templates (create only) */}
            {formMode === 'create' && !isScript && (
                <div className="flex flex-col gap-1.5" data-testid="automation-templates">
                    <span className="text-xs font-medium text-ink dark:text-ink-dark">{tr('schedules.startFromATemplate')}</span>
                    <div className="flex flex-wrap gap-1.5">
                        {AUTOMATION_TEMPLATES.map(t => (
                            <button
                                key={t.id}
                                type="button"
                                className={'text-[11px] px-2 py-1 rounded-full border ' + (templateId === t.id
                                    ? 'border-accent bg-[#e8f3fc] dark:bg-accent/20 text-accent'
                                    : 'border-line-strong dark:border-line-dark-strong text-ink dark:text-ink-dark hover:border-accent')}
                                aria-pressed={templateId === t.id}
                                onClick={() => applyTemplate(t)}
                                data-testid={`automation-template-${t.id}`}
                            >
                                {t.label}
                            </button>
                        ))}
                    </div>
                    {events.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1 text-[11px] text-ink-soft dark:text-ink-dark-faint" data-testid="template-events">
                            <span>{tr('schedules.runsOn')}</span>
                            {events.map((e, i) => (
                                <span key={i} className="px-[7px] py-px rounded-full bg-accent-tint dark:bg-[#2b2752] text-accent dark:text-[#4fc3f7]">
                                    {describeEventTrigger(e)}
                                </span>
                            ))}
                            {chatPolicy === 'one-per-item' && <span data-testid="template-chat-policy">{tr('schedules.oneChatPerPrOrIssue')}</span>}
                            <button type="button" className="text-accent hover:underline" onClick={() => setEvents([])} data-testid="template-events-clear">
                                {tr('common.remove')}
                            </button>
                        </div>
                    )}
                </div>
            )}

            <label className="flex flex-col gap-1">
                <span className="text-xs font-medium text-ink dark:text-ink-dark">{tr('common.name')}</span>
                <input
                    className="text-xs px-2.5 py-2 border border-line-strong dark:border-line-dark-strong rounded bg-white dark:bg-hover-dark-soft text-ink dark:text-ink-dark"
                    placeholder="daily-code-review"
                    value={name}
                    onChange={e => setName(e.target.value)}
                    data-testid="prompt-name-input"
                />
            </label>

            {/* Instructions */}
            <div className="flex flex-col gap-1">
                <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-ink dark:text-ink-dark">{isScript ? tr('schedules.command') : tr('schedules.instructions')}</span>
                    {!isScript && <button
                        type="button"
                        className="text-[10px] text-accent hover:underline disabled:opacity-40 disabled:no-underline disabled:cursor-not-allowed"
                        onClick={() => setRefineOpen(o => !o)}
                        disabled={!instructions.trim()}
                        aria-expanded={refineOpen}
                        title={instructions.trim() ? tr('schedules.askAiToRefineTheseInstructions') : tr('schedules.writeSomeInstructionsFirst')}
                        data-testid="prompt-refine-btn"
                    >
                        {tr('schedules.refineWithAi')}
                    </button>}
                </div>
                <textarea
                    className="text-xs px-2.5 py-2 border border-line-strong dark:border-line-dark-strong rounded bg-white dark:bg-hover-dark-soft text-ink dark:text-ink-dark resize-y min-h-[96px]"
                    placeholder={isScript ? tr('schedules.npmRunNightly') : tr('schedules.reviewOpenPRsAndSummarizeAny')}
                    value={instructions}
                    onChange={e => setInstructions(e.target.value)}
                    data-testid="prompt-instructions-input"
                    rows={isScript ? 2 : 4}
                />
                {/* Inline execution options below the editor (prompts only) */}
                {!isScript && <div className="flex items-center gap-3 mt-1 flex-wrap">
                    <SegmentedControl
                        label={tr('schedules.mode')}
                        options={[
                            { value: 'ask' as const, label: 'Ask', testId: 'prompt-mode-ask' },
                            { value: 'autopilot' as const, label: 'Autopilot', testId: 'prompt-mode-autopilot' },
                        ]}
                        value={chatMode}
                        onChange={setChatMode}
                    />
                    <label className="flex items-center gap-1 text-xs">
                        <span className="text-ink-soft dark:text-ink-dark-faint">{tr('schedules.provider')}</span>
                        <select
                            className="px-1.5 py-0.5 border border-line-strong dark:border-line-dark-strong rounded bg-white dark:bg-hover-dark-soft text-ink dark:text-ink-dark text-[10px]"
                            value={provider}
                            onChange={e => handleProviderChange(e.target.value as ConcreteChatProvider | '')}
                            data-testid="prompt-provider-select"
                        >
                            <option value="">{tr('common.default')}</option>
                            {SCHEDULE_PROVIDERS.map(p => <option key={p.value} value={p.value}>{p.label}</option>)}
                        </select>
                    </label>
                    <label className="flex items-center gap-1 text-xs">
                        <span className="text-ink-soft dark:text-ink-dark-faint">{tr('common.model')}</span>
                        <select
                            className="px-1.5 py-0.5 border border-line-strong dark:border-line-dark-strong rounded bg-white dark:bg-hover-dark-soft text-ink dark:text-ink-dark text-[10px]"
                            value={model}
                            onChange={e => setModel(e.target.value)}
                            data-testid="prompt-model-select"
                        >
                            <option value="">{tr('common.default')}</option>
                            {models.map(m => <option key={m} value={m}>{m}</option>)}
                        </select>
                    </label>
                </div>}

                {/* AI refine flow — only available when there is text to refine */}
                {refineOpen && !isScript && instructions.trim() && (
                    <ScheduleInstructionsRefinePanel
                        currentInstructions={instructions}
                        refine={handleRefineInstructions}
                        onApply={refined => { setInstructions(refined); setRefineOpen(false); }}
                        onCancel={() => setRefineOpen(false)}
                    />
                )}
            </div>

            <div className="flex flex-col gap-2">
                <span className="text-xs font-medium text-ink dark:text-ink-dark">{tr('schedules.schedule')}</span>
                <div className="flex flex-wrap gap-1.5" data-testid="prompt-schedule-chips">
                    {PROMPT_SCHEDULE_PRESETS.map(p => (
                        <button
                            key={p.value}
                            type="button"
                            className={cn(
                                'text-[11px] px-2.5 py-1 rounded-full border transition-colors',
                                preset === p.value
                                    ? 'border-accent bg-accent/10 text-accent font-medium'
                                    : 'border-line-strong dark:border-line-dark-strong text-ink-soft dark:text-ink-dark-faint hover:bg-panel dark:hover:bg-hover-dark-soft',
                            )}
                            onClick={() => setPreset(p.value)}
                            data-testid={`prompt-preset-${p.value}`}
                        >
                            {p.label}
                        </button>
                    ))}
                </div>

                {showTimePicker && (
                    <div className="flex items-center gap-2 text-xs" data-testid="prompt-time-picker">
                        <span className="text-ink-soft dark:text-ink-dark-faint">{tr('schedules.at')}</span>
                        <select
                            className="px-1.5 py-1 border border-line-strong dark:border-line-dark-strong rounded bg-white dark:bg-hover-dark-soft text-ink dark:text-ink-dark"
                            value={hour}
                            onChange={e => setHour(parseInt(e.target.value, 10))}
                            data-testid="prompt-hour-select"
                        >
                            {Array.from({ length: 24 }, (_, i) => (
                                <option key={i} value={i}>{String(i).padStart(2, '0')}</option>
                            ))}
                        </select>
                        <span className="text-ink-soft dark:text-ink-dark-faint">:</span>
                        <select
                            className="px-1.5 py-1 border border-line-strong dark:border-line-dark-strong rounded bg-white dark:bg-hover-dark-soft text-ink dark:text-ink-dark"
                            value={minute}
                            onChange={e => setMinute(parseInt(e.target.value, 10))}
                            data-testid="prompt-minute-select"
                        >
                            {[0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55].map(m => (
                                <option key={m} value={m}>{String(m).padStart(2, '0')}</option>
                            ))}
                        </select>
                        <span className="text-[11px] text-ink-soft dark:text-ink-dark-faint" data-testid="prompt-clock-note">{describeClockNote({ serverZone })}</span>
                    </div>
                )}

                {preset === 'hourly' && (
                    <div className="flex items-center gap-2 text-xs" data-testid="prompt-minute-picker">
                        <span className="text-ink-soft dark:text-ink-dark-faint">{tr('schedules.atMinute')}</span>
                        <select
                            className="px-1.5 py-1 border border-line-strong dark:border-line-dark-strong rounded bg-white dark:bg-hover-dark-soft text-ink dark:text-ink-dark"
                            value={minute}
                            onChange={e => setMinute(parseInt(e.target.value, 10))}
                            data-testid="prompt-hourly-minute-select"
                        >
                            {[0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55].map(m => (
                                <option key={m} value={m}>{String(m).padStart(2, '0')}</option>
                            ))}
                        </select>
                    </div>
                )}

                {/* Day picker for weekly */}
                {showDayPicker && (
                    <div className="flex flex-wrap gap-1" data-testid="prompt-day-picker">
                        {WEEKDAY_CHIPS.map(d => (
                            <button
                                key={d.value}
                                type="button"
                                className={cn(
                                    'text-[10px] px-2 py-0.5 rounded-full border transition-colors',
                                    dayOfWeek === d.value
                                        ? 'border-accent bg-accent/10 text-accent font-medium'
                                        : 'border-line-strong dark:border-line-dark-strong text-ink-soft dark:text-ink-dark-faint hover:bg-panel dark:hover:bg-hover-dark-soft',
                                )}
                                onClick={() => setDayOfWeek(d.value)}
                                data-testid={`prompt-day-${d.short.toLowerCase()}`}
                            >
                                {d.short}
                            </button>
                        ))}
                    </div>
                )}

                {/* Custom schedule trigger panel */}
                {preset === 'custom' && (
                    <div className="rounded border border-line-strong dark:border-line-dark-strong p-2" data-testid="prompt-custom-schedule">
                        <ScheduleTriggerPanel
                            mode={customTimingMode}
                            onModeChange={setCustomTimingMode}
                            intervalValue={customIntervalValue}
                            onIntervalValueChange={setCustomIntervalValue}
                            intervalUnit={customIntervalUnit}
                            onIntervalUnitChange={setCustomIntervalUnit}
                            cron={customCron}
                            onCronChange={setCustomCron}
                            serverZone={serverZone}
                            check={cronCheck}
                        />
                    </div>
                )}

                <div className="text-[11px] text-accent dark:text-[#4fc3f7]" data-testid="prompt-schedule-summary">
                    {scheduleSummary} {modeSummary}
                </div>
            </div>

            {/* Additional options (collapsible) */}
            <div className="flex flex-col gap-2">
                <button
                    type="button"
                    className="flex items-center gap-1 text-xs text-ink-soft dark:text-ink-dark-faint hover:text-ink dark:hover:text-ink-dark"
                    onClick={() => setOptionsOpen(o => !o)}
                    aria-expanded={optionsOpen}
                    data-testid="prompt-options-toggle"
                >
                    <span>{optionsOpen ? '▾' : '▸'}</span>
                    <span>{tr('schedules.additionalOptions')}</span>
                </button>

                {optionsOpen && (
                    <div className="flex flex-col gap-2 pl-3 border-l-2 border-line dark:border-line-dark" data-testid="prompt-options-panel">
                        <label className="flex flex-col gap-1">
                            <span className="text-[10px] text-ink-soft dark:text-ink-dark-faint">{isScript ? tr('schedules.workingDirectory') : tr('schedules.outputFolder')}</span>
                            <input
                                className="text-xs px-2 py-1.5 border border-line-strong dark:border-line-dark-strong rounded bg-white dark:bg-hover-dark-soft text-ink dark:text-ink-dark"
                                placeholder={isScript ? tr('schedules.repositoryRoot') : defaultOutputFolder(workspaceId)}
                                value={isScript ? workingDirectory : outputFolder}
                                onChange={e => (isScript ? setWorkingDirectory : setOutputFolder)(e.target.value)}
                                data-testid={isScript ? 'schedule-working-directory' : 'prompt-output-folder'}
                            />
                        </label>
                        <label className="flex items-center gap-2 text-xs">
                            <span className="text-ink-soft dark:text-ink-dark-faint">{tr('schedules.onFailure2')}</span>
                            <select
                                className="flex-1 px-2 py-1 border border-line-strong dark:border-line-dark-strong rounded bg-white dark:bg-hover-dark-soft text-ink dark:text-ink-dark"
                                value={onFailure}
                                onChange={e => setOnFailure(e.target.value)}
                                data-testid="prompt-on-failure"
                            >
                                <option value="notify">{tr('schedules.notify')}</option>
                                <option value="stop">{tr('schedules.stop')}</option>
                            </select>
                        </label>
                    </div>
                )}
            </div>

            {error && <div className="text-[10px] text-red-500" data-testid="prompt-form-error">{error}</div>}

            {/* Actions */}
            <div className="flex justify-end gap-1.5">
                <Button variant="secondary" size="sm" onClick={onCancel}>{tr('common.cancel')}</Button>
                <Button
                    variant="primary"
                    size="sm"
                    type="submit"
                    disabled={submitting || (!name.trim() || !instructions.trim()) || cronBlocked}
                    data-testid="prompt-submit-btn"
                >
                    {submitting ? (formMode === 'edit' ? tr('common.savingDots') : tr('schedules.creating')) : (formMode === 'edit' ? tr('common.save') : tr('common.create'))}
                </Button>
            </div>
        </form>
    );
}

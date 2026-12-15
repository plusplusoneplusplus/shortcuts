/**
 * Queue pause UI for the chat list: the pause-duration menu, task-delay section, pause marker rows and insert zones.
 */

import React, { useState, useEffect, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useAnchoredPanelPosition } from '../../shared/useAnchoredPanelPosition';
import { cn } from '../../ui';
import type { AgentProvidersQuotaResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { formatQuotaTypeLabel, getMostConstrainedProviderQuota, getQuotaPercent, getTightestFiniteQuotaType } from '../../shared/quotaUtils';

export type QueuePauseOptions = { durationHours?: number; until?: number | string };
export type PauseMenuScope = 'all' | 'autopilot';
type PauseDurationHours = NonNullable<QueuePauseOptions['durationHours']>;

/** A pause-marker insertion also carries the scope the marker will pause. */
export type QueuePauseInsertOptions = QueuePauseOptions & { scope?: PauseMenuScope };
const PAUSE_HOUR_PRESETS = [1, 2, 3, 4, 8] as const;

function pauseUntilMs(value: number | string | undefined): number | undefined {
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : undefined;
    }
    if (typeof value === 'string' && value.trim()) {
        const parsed = Date.parse(value);
        return Number.isFinite(parsed) ? parsed : undefined;
    }
    return undefined;
}

export function formatPauseRemaining(value: number | string | undefined, now: number): string | undefined {
    const until = pauseUntilMs(value);
    if (until === undefined) return undefined;
    const remainingMs = until - now;
    if (remainingMs <= 0) return undefined;
    if (remainingMs < 60000) return `${Math.max(1, Math.ceil(remainingMs / 1000))}s`;
    const totalMinutes = Math.ceil(remainingMs / 60000);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    if (hours <= 0) return `${minutes}m`;
    if (minutes === 0) return `${hours}h`;
    return `${hours}h ${minutes}m`;
}

/** Renders a float hour count as "Xh Ym" (minutes precision; sub-minute remainders dropped). */
function formatPauseDurationLabel(durationHours: number): string {
    const totalMinutes = Math.max(1, Math.floor(durationHours * 60));
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    if (hours <= 0) return `${minutes}m`;
    if (minutes === 0) return `${hours}h`;
    return `${hours}h ${minutes}m`;
}

export function formatPauseResumeTime(value: number | string | undefined): string | undefined {
    const until = pauseUntilMs(value);
    if (until === undefined) return undefined;
    return new Date(until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

/** One selectable group in {@link PauseDurationMenu}. */
type PauseMenuSectionSpec = {
    /** Section heading. Omitted for a single-section menu (the top pause pill). */
    label?: string;
    /** Suffix for every `data-testid` inside the section. */
    testIdScope: string;
    onSelect: (options?: QueuePauseOptions) => void;
};

const TASK_DELAY_PRESETS = [
    { value: null, label: 'Off', testId: 'off' },
    { value: 1, label: '1m', testId: '1' },
    { value: 5, label: '5m', testId: '5' },
    { value: 15, label: '15m', testId: '15' },
    { value: 30, label: '30m', testId: '30' },
    { value: 60, label: '1h', testId: '60' },
] as const;

function TaskDelaySection({
    scope,
    activeMinutes,
    pending,
    onSelect,
    onSkip,
}: {
    scope: PauseMenuScope;
    activeMinutes?: number;
    pending: boolean;
    onSelect: (minutes: number | null) => Promise<void>;
    onSkip: () => Promise<void>;
}) {
    const [customOpen, setCustomOpen] = useState(false);
    const [customValue, setCustomValue] = useState('');
    const [error, setError] = useState<string | null>(null);
    const [submitting, setSubmitting] = useState(false);
    const isCustomActive = activeMinutes !== undefined
        && !TASK_DELAY_PRESETS.some(preset => preset.value === activeMinutes);

    const apply = async (minutes: number | null) => {
        setSubmitting(true);
        setError(null);
        try {
            await onSelect(minutes);
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'Could not update task delay');
        } finally {
            setSubmitting(false);
        }
    };

    const skip = async () => {
        setSubmitting(true);
        setError(null);
        try {
            await onSkip();
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'Could not skip task delay');
        } finally {
            setSubmitting(false);
        }
    };

    const submitCustom = () => {
        const parsed = Number(customValue.trim() || NaN);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1440) {
            setError('Enter a whole number of minutes from 1 to 1440');
            return;
        }
        void apply(parsed);
    };

    return (
        <div className="mt-1 pt-1 border-t border-[#e8e8e8] dark:border-[#3f3f46]">
            <div className="px-2 pt-1 pb-0.5 text-[10px] font-semibold uppercase tracking-wide text-[#6e6e6e] dark:text-[#999]">
                Delay between tasks
            </div>
            {pending && (
                <button
                    type="button"
                    disabled={submitting}
                    className="block w-full text-left px-2 py-1.5 rounded font-medium text-emerald-700 dark:text-emerald-400 hover:bg-black/[0.04] dark:hover:bg-white/[0.06] disabled:opacity-50 disabled:cursor-not-allowed"
                    onClick={() => void skip()}
                    data-testid={`task-delay-${scope}-skip`}
                >
                    Start next now
                </button>
            )}
            {TASK_DELAY_PRESETS.map(preset => {
                const active = preset.value === (activeMinutes ?? null);
                return (
                    <button
                        key={preset.testId}
                        type="button"
                        disabled={submitting}
                        className="flex w-full items-center justify-between px-2 py-1.5 rounded text-[#1e1e1e] dark:text-[#cccccc] hover:bg-black/[0.04] dark:hover:bg-white/[0.06] disabled:opacity-50 disabled:cursor-not-allowed"
                        onClick={() => void apply(preset.value)}
                        data-testid={`task-delay-${scope}-${preset.testId}`}
                    >
                        <span>{preset.label}</span>
                        {active && <span aria-label="Active task delay">✓</span>}
                    </button>
                );
            })}
            {!customOpen ? (
                <button
                    type="button"
                    disabled={submitting}
                    className="flex w-full items-center justify-between px-2 py-1.5 rounded text-[#1e1e1e] dark:text-[#cccccc] hover:bg-black/[0.04] dark:hover:bg-white/[0.06] disabled:opacity-50 disabled:cursor-not-allowed"
                    onClick={() => setCustomOpen(true)}
                    data-testid={`task-delay-${scope}-custom`}
                >
                    <span>{isCustomActive ? `Custom… (${activeMinutes}m)` : 'Custom…'}</span>
                    {isCustomActive && <span aria-label="Active task delay">✓</span>}
                </button>
            ) : (
                <div className="px-2 py-1.5" data-testid={`task-delay-${scope}-custom-editor`}>
                    <div className="flex items-center gap-1.5">
                        <input
                            type="number"
                            min={1}
                            max={1440}
                            step={1}
                            autoFocus
                            disabled={submitting}
                            value={customValue}
                            onChange={(event) => { setCustomValue(event.target.value); setError(null); }}
                            onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); submitCustom(); } }}
                            placeholder="Minutes"
                            className="w-20 px-1.5 py-0.5 rounded border border-[#d0d0d0] dark:border-[#3f3f46] bg-white dark:bg-[#1e1e1e] text-[#1e1e1e] dark:text-[#cccccc] disabled:opacity-50"
                            data-testid={`task-delay-${scope}-custom-input`}
                        />
                        <span className="text-[#6e6e6e] dark:text-[#999]">minutes</span>
                        <button
                            type="button"
                            disabled={submitting}
                            className="px-1.5 py-0.5 rounded text-[#1e1e1e] dark:text-[#cccccc] hover:bg-black/[0.04] dark:hover:bg-white/[0.06] disabled:opacity-50"
                            onClick={submitCustom}
                            title="Apply task delay"
                            data-testid={`task-delay-${scope}-custom-submit`}
                        >
                            ✓
                        </button>
                    </div>
                </div>
            )}
            {error && (
                <div className="px-2 mt-1 text-[10px] text-[#d1242f] dark:text-[#f85149]" data-testid={`task-delay-${scope}-custom-error`}>
                    {error}
                </div>
            )}
        </div>
    );
}

/**
 * One labelled group inside {@link PauseDurationMenu}: "Until resumed", the hour
 * presets, the custom-hours editor and (when quota data is available) the
 * quota-derived rows. Each section owns its own custom-hours state so two
 * sections in the same menu do not share an open editor.
 */
function PauseDurationSection({
    label,
    testIdScope,
    onSelect,
    now,
    mostConstrained,
    mostConstrainedResetFuture,
    allConstrainedResetMs,
}: PauseMenuSectionSpec & {
    now: number;
    mostConstrained: ReturnType<typeof getMostConstrainedProviderQuota>;
    mostConstrainedResetFuture?: number;
    allConstrainedResetMs?: number;
}) {
    const [customOpen, setCustomOpen] = useState(false);
    const [customValue, setCustomValue] = useState('');
    const [customError, setCustomError] = useState<string | null>(null);

    const submitCustom = () => {
        const parsed = Number(customValue.trim() || NaN);
        if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 24) {
            setCustomError('Enter a number of hours greater than 0 and at most 24');
            return;
        }
        setCustomError(null);
        onSelect({ durationHours: parsed });
    };

    return (
        <>
            {label && (
                <div
                    className="px-2 pt-1 pb-0.5 text-[10px] font-semibold uppercase tracking-wide text-[#6e6e6e] dark:text-[#999]"
                    data-testid={`pause-duration-${testIdScope}-label`}
                >
                    {label}
                </div>
            )}
            <button
                type="button"
                className="block w-full text-left px-2 py-1.5 rounded text-[#1e1e1e] dark:text-[#cccccc] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
                onClick={() => onSelect()}
                data-testid={`pause-duration-${testIdScope}-indefinite`}
            >
                Until resumed
            </button>
            {PAUSE_HOUR_PRESETS.map(hours => (
                <button
                    key={hours}
                    type="button"
                    className="block w-full text-left px-2 py-1.5 rounded text-[#1e1e1e] dark:text-[#cccccc] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
                    onClick={() => onSelect({ durationHours: hours })}
                    data-testid={`pause-duration-${testIdScope}-${hours}h`}
                >
                    {hours} {hours === 1 ? 'hour' : 'hours'}
                </button>
            ))}
            {!customOpen ? (
                <button
                    type="button"
                    className="block w-full text-left px-2 py-1.5 rounded text-[#1e1e1e] dark:text-[#cccccc] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
                    onClick={() => setCustomOpen(true)}
                    data-testid={`pause-duration-${testIdScope}-custom`}
                >
                    Custom…
                </button>
            ) : (
                <div className="px-2 py-1.5" data-testid={`pause-duration-${testIdScope}-custom-editor`}>
                    <div className="flex items-center gap-1.5">
                        <input
                            type="number"
                            min={0}
                            max={24}
                            step="any"
                            autoFocus
                            value={customValue}
                            onChange={(e) => { setCustomValue(e.target.value); setCustomError(null); }}
                            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); submitCustom(); } }}
                            placeholder="Hours"
                            className="w-16 px-1.5 py-0.5 rounded border border-[#d0d0d0] dark:border-[#3f3f46] bg-white dark:bg-[#1e1e1e] text-[#1e1e1e] dark:text-[#cccccc]"
                            data-testid={`pause-duration-${testIdScope}-custom-input`}
                        />
                        <span className="text-[#6e6e6e] dark:text-[#999]">hours</span>
                        <button
                            type="button"
                            className="px-1.5 py-0.5 rounded text-[#1e1e1e] dark:text-[#cccccc] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
                            onClick={submitCustom}
                            title="Apply custom duration"
                            data-testid={`pause-duration-${testIdScope}-custom-submit`}
                        >
                            ✓
                        </button>
                    </div>
                    {customError && (
                        <div
                            className="mt-1 text-[10px] text-[#d1242f] dark:text-[#f85149]"
                            data-testid={`pause-duration-${testIdScope}-custom-error`}
                        >
                            {customError}
                        </div>
                    )}
                </div>
            )}
            {mostConstrained && mostConstrainedResetFuture !== undefined && (
                <>
                    <div className="my-1 border-t border-[#e8e8e8] dark:border-[#3f3f46]" />
                    <button
                        type="button"
                        className="block w-full text-left px-2 py-1.5 rounded text-[#1e1e1e] dark:text-[#cccccc] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
                        onClick={() => onSelect({ until: mostConstrainedResetFuture })}
                        data-testid={`pause-duration-${testIdScope}-until-provider-resets`}
                    >
                        <span className="block">
                            Until {mostConstrained.provider.id} {formatQuotaTypeLabel(mostConstrained.quotaType.type)} resets
                        </span>
                        <span className="block text-[10px] text-[#6e6e6e] dark:text-[#999]">
                            {formatPauseRemaining(mostConstrainedResetFuture, now)} left
                        </span>
                    </button>
                </>
            )}
            {allConstrainedResetMs !== undefined &&
                (mostConstrainedResetFuture === undefined || allConstrainedResetMs !== mostConstrainedResetFuture) && (
                <button
                    type="button"
                    className="block w-full text-left px-2 py-1.5 rounded text-[#1e1e1e] dark:text-[#cccccc] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
                    onClick={() => onSelect({ until: allConstrainedResetMs })}
                    data-testid={`pause-duration-${testIdScope}-until-all-recover`}
                >
                    <span className="block">Until all quotas recover</span>
                    <span className="block text-[10px] text-[#6e6e6e] dark:text-[#999]">
                        {formatPauseRemaining(allConstrainedResetMs, now)} left
                    </span>
                </button>
            )}
        </>
    );
}

/**
 * Pause duration picker. Renders one or more labelled sections — the top pause
 * pill passes a single unlabelled section, the queue insert zone passes a
 * "Pause all" and a "Pause autopilot" section so one click picks scope and
 * duration together.
 */
export function PauseDurationMenu({
    testIdScope,
    sections,
    quotaData,
    taskDelay,
    anchorRef,
    onClose,
}: {
    testIdScope: string;
    sections: PauseMenuSectionSpec[];
    quotaData?: AgentProvidersQuotaResponse | null;
    taskDelay?: {
        scope: PauseMenuScope;
        activeMinutes?: number;
        pending: boolean;
        onSelect: (minutes: number | null) => Promise<void>;
        onSkip: () => Promise<void>;
    };
    anchorRef: React.RefObject<HTMLElement | null>;
    onClose: () => void;
}) {
    const panelRef = useRef<HTMLDivElement>(null);
    const position = useAnchoredPanelPosition({
        open: true, placement: 'down', constrainHeight: true,
        triggerRef: anchorRef, panelRef,
        onAnchorHidden: onClose,
    });
    useLayoutEffect(() => {
        panelRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    }, []);
    useEffect(() => {
        const outside = (event: MouseEvent | TouchEvent) => {
            const target = event.target as Node;
            if (!anchorRef.current?.contains(target) && !panelRef.current?.contains(target)) onClose();
        };
        const escape = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            onClose();
            anchorRef.current?.focus();
        };
        document.addEventListener('mousedown', outside);
        document.addEventListener('touchstart', outside);
        document.addEventListener('keydown', escape);
        return () => {
            document.removeEventListener('mousedown', outside);
            document.removeEventListener('touchstart', outside);
            document.removeEventListener('keydown', escape);
        };
    }, [anchorRef, onClose]);
    const now = Date.now();

    const mostConstrained = getMostConstrainedProviderQuota(quotaData);
    const mostConstrainedResetDate = mostConstrained?.quotaType.resetDate;
    const mostConstrainedResetMs = mostConstrainedResetDate ? Date.parse(mostConstrainedResetDate) : undefined;
    const mostConstrainedResetFuture =
        mostConstrainedResetMs !== undefined && Number.isFinite(mostConstrainedResetMs) && mostConstrainedResetMs > now
            ? mostConstrainedResetMs
            : undefined;

    // max(resetDate) across constrained (<50%) providers for "until all recover"
    let allConstrainedResetMs: number | undefined;
    for (const provider of quotaData?.providers ?? []) {
        if (provider.error) continue;
        const tightest = getTightestFiniteQuotaType(provider.quotaTypes);
        if (!tightest) continue;
        if (getQuotaPercent(tightest.remainingPercentage) >= 50) continue;
        if (!tightest.resetDate) continue;
        const ms = Date.parse(tightest.resetDate);
        if (!Number.isFinite(ms) || ms <= now) continue;
        if (allConstrainedResetMs === undefined || ms > allConstrainedResetMs) allConstrainedResetMs = ms;
    }

    return createPortal(
        <div
            ref={panelRef}
            style={{ position: 'fixed', ...position }}
            className="z-[10003] w-52 overflow-y-auto overscroll-contain break-words rounded border border-[#d0d0d0] dark:border-[#3f3f46] bg-white dark:bg-[#252526] shadow-lg p-1 text-xs"
            data-testid={`pause-duration-menu-${testIdScope}`}
            onClick={(e) => e.stopPropagation()}
        >
            {quotaData && quotaData.providers.some(p => !p.error && getTightestFiniteQuotaType(p.quotaTypes)) && (
                <div
                    className="px-2 pt-1 pb-1.5 mb-1 border-b border-[#e8e8e8] dark:border-[#3f3f46]"
                    data-testid={`pause-duration-quota-strip-${testIdScope}`}
                >
                    {quotaData.providers.map(provider => {
                        if (provider.error) return null;
                        const tightest = getTightestFiniteQuotaType(provider.quotaTypes);
                        if (!tightest) return null;
                        const pct = getQuotaPercent(tightest.remainingPercentage);
                        const barColor = pct < 25 ? '#d1242f' : pct < 50 ? '#bf8700' : '#1a7f37';
                        const countdown = formatPauseRemaining(tightest.resetDate, now);
                        return (
                            <div key={provider.id} className="flex items-center gap-1.5 py-0.5" data-testid={`pause-duration-quota-row-${provider.id}`}>
                                <span className="w-12 shrink-0 text-[10px] text-[#6e6e6e] dark:text-[#999] capitalize">{provider.id}</span>
                                <div className="flex-1 h-1 rounded-full bg-[#e8e8e8] dark:bg-[#3f3f46] overflow-hidden">
                                    <div className="h-full rounded-full" style={{ width: `${pct}%`, backgroundColor: barColor }} />
                                </div>
                                <span className="w-8 text-right text-[10px] font-medium" style={{ color: barColor }}>{pct}%</span>
                                {countdown && (
                                    <span className="text-[10px] text-[#6e6e6e] dark:text-[#999] whitespace-nowrap">{countdown}</span>
                                )}
                            </div>
                        );
                    })}
                </div>
            )}
            {sections.map((section, sectionIndex) => (
                <React.Fragment key={section.testIdScope}>
                    {sectionIndex > 0 && <div className="my-1 border-t border-[#e8e8e8] dark:border-[#3f3f46]" />}
                    <PauseDurationSection
                        {...section}
                        now={now}
                        mostConstrained={mostConstrained}
                        mostConstrainedResetFuture={mostConstrainedResetFuture}
                        allConstrainedResetMs={allConstrainedResetMs}
                    />
                </React.Fragment>
            ))}
            {taskDelay && <TaskDelaySection {...taskDelay} />}
        </div>,
        document.body,
    );
}

export function PauseMarkerRow({ markerId, durationHours, scope, onRemove }: {
    markerId: string;
    durationHours?: PauseDurationHours;
    /** Absent means all-scope, matching the wire and DB contract. */
    scope?: PauseMenuScope;
    onRemove: () => void;
}) {
    const isAutopilotScoped = scope === 'autopilot';
    const durationLabel = durationHours === undefined ? undefined : formatPauseDurationLabel(durationHours);
    const subject = isAutopilotScoped ? 'Autopilot' : 'Queue';
    const label = durationLabel === undefined ? `${subject} pauses here` : `${subject} pauses here · ${durationLabel}`;
    const what = isAutopilotScoped ? 'Autopilot tasks' : 'Queue';
    return (
        <div
            className={cn(
                'flex items-center gap-1.5 px-2 py-1 rounded border border-dashed text-xs',
                isAutopilotScoped
                    // Match the AP pill's amber accent rather than inventing a colour.
                    ? 'border-amber-400/60 dark:border-amber-500/50 bg-amber-500/5 text-amber-700 dark:text-amber-400'
                    : 'border-yellow-400/60 dark:border-yellow-500/50 bg-yellow-500/5 text-yellow-700 dark:text-yellow-400',
            )}
            data-testid="pause-marker-row"
            data-scope={isAutopilotScoped ? 'autopilot' : 'all'}
            title={durationLabel === undefined
                ? `${what} will pause when it reaches this point`
                : `${what} will pause for ${durationLabel} when it reaches this point`}
        >
            <span className="shrink-0 text-[11px]">⏸</span>
            <span className="flex-1 text-[11px]">{label}</span>
            <button
                className="shrink-0 text-[10px] opacity-50 hover:opacity-100 transition-opacity leading-none"
                onClick={onRemove}
                title="Remove pause point"
                data-testid="pause-marker-remove-btn"
            >
                ✕
            </button>
        </div>
    );
}

export function PauseInsertZone({ index, active, menuOpen, onCloseMenu, onMouseEnter, onMouseLeave, onClick, onSelectDuration, quotaData }: {
    index: number;
    active: boolean;
    menuOpen: boolean;
    onCloseMenu: () => void;
    onMouseEnter: () => void;
    onMouseLeave: () => void;
    onClick: () => void;
    onSelectDuration: (options?: QueuePauseInsertOptions) => void;
    quotaData: AgentProvidersQuotaResponse | null;
}) {
    const anchorRef = useRef<HTMLDivElement>(null);
    return (
        <div
            className={cn(
                'relative flex items-center justify-center overflow-visible transition-all duration-150 ease-in-out cursor-pointer group',
                active ? 'h-7 opacity-100' : 'h-1 opacity-0',
            )}
            ref={anchorRef}
            tabIndex={-1}
            onMouseEnter={onMouseEnter}
            onMouseLeave={onMouseLeave}
            onClick={onClick}
            data-testid={`pause-insert-zone-${index}`}
            title="Insert pause here"
        >
            {active && (
                <div className="flex items-center gap-1 text-[10px] text-yellow-600 dark:text-yellow-400 border border-dashed border-yellow-400/60 rounded px-2 py-0.5 w-full justify-center">
                    <span>⏸</span>
                    <span>Insert pause here</span>
                </div>
            )}
            {menuOpen && (
                <PauseDurationMenu
                    anchorRef={anchorRef}
                    onClose={onCloseMenu}
                    testIdScope={`insert-${index}`}
                    sections={[
                        {
                            label: 'Pause all',
                            // Unsuffixed so the pre-scope insert-zone test ids stay stable.
                            testIdScope: `insert-${index}`,
                            onSelect: (options) => onSelectDuration(options),
                        },
                        {
                            label: 'Pause autopilot',
                            testIdScope: `insert-${index}-autopilot`,
                            onSelect: (options) => onSelectDuration({ ...options, scope: 'autopilot' }),
                        },
                    ]}
                    quotaData={quotaData}
                />
            )}
        </div>
    );
}

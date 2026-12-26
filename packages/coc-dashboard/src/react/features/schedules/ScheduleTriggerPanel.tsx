import { SegmentedControl } from '../../ui/SegmentedControl';
import { CRON_EXAMPLES } from '../../utils/cron';
import { describeClockNote, describeNextRun, describeScheduleClock } from './scheduleClock';
import type { CronCheckState } from './useCronCheck';
import { tr } from '../../../i18n';

export interface ScheduleTriggerPanelProps {
    mode: 'interval' | 'cron';
    onModeChange: (m: 'interval' | 'cron') => void;
    intervalValue: string;
    onIntervalValueChange: (v: string) => void;
    intervalUnit: string;
    onIntervalUnitChange: (u: string) => void;
    cron: string;
    onCronChange: (c: string) => void;
    /** IANA zone of the server whose clock the cron uses. */
    serverZone?: string;
    /** The server's verdict on `cron`. */
    check?: CronCheckState;
}

const SCHEDULE_MODE_OPTIONS = [
    { value: 'interval' as const, label: tr('schedules.interval'), testId: 'schedule-trigger-mode-interval' },
    { value: 'cron' as const, label: tr('schedules.cron'), testId: 'schedule-trigger-mode-cron' },
] as const;

/**
 * Self-contained panel covering the "when" section of a schedule:
 *  - Interval vs Cron toggle
 *  - Interval inputs (value + unit) OR Cron expression + helper chips
 */
export function ScheduleTriggerPanel({
    mode,
    onModeChange,
    intervalValue,
    onIntervalValueChange,
    intervalUnit,
    onIntervalUnitChange,
    cron,
    onCronChange,
    serverZone,
    check,
}: ScheduleTriggerPanelProps) {
    const cronDescription = check?.state === 'ok' ? describeScheduleClock(check.text, { serverZone: check.timeZone || serverZone }) : '';
    const nextRun = check?.state === 'ok' && check.nextRun
        ? new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(check.nextRun))
        : '';

    return (
        <div className="flex flex-col gap-2">
            {/* Interval / Cron toggle */}
            <SegmentedControl
                options={SCHEDULE_MODE_OPTIONS}
                value={mode}
                onChange={onModeChange}
            />

            {mode === 'interval' ? (
                <div className="flex items-center gap-1.5 text-xs">
                    <span className="text-ink-soft dark:text-ink-dark-faint">{tr('schedules.runEvery')}</span>
                    <input
                        type="number"
                        min="1"
                        className="w-14 px-2 py-1 border border-line-strong dark:border-line-dark-strong rounded bg-white dark:bg-hover-dark-soft text-ink dark:text-ink-dark"
                        value={intervalValue}
                        onChange={e => onIntervalValueChange(e.target.value)}
                    />
                    <select
                        className="px-2 py-1 border border-line-strong dark:border-line-dark-strong rounded bg-white dark:bg-hover-dark-soft text-ink dark:text-ink-dark"
                        value={intervalUnit}
                        onChange={e => onIntervalUnitChange(e.target.value)}
                    >
                        <option value="minutes">{tr('schedules.minutes')}</option>
                        <option value="hours">{tr('schedules.hours')}</option>
                        <option value="days">{tr('schedules.days')}</option>
                    </select>
                </div>
            ) : (
                <div className="flex flex-col gap-1.5" data-testid="cron-hint-panel">
                    <input
                        className="text-xs px-2 py-1.5 border border-line-strong dark:border-line-dark-strong rounded bg-white dark:bg-hover-dark-soft text-ink dark:text-ink-dark font-mono"
                        placeholder="0 9 * * *"
                        value={cron}
                        onChange={e => onCronChange(e.target.value)}
                    />
                    {/* Simplified field legend — single faded hint line instead of five badge chips */}
                    <span className="text-[9px] text-ink-faint font-mono" data-testid="cron-field-legend">
                        {tr('schedules.minHrDomMonDow')}
                    </span>
                    <span className="text-[10px] text-ink-soft dark:text-ink-dark-faint" data-testid="cron-clock-note">{describeClockNote({ serverZone })}</span>
                    {check?.state === 'invalid' && (
                        <div className="text-[10px] text-red-500" role="alert" data-testid="cron-error">{check.error}</div>
                    )}
                    {check?.state === 'failed' && (
                        <div className="text-[10px] text-red-500" role="alert" data-testid="cron-error">{tr('schedules.cronCheckUnavailable')}</div>
                    )}
                    {check?.state === 'checking' && cron.trim() && (
                        <div className="text-[10px] text-ink-soft dark:text-ink-dark-faint" data-testid="cron-checking">{tr('schedules.checkingCron')}</div>
                    )}
                    {cronDescription && (
                        <div className="text-[10px] text-accent dark:text-[#4fc3f7]" data-testid="cron-description">
                            {cronDescription}
                        </div>
                    )}
                    {nextRun && (
                        <div className="text-[10px] text-accent dark:text-[#4fc3f7]" data-testid="cron-next-run"
                            title={describeNextRun(check?.state === 'ok' ? check.nextRun : null, { serverZone: check?.state === 'ok' ? check.timeZone || serverZone : serverZone })}>
                            {tr('schedules.cronNextRunAt', { time: nextRun })}
                        </div>
                    )}
                    <div className="flex flex-wrap gap-1" data-testid="cron-examples">
                        {CRON_EXAMPLES.map(ex => (
                            <button
                                key={ex.expr}
                                type="button"
                                className="text-[9px] px-1.5 py-0.5 rounded border border-line-strong dark:border-line-dark-strong bg-white dark:bg-hover-dark-soft text-ink-soft dark:text-ink-dark-faint hover:bg-hover dark:hover:bg-[#333] hover:text-ink dark:hover:text-ink-dark transition-colors"
                                onClick={() => onCronChange(ex.expr)}
                                title={ex.expr}
                                data-testid={`cron-example-${ex.expr.replace(/\s+/g, '-')}`}
                            >
                                {ex.label}
                            </button>
                        ))}
                    </div>
                </div>
            )}
        </div>
    );
}

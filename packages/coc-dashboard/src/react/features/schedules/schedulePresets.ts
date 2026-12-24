import { tr } from '../../../i18n';

export type PromptSchedulePreset = 'manual' | 'hourly' | 'daily' | 'weekdays' | 'weekly' | 'custom';

export interface PresetOption {
    value: PromptSchedulePreset;
    label: string;
}

export const PROMPT_SCHEDULE_PRESETS: PresetOption[] = [
    { value: 'manual', label: tr('schedules.manual') },
    { value: 'hourly', label: tr('schedules.hourly') },
    { value: 'daily', label: tr('schedules.daily') },
    { value: 'weekdays', label: tr('schedules.weekdays') },
    { value: 'weekly', label: tr('schedules.weekly') },
    { value: 'custom', label: tr('schedules.custom') },
];

export const WEEKDAY_CHIPS: Array<{ value: string; label: string; short: string }> = [
    { value: '1', label: tr('schedules.monday'), short: tr('schedules.mon') },
    { value: '2', label: tr('schedules.tuesday'), short: tr('schedules.tue') },
    { value: '3', label: tr('schedules.wednesday'), short: tr('schedules.wed') },
    { value: '4', label: tr('schedules.thursday'), short: tr('schedules.thu') },
    { value: '5', label: tr('schedules.friday'), short: tr('schedules.fri') },
    { value: '6', label: tr('schedules.saturday'), short: tr('schedules.sat') },
    { value: '0', label: tr('schedules.sunday'), short: tr('schedules.sun') },
];

/** The cron for a preset; `null` for 'manual', which has no time trigger. */
export function presetToCron(preset: PromptSchedulePreset, hour: number, minute: number, dayOfWeek: string): string | null {
    const mm = String(minute);
    const hh = String(hour);
    switch (preset) {
        case 'manual': return null;
        case 'hourly': return `${mm} * * * *`;
        case 'daily': return `${mm} ${hh} * * *`;
        case 'weekdays': return `${mm} ${hh} * * 1-5`;
        case 'weekly': return `${mm} ${hh} * * ${dayOfWeek}`;
        case 'custom': return `${mm} ${hh} * * *`;
    }
}

type InferredPreset = { preset: PromptSchedulePreset; hour: number; minute: number; dayOfWeek: string };

/**
 * The preset a saved cron reads as. Only one the preset writes back unchanged counts: `0/15 * * * *` would read as
 * "hourly at :00" and saving would rewrite it, so it opens as Custom with its own text.
 */
export function inferPresetFromCron(cron: string): InferredPreset {
    const inferred = readPresetFromCron(cron);
    if (inferred.preset === 'custom') return inferred;
    const written = presetToCron(inferred.preset, inferred.hour, inferred.minute, inferred.dayOfWeek);
    return written === cron.trim().split(/\s+/).join(' ') ? inferred : { ...inferred, preset: 'custom' };
}

function readPresetFromCron(cron: string): InferredPreset {
    const parts = cron.trim().split(/\s+/);
    if (parts.length !== 5) {
        return { preset: 'custom', hour: 9, minute: 0, dayOfWeek: '1' };
    }
    const [min, hr, dom, mon, dow] = parts;

    // Hourly: N * * * *
    if (hr === '*' && dom === '*' && mon === '*' && dow === '*') {
        const m = parseInt(min, 10);
        return { preset: 'hourly', hour: 9, minute: isNaN(m) ? 0 : m, dayOfWeek: '1' };
    }

    // Need fixed hour and minute for daily/weekdays/weekly
    const parsedMin = parseInt(min, 10);
    const parsedHr = parseInt(hr, 10);
    if (isNaN(parsedMin) || isNaN(parsedHr)) {
        return { preset: 'custom', hour: 9, minute: 0, dayOfWeek: '1' };
    }

    if (dom === '*' && mon === '*') {
        if (dow === '*') return { preset: 'daily', hour: parsedHr, minute: parsedMin, dayOfWeek: '1' };
        if (dow === '1-5') return { preset: 'weekdays', hour: parsedHr, minute: parsedMin, dayOfWeek: '1' };
        if (/^[0-7]$/.test(dow)) return { preset: 'weekly', hour: parsedHr, minute: parsedMin, dayOfWeek: dow };
    }

    return { preset: 'custom', hour: parsedHr, minute: parsedMin, dayOfWeek: '1' };
}

export function describePromptSchedule(preset: PromptSchedulePreset, hour: number, minute: number, dayOfWeek: string): string {
    const time = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    const dayName = WEEKDAY_CHIPS.find(d => d.value === dayOfWeek)?.label ?? tr('ui.monday');
    switch (preset) {
        case 'manual': return tr('schedules.noTimerRunsByHandOr');
        case 'hourly': return tr('schedules.runsEveryHourAtValue', { value: String(minute).padStart(2, '0') });
        case 'daily': return tr('schedules.runsDailyAtTime', { time });
        case 'weekdays': return tr('schedules.runsWeekdaysAtTime', { time });
        case 'weekly': return tr('schedules.runsEveryDayNameAtTime', { dayName, time });
        case 'custom': return tr('schedules.customSchedule');
    }
}

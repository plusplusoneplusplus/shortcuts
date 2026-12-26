import { language, tr } from '../../i18n';

export const WEEKDAY_NAMES: Record<string, string> = {
    '0': tr('ui.sunday'), '1': tr('ui.monday'), '2': tr('ui.tuesday'), '3': tr('ui.wednesday'),
    '4': tr('ui.thursday'), '5': tr('ui.friday'), '6': tr('ui.saturday'), '7': tr('ui.sunday'),
};

/** Human-readable description for common cron patterns. Returns '' for unrecognized. */
export function describeCron(expr: string): string {
    const p = expr.trim().split(/\s+/);
    if (p.length !== 5) return '';
    const [min, hr, dom, mon, dow] = p;

    if (min === '*' && hr === '*' && dom === '*' && mon === '*' && dow === '*') return tr('ui.everyMinute');

    const minStep = min.match(/^\*\/(\d+)$/);
    if (minStep && hr === '*' && dom === '*' && mon === '*' && dow === '*') {
        return minStep[1] === '1' ? tr('ui.everyMinStepMinute', { minStep: minStep[1] }) : tr('ui.everyMinStepMinutes', { minStep: minStep[1] });
    }

    const hrStep = hr.match(/^\*\/(\d+)$/);
    if (min === '0' && hrStep && dom === '*' && mon === '*' && dow === '*') {
        return hrStep[1] === '1' ? tr('ui.everyHrStepHour', { hrStep: hrStep[1] }) : tr('ui.everyHrStepHours', { hrStep: hrStep[1] });
    }

    if (min === '0' && hr === '*' && dom === '*' && mon === '*' && dow === '*') return tr('ui.everyHour');
    if (/^\d+$/.test(min) && hr === '*' && dom === '*' && mon === '*' && dow === '*') return tr('ui.everyHourAtValue', { value: min.padStart(2, '0') });

    if (/^\d+$/.test(min) && /^\d+$/.test(hr) && dom === '*' && mon === '*') {
        const hh = hr.padStart(2, '0');
        const mm = min.padStart(2, '0');
        const time = `${hh}:${mm}`;
        if (dow === '*') return tr('ui.everyDayAtTime', { time });
        if (dow === '1-5') return tr('ui.weekdaysAtTime', { time });
        if (dow === '0,6' || dow === '6,0' || dow === '6,7' || dow === '7,6' || dow === '6-7') return tr('ui.weekendsAtTime', { time });
        if (WEEKDAY_NAMES[dow]) return tr('ui.everyWeekdayNamesAtTime', { WEEKDAY_NAMES: WEEKDAY_NAMES[dow], time });
    }

    if (/^\d+$/.test(min) && /^\d+$/.test(hr) && /^\d+$/.test(dom) && mon === '*' && dow === '*') {
        const hh = hr.padStart(2, '0');
        const mm = min.padStart(2, '0');
        const d = parseInt(dom, 10);
        const suffix = d === 1 ? 'st' : d === 2 ? 'nd' : d === 3 ? 'rd' : 'th';
        return tr('ui.dayOfEveryMonthAt', { day: language === 'en' ? `${d}${suffix}` : d, hh, mm });
    }

    return '';
}

export const CRON_EXAMPLES: { label: string; expr: string }[] = [
    { label: tr('ui.everyMinute'), expr: '* * * * *' },
    { label: tr('ui.every5Minutes'), expr: '*/5 * * * *' },
    { label: tr('ui.everyHour'), expr: '0 * * * *' },
    { label: tr('ui.every6Hours'), expr: '0 */6 * * *' },
    { label: tr('ui.dailyAt9Am'), expr: '0 9 * * *' },
    { label: tr('ui.weekdaysAt9Am'), expr: '0 9 * * 1-5' },
    { label: tr('ui.everySundayAtMidnight'), expr: '0 0 * * 0' },
    { label: tr('ui.n1stOfMonthAtNoon'), expr: '0 12 1 * *' },
];

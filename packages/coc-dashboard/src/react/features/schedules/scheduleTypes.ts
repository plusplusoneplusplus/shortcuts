export type PromptScheduleMode = 'ask' | 'autopilot';

export function normalizePromptScheduleMode(mode: unknown, fallback: PromptScheduleMode = 'ask'): PromptScheduleMode {
    if (mode === 'autopilot') return 'autopilot';
    if (mode === 'ask' || mode === 'plan') return 'ask';
    return fallback;
}

import { describeRepoEventTrigger, type Schedule } from '@plusplusoneplusplus/coc-shared/coc';
import { describeNextRun, describeScheduleClock } from './scheduleClock';
import { tr } from '../../../i18n';

export type { Schedule, ScheduleRunRecord as RunRecord } from '@plusplusoneplusplus/coc-shared/coc';

type ScheduleClockFields = Pick<Schedule, 'cronDescription' | 'cronTimeZone' | 'nextRun'>;

/** The timer in words, on the server's clock with the viewer's time when the zones differ. */
export function describeScheduleTimer(schedule: Partial<ScheduleClockFields>): string | null {
    if (!schedule.cronDescription) return null;
    return describeScheduleClock(schedule.cronDescription, { serverZone: schedule.cronTimeZone, nextRun: schedule.nextRun });
}

/** Hover text with the exact next run; undefined when there is none. */
export function describeScheduleNextRun(schedule: Partial<Pick<Schedule, 'cronTimeZone' | 'nextRun' | 'status'>>): string | undefined {
    if (schedule.status && schedule.status !== 'active') return undefined;
    return describeNextRun(schedule.nextRun, { serverZone: schedule.cronTimeZone });
}

/** What starts the schedule, for list rows and headers. */
export function describeScheduleTriggers(schedule: Pick<Schedule, 'cronDescription' | 'api' | 'events'> & Partial<ScheduleClockFields>): string {
    const parts = [
        describeScheduleTimer(schedule),
        ...(schedule.events ?? []).map(describeRepoEventTrigger),
        schedule.api ? 'API' : null,
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(' · ') : tr('schedules.runByHand');
}

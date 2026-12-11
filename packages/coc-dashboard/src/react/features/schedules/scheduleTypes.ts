export type PromptScheduleMode = 'ask' | 'autopilot';

export function normalizePromptScheduleMode(mode: unknown, fallback: PromptScheduleMode = 'ask'): PromptScheduleMode {
    if (mode === 'autopilot') return 'autopilot';
    if (mode === 'ask' || mode === 'plan') return 'ask';
    return fallback;
}

import type { Schedule } from '@plusplusoneplusplus/coc-client';

export type { Schedule, ScheduleRunRecord as RunRecord } from '@plusplusoneplusplus/coc-client';

/** What starts the schedule, for list rows and headers. */
export function describeScheduleTriggers(schedule: Pick<Schedule, 'cronDescription' | 'api'>): string {
    const parts = [schedule.cronDescription, schedule.api ? 'API' : null].filter(Boolean);
    return parts.length > 0 ? parts.join(' · ') : 'Run by hand';
}

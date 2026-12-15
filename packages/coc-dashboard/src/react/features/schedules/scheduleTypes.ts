export type PromptScheduleMode = 'ask' | 'autopilot';

export function normalizePromptScheduleMode(mode: unknown, fallback: PromptScheduleMode = 'ask'): PromptScheduleMode {
    if (mode === 'autopilot') return 'autopilot';
    if (mode === 'ask' || mode === 'plan') return 'ask';
    return fallback;
}

import { describeRepoEventTrigger, type Schedule } from '@plusplusoneplusplus/coc-shared/coc';

export type { Schedule, ScheduleRunRecord as RunRecord } from '@plusplusoneplusplus/coc-shared/coc';

/** What starts the schedule, for list rows and headers. */
export function describeScheduleTriggers(schedule: Pick<Schedule, 'cronDescription' | 'api' | 'events'>): string {
    const parts = [
        schedule.cronDescription,
        ...(schedule.events ?? []).map(describeRepoEventTrigger),
        schedule.api ? 'API' : null,
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(' · ') : 'Run by hand';
}

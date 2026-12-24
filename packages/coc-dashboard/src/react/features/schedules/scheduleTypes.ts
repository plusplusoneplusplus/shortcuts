export type PromptScheduleMode = 'ask' | 'autopilot';

export function normalizePromptScheduleMode(mode: unknown, fallback: PromptScheduleMode = 'ask'): PromptScheduleMode {
    if (mode === 'autopilot') return 'autopilot';
    if (mode === 'ask' || mode === 'plan') return 'ask';
    return fallback;
}

import { describeRepoEventTrigger, type RepoEventTrigger, type Schedule } from '@plusplusoneplusplus/coc-shared/coc';
import { describeNextRun, describeScheduleClock } from './scheduleClock';
import { tr } from '../../../i18n';

export type { Schedule, ScheduleRunRecord as RunRecord } from '@plusplusoneplusplus/coc-shared/coc';

type ScheduleClockFields = Pick<Schedule, 'cronDescription' | 'cronTimeZone' | 'nextRun' | 'cronError' | 'cronStillRuns'>;

/** The timer in words, on the server's clock with the viewer's time when the zones differ. */
export function describeScheduleTimer(schedule: Partial<ScheduleClockFields>): string | null {
    if (schedule.cronError) return tr(schedule.cronStillRuns ? 'schedules.runsAsSavedReason' : 'schedules.neverRunsReason', { reason: schedule.cronError });
    if (!schedule.cronDescription) return null;
    return describeScheduleClock(schedule.cronDescription, { serverZone: schedule.cronTimeZone, nextRun: schedule.nextRun });
}

/** Hover text with the exact next run; undefined when there is none. */
export function describeScheduleNextRun(schedule: Partial<Pick<Schedule, 'cronTimeZone' | 'nextRun' | 'status'>>): string | undefined {
    if (schedule.status && schedule.status !== 'active') return undefined;
    return describeNextRun(schedule.nextRun, { serverZone: schedule.cronTimeZone });
}

const TRIGGER_WORDS = {
    kinds: { pull_request: 'PR', issues: tr('schedules.issue'), release: tr('schedules.release'), workflow_run: tr('schedules.workflowRun') },
    anyChange: tr('schedules.anyChange'),
};

/** A short chip label, e.g. "PR opened, ready_for_review · base main". */
export const describeEventTrigger = (trigger: RepoEventTrigger): string => describeRepoEventTrigger(trigger, TRIGGER_WORDS);

/** What starts the schedule, for list rows and headers. */
export function describeScheduleTriggers(schedule: Pick<Schedule, 'cronDescription' | 'api' | 'events'> & Partial<ScheduleClockFields>): string {
    const parts = [
        describeScheduleTimer(schedule),
        ...(schedule.events ?? []).map(describeEventTrigger),
        schedule.api ? 'API' : null,
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(' · ') : tr('schedules.runByHand');
}

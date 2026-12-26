export type PromptScheduleMode = 'ask' | 'autopilot';

export function normalizePromptScheduleMode(mode: unknown, fallback: PromptScheduleMode = 'ask'): PromptScheduleMode {
    if (mode === 'autopilot') return 'autopilot';
    if (mode === 'ask' || mode === 'plan') return 'ask';
    return fallback;
}

import { describeRepoEventTrigger, type RepoEventTrigger, type Schedule, type ScheduleRunRecord } from '@plusplusoneplusplus/coc-shared/coc';
import { describeNextRun, describeScheduleClock } from './scheduleClock';
import { locale, serverText, tr } from '../../../i18n';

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

/** "1:00 AM", with the day when it isn't today. */
function runClockTime(iso: string, now: Date): string {
    const at = new Date(iso);
    if (!Number.isFinite(at.getTime())) return iso;
    const time = at.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });
    if (at.toDateString() === now.toDateString()) return time;
    return `${at.toLocaleDateString(locale, { month: 'short', day: 'numeric' })}, ${time}`;
}

/** How the server says a clock's run is late: `Late: due at <ISO time>. <why>`. */
const LATE_RUN = /^Late: due at (\S+)\. (.+)$/;

/**
 * A clock's time that passed without its run ("Missed at 1:00 AM: CoC was not running"), or a run that started late
 * ("Late: due at 9:00 AM. CoC was not running"); null for any other run.
 */
export function describeRunTiming(run: Pick<ScheduleRunRecord, 'status' | 'startedAt' | 'error' | 'summary'>, now = new Date()): string | null {
    if (run.status === 'missed') {
        return tr('schedules.missedAt', { time: runClockTime(run.startedAt, now), reason: serverText(run.error ?? '') });
    }
    const late = run.summary?.match(LATE_RUN);
    return late ? tr('schedules.lateDueAt', { time: runClockTime(late[1], now), reason: serverText(late[2]) }) : null;
}

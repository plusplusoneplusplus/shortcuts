/**
 * Which clock a schedule time uses. Cron schedules run on the server's clock, so "Every day at 09:00" means 09:00
 * where the server is.
 */

import { tr } from '../../../i18n';

export interface ScheduleClockOptions {
    /** IANA zone the server reads the cron expression in. Unknown: text is left alone. */
    serverZone?: string | null;
    /** The viewer's zone; defaults to the browser's. */
    viewerZone?: string;
    /** Exact next run (ISO). Fixes the day, so daylight saving is right. */
    nextRun?: string | null;
    locale?: string;
    now?: Date;
}

export function timeUntil(iso: string | null | undefined, now = Date.now()): string {
    const t = Date.parse(iso ?? '');
    if (!Number.isFinite(t)) return '';
    const diff = t - now;
    if (diff <= 30_000) return tr('schedules.dueNow');
    const minutes = Math.round(diff / 60_000);
    if (minutes < 60) return tr('ui.inMinutesShort', { count: minutes });
    const hours = Math.round(minutes / 60);
    return hours < 48 ? tr('ui.inHoursShort', { count: hours }) : tr('ui.inDaysShort', { count: Math.round(hours / 24) });
}

const CLOCK_TIME = /\b(\d{2}):(\d{2})\b/;

export function browserTimeZone(): string | undefined {
    try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
    } catch {
        return undefined;
    }
}

function offsetMs(zone: string, at: number): number {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
        hour: 'numeric', minute: 'numeric', second: 'numeric',
    }).formatToParts(new Date(at));
    const n = (t: string) => Number(parts.find(p => p.type === t)?.value);
    return Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'), n('second')) - Math.floor(at / 1000) * 1000;
}

function validZone(zone: string | null | undefined): zone is string {
    if (!zone) return false;
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: zone });
        return true;
    } catch {
        return false;
    }
}

/** The instant when `zone`'s wall clock reads hour:minute on the civil day of `dayOf`. */
function instantOnDay(zone: string, dayOf: number, hour: number, minute: number): number {
    const wall = new Date(dayOf + offsetMs(zone, dayOf));
    const naive = Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate(), hour, minute);
    let guess = naive - offsetMs(zone, naive);
    guess = naive - offsetMs(zone, guess);
    return guess;
}

function civilDay(zone: string, at: number): number {
    return Math.floor((at + offsetMs(zone, at)) / 86_400_000);
}

function zoneLabel(zone: string, at: number): string {
    const name = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'short' })
        .formatToParts(new Date(at)).find(p => p.type === 'timeZoneName')?.value;
    return name ?? zone;
}

interface Resolved {
    server: string;
    viewer: string;
    at: number;
}

function resolve(opts: ScheduleClockOptions, hour?: number, minute?: number): Resolved | null {
    const viewer = opts.viewerZone ?? browserTimeZone();
    if (!validZone(opts.serverZone) || !validZone(viewer)) return null;
    const now = (opts.now ?? new Date()).getTime();
    const next = Date.parse(opts.nextRun ?? '');
    const day = Number.isFinite(next) ? next : now;
    const at = hour === undefined || minute === undefined ? day : instantOnDay(opts.serverZone, day, hour, minute);
    if (opts.serverZone === viewer || offsetMs(opts.serverZone, at) === offsetMs(viewer, at)) return null;
    return { server: opts.serverZone, viewer, at };
}

/**
 * "Every day at 09:00" -> "Every day at 09:00 UTC (1:00 AM your time)" when the server's zone differs from the
 * viewer's.
 */
export function describeScheduleClock(text: string, opts: ScheduleClockOptions): string {
    const m = CLOCK_TIME.exec(text);
    if (!m) return text;
    const r = resolve(opts, Number(m[1]), Number(m[2]));
    if (!r) return text;
    const viewerTime = new Intl.DateTimeFormat(opts.locale, { timeZone: r.viewer, hour: 'numeric', minute: '2-digit' }).format(new Date(r.at));
    const shift = civilDay(r.viewer, r.at) - civilDay(r.server, r.at);
    const everyDay = /^every day\b/i.test(text) || text === tr('ui.everyDayAtTime', { time: m[0] });
    const dayNote = shift === 0 || everyDay ? '' : shift < 0 ? tr('schedules.theDayBefore') : tr('schedules.theNextDay');
    const label = zoneLabel(r.server, r.at);
    return tr('schedules.textLabelText2ViewerTimeYourTime', { text: text.slice(0, m.index + m[0].length), label, text2: text.slice(m.index + m[0].length), viewerTime, dayNote });
}

/** Hover text with the exact next run, in the viewer's zone and the server's. */
export function describeNextRun(nextRun: string | null | undefined, opts: Omit<ScheduleClockOptions, 'nextRun'>): string | undefined {
    const at = Date.parse(nextRun ?? '');
    if (!Number.isFinite(at)) return undefined;
    const viewer = opts.viewerZone ?? browserTimeZone();
    const fmt = (zone: string | undefined) => new Intl.DateTimeFormat(opts.locale, {
        ...(zone ? { timeZone: zone } : {}), weekday: 'short', year: 'numeric', month: 'short', day: 'numeric',
        hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
    }).format(new Date(at));
    const mine = fmt(validZone(viewer) ? viewer : undefined);
    const r = resolve({ ...opts, nextRun }, undefined, undefined);
    return r ? tr('schedules.nextRunMineServerOnThe', { mine, server: fmt(r.server) }) : tr('schedules.nextRunMine', { mine });
}

/** Note beside a time field: which clock the time uses. */
export function describeClockNote(opts: Pick<ScheduleClockOptions, 'serverZone' | 'viewerZone' | 'locale' | 'now'>): string {
    if (!validZone(opts.serverZone)) return tr('schedules.timesUseTheServersClock');
    const now = (opts.now ?? new Date()).getTime();
    const r = resolve(opts);
    const label = zoneLabel(opts.serverZone, now);
    if (!r) return tr('schedules.timesUseTheServersClockLabel', { label });
    const name = label === opts.serverZone ? label : `${label}, ${opts.serverZone}`;
    return tr('schedules.timesUseTheServersClockName', { name });
}

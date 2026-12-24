/**
 * Five-field cron expressions for CoC schedules: validation, the next firing
 * time, and the dashboard's one-line description.
 *
 * Synchronous, as the TypeScript it replaced (`coc-shared`'s `cron-utils.ts`,
 * which the browser still uses) was. Answers are pinned to that code by
 * `rust/core/tests/cron.rs` across time zones and DST transitions. There is no
 * JavaScript fallback.
 *
 * `nextCronTime` works in the process's local time zone, as `Date` does: the
 * zone is read from `Intl` on every call (so a changed `process.env.TZ` applies,
 * as it does for `Date`) and resolved in the tz database bundled into the
 * binary.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

/** The exact addon slice the cron capability requires. */
export interface NativeCronAddon {
    validateCronExpression: typeof Bindings.validateCronExpression;
    nextCronTimeMs: typeof Bindings.nextCronTimeMs;
    describeCronExpression: typeof Bindings.describeCronExpression;
    inspectCronExpression: typeof Bindings.inspectCronExpression;
}

const FUNCTIONS = ['validateCronExpression', 'nextCronTimeMs', 'describeCronExpression', 'inspectCronExpression'] as const;

function isCronAddon(addon: unknown): addon is NativeCronAddon {
    const candidate = addon as NativeCronAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

/**
 * Load the cron capability.
 *
 * Throws {@link NativeAddonLoadError} for a missing, unloadable, or
 * capability-stale binary.
 */
export function loadNativeCron(): NativeCronAddon {
    const addon = loadNativeAddon();
    if (isCronAddon(addon)) return addon;
    const { binaryPath } = nativeAddonStatus();
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${binaryPath} loaded but does not export the cron capability.\n` +
            'The binary predates it — rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Whether the capability is usable, and why not. Never throws. */
export function nativeCronStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded) return status;
    if (isCronAddon(loadNativeAddon())) return status;
    return {
        loaded: false,
        binaryPath: status.binaryPath,
        reason: `${status.binaryPath} does not export the cron capability`,
    };
}

/** The IANA name of the zone `Date` uses for local time in this process. */
export function localTimeZone(): string {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/**
 * Throw an `Error` giving the reason when `expr` would never run: a wrong
 * field count, a value out of range, an unknown word, a backwards range, a
 * zero step, or a day that does not exist (31 February). `MON`-`SUN` and
 * `JAN`-`DEC` are names. Every new or changed expression passes this.
 */
export function validateCronExpression(expr: string, timeZone: string = localTimeZone()): void {
    loadNativeCron().validateCronExpression(expr, timeZone);
}

/**
 * The first minute after `after` that `expr` matches in local time, or `null`
 * when nothing matches within 366 days. Throws as
 * {@link validateCronExpression} does.
 */
export function nextCronTime(expr: string, after: Date = new Date(), timeZone: string = localTimeZone()): Date | null {
    const next = loadNativeCron().nextCronTimeMs(expr, after.getTime(), timeZone);
    return next === null || next === undefined ? null : new Date(next);
}

/** A short English summary of `expr` ("Every day at 09:00"), or `expr` itself. */
export function describeCron(expr: string): string {
    return loadNativeCron().describeCronExpression(expr);
}

/** What to show about a cron expression; see {@link inspectCron}. */
export interface CronReport {
    /** Why a new or changed expression like this is refused, or null when accepted. */
    error: string | null;
    /** Refused, yet the saved expression still runs as the scheduler reads it (`0/15 * * * *`). */
    stillRuns: boolean;
    /** The expression in words (the expression itself when it is refused). */
    description: string;
    /**
     * The first run after `after` as the scheduler reads the expression, or
     * null when there is none within a year. A saved expression keeps its run
     * even when `error` is set; callers that check a new one treat `error` as
     * no run.
     */
    next: Date | null;
}

/**
 * Check `expr` for display: never throws, so a schedule saved before the check
 * existed still shows and can be corrected: its reason, and its next run when it still runs.
 */
export function inspectCron(expr: string, after: Date = new Date(), timeZone: string = localTimeZone()): CronReport {
    const report = loadNativeCron().inspectCronExpression(expr, after.getTime(), timeZone);
    return {
        error: report.error ?? null,
        stillRuns: report.stillRuns === true,
        description: report.description,
        next: report.nextMs === null || report.nextMs === undefined ? null : new Date(report.nextMs),
    };
}

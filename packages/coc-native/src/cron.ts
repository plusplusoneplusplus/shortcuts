/**
 * Five-field cron expressions for CoC schedules: validation, the next firing
 * time, and the dashboard's one-line description.
 *
 * Synchronous, as the TypeScript it replaced (`coc-client`'s `cron-utils.ts`,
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
}

const FUNCTIONS = ['validateCronExpression', 'nextCronTimeMs', 'describeCronExpression'] as const;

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
 * Throw an `Error` naming the problem when `expr` is not a five-field cron
 * expression. Like the parser it replaced, fields are read with `parseInt`
 * rules and only the field count (or a zero step) is an error.
 */
export function validateCronExpression(expr: string): void {
    loadNativeCron().validateCronExpression(expr);
}

/**
 * The first minute after `after` that `expr` matches in local time, or `null`
 * when nothing matches within 366 days. Throws as
 * {@link validateCronExpression} does.
 */
export function nextCronTime(expr: string, after: Date = new Date()): Date | null {
    const next = loadNativeCron().nextCronTimeMs(expr, after.getTime(), localTimeZone());
    return next === null || next === undefined ? null : new Date(next);
}

/** A short English summary of `expr` ("Every day at 09:00"), or `expr` itself. */
export function describeCron(expr: string): string {
    return loadNativeCron().describeCronExpression(expr);
}

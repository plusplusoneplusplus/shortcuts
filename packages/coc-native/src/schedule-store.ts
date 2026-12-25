/**
 * What coc still does with schedules, which coc-server owns: tell it where
 * they are, hand it those of old versions, and the storage snapshot's
 * schedule files (js-yaml's exact `dump` output) and `schedule_runs`.
 *
 * Values cross as JSON text so key order survives (`undefined` fields are
 * dropped, as js-yaml dropped them). File failures throw Node's `fs` error
 * text and set `code` (`EISDIR`, ...). `loadYaml` reads schedule YAML back.
 *
 * Pinned by `rust/core/tests/fixtures/schedule_store/golden.json`, recorded
 * from the pre-port TypeScript.
 */

import { internalChannel } from './internal-channel';
import { observed } from './observe';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { localTimeZone } from './cron';
import { storeOwner } from './store-owner';
import { type NativeDatabase, nativeDatabaseHandle, withSqliteError } from './sqlite';

/** The exact addon slice the schedule store capability requires. */
export interface NativeScheduleStoreAddon {
    writeSnapshotScheduleYamls: typeof Bindings.writeSnapshotScheduleYamls;
    snapshotScheduleRuns: typeof Bindings.snapshotScheduleRuns;
    importSnapshotScheduleRuns: typeof Bindings.importSnapshotScheduleRuns;
    countScheduleRuns: typeof Bindings.countScheduleRuns;
    deleteAllScheduleRuns: typeof Bindings.deleteAllScheduleRuns;
}

const FUNCTIONS = [
    'writeSnapshotScheduleYamls', 'snapshotScheduleRuns', 'importSnapshotScheduleRuns',
    'countScheduleRuns', 'deleteAllScheduleRuns',
] as const;

function isScheduleStoreAddon(addon: unknown): addon is NativeScheduleStoreAddon {
    const candidate = addon as Record<string, unknown> | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

let cached: NativeScheduleStoreAddon | undefined;

/** Throws {@link NativeAddonLoadError} for a missing, unloadable or capability-stale binary. */
export function loadNativeScheduleStore(): NativeScheduleStoreAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isScheduleStoreAddon(addon)) {
        cached = observed(addon, 'scheduleStore');
        return cached;
    }
    const { binaryPath } = nativeAddonStatus();
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${binaryPath} loaded but does not export the schedule store capability.\n` +
            'The binary predates it — rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Node-style `code` on an `fs` failure (`EISDIR: illegal operation ...`). */
function withFsCode(error: unknown): unknown {
    if (error instanceof Error) {
        const match = error.message.match(/^([A-Z][A-Z0-9_]+): /);
        if (match) Object.defineProperty(error, 'code', { value: match[1], enumerable: true });
    }
    return error;
}

// ============================================================================
// Schedule YAML files
// ============================================================================

/**
 * Restore a storage snapshot's schedule files into `dir` (created first):
 * each entry with a non-empty string `id` becomes `<id>.yaml`. With
 * `existingIds` (a merge import) those ids are skipped.
 */
export function writeSnapshotScheduleYamls(dir: string, schedules: readonly unknown[], existingIds?: Iterable<string>): void {
    try {
        loadNativeScheduleStore().writeSnapshotScheduleYamls(
            dir, JSON.stringify(schedules), existingIds ? [...existingIds] : undefined);
    } catch (error) {
        throw withFsCode(error);
    }
}

// ============================================================================
// Changing schedules
// ============================================================================

/** Tell coc-server where the schedules are; it alone changes them, and answers AutomationService calls from then on. */
export async function openSchedules(dataDir: string): Promise<void> {
    await internalChannel().call('schedules', 'open', { dataDir });
}

/** Write one user schedule as it is, in coc-server. */
export async function saveSchedule(dataDir: string, repoId: string, entry: object): Promise<void> {
    const args = JSON.stringify({ repoId, entry, nowMs: Date.now(), timeZone: localTimeZone() });
    const text = await internalChannel().call<string>('schedules', 'save', { dataDir, args });
    const { error } = JSON.parse(text) as { error?: string };
    if (error !== undefined) throw withFsCode(new Error(error));
}

// ============================================================================
// Storage snapshot schedule runs
// ============================================================================

/**
 * Every `schedule_runs` row as the storage snapshot exports it, by repo id
 * (repos in the order their newest run appears, runs newest first). Throws
 * when the table is missing.
 */
export function snapshotScheduleRuns(database: NativeDatabase): Map<string, Record<string, unknown>[]> {
    const text = withSqliteError(() => loadNativeScheduleStore().snapshotScheduleRuns(nativeDatabaseHandle(database)));
    return new Map(JSON.parse(text) as Array<[string, Record<string, unknown>[]]>);
}

/** Restore a snapshot's runs for `repoId` in one transaction, replacing rows with the same id. */
export function importSnapshotScheduleRuns(database: NativeDatabase, repoId: string, runs: readonly unknown[]): void {
    withSqliteError(() => loadNativeScheduleStore().importSnapshotScheduleRuns(nativeDatabaseHandle(database), repoId, JSON.stringify(runs)));
}

/** How many runs `schedule_runs` holds. Throws when the table is missing. */
export function countScheduleRuns(database: NativeDatabase): number {
    return withSqliteError(() => loadNativeScheduleStore().countScheduleRuns(nativeDatabaseHandle(database)));
}

/** Delete every `schedule_runs` row. Throws when the table is missing. */
export function deleteAllScheduleRuns(database: NativeDatabase): void {
    withSqliteError(() => loadNativeScheduleStore().deleteAllScheduleRuns(nativeDatabaseHandle(database)));
}

/**
 * The schedule YAML coc writes, in Rust: user schedules
 * (`<dataDir>/repos/<repoId>/schedules/<id>.yaml`), repo schedules
 * (`.github/schedules/<stem>.yaml`) and the schedule files a storage
 * snapshot import restores, all in js-yaml's exact `dump` output; the
 * snapshot's `schedule_runs` export and import; and the repo event diff that
 * turns two polls of a repo's PRs, issues, releases or workflow runs into
 * events.
 *
 * Values cross as JSON text so key order survives (`undefined` fields are
 * dropped, as js-yaml dropped them). File failures reject with Node's `fs`
 * error text and set `code` (`EISDIR`, ...). `loadYaml` reads schedule YAML
 * back. There is no JavaScript fallback.
 *
 * Pinned by `rust/core/tests/fixtures/schedule_store/golden.json` and
 * `rust/core/tests/fixtures/repo_event_diff/golden.json`, recorded from the
 * pre-port TypeScript.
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
    scheduleStoreCallJson: typeof Bindings.scheduleStoreCallJson;
    saveScheduleYaml: typeof Bindings.saveScheduleYaml;
    saveRepoScheduleYamls: typeof Bindings.saveRepoScheduleYamls;
    deleteScheduleYaml: typeof Bindings.deleteScheduleYaml;
    deleteRepoScheduleYamls: typeof Bindings.deleteRepoScheduleYamls;
    writeRepoScheduleYaml: typeof Bindings.writeRepoScheduleYaml;
    writeSnapshotScheduleYamls: typeof Bindings.writeSnapshotScheduleYamls;
    snapshotScheduleRuns: typeof Bindings.snapshotScheduleRuns;
    importSnapshotScheduleRuns: typeof Bindings.importSnapshotScheduleRuns;
    countScheduleRuns: typeof Bindings.countScheduleRuns;
    deleteAllScheduleRuns: typeof Bindings.deleteAllScheduleRuns;
    repoEventSnapshotLimits: typeof Bindings.repoEventSnapshotLimits;
    diffRepoEventItems: typeof Bindings.diffRepoEventItems;
}

const FUNCTIONS = [
    'scheduleStoreCallJson', 'saveScheduleYaml', 'saveRepoScheduleYamls', 'deleteScheduleYaml', 'deleteRepoScheduleYamls',
    'writeRepoScheduleYaml', 'writeSnapshotScheduleYamls', 'snapshotScheduleRuns', 'importSnapshotScheduleRuns',
    'countScheduleRuns', 'deleteAllScheduleRuns', 'repoEventSnapshotLimits', 'diffRepoEventItems',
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

async function fsCall(operation: () => Promise<void>): Promise<void> {
    try {
        await operation();
    } catch (error) {
        throw withFsCode(error);
    }
}

// ============================================================================
// Schedule YAML files
// ============================================================================

/** Write `<dir>/<entry.id>.yaml` atomically (temp file and rename). */
export function saveScheduleYaml(dir: string, entry: unknown): Promise<void> {
    return fsCall(() => loadNativeScheduleStore().saveScheduleYaml(dir, JSON.stringify(entry)));
}

/**
 * Write each entry to `<dir>/<id>.yaml` and delete the other `*.yaml` files;
 * an empty list deletes the YAML files and then the directory if it is empty.
 */
export function saveRepoScheduleYamls(dir: string, entries: readonly unknown[]): Promise<void> {
    return fsCall(() => loadNativeScheduleStore().saveRepoScheduleYamls(dir, JSON.stringify(entries)));
}

/** Delete `<dir>/<id>.yaml`; a missing file is fine. */
export function deleteScheduleYaml(dir: string, id: string): Promise<void> {
    return fsCall(() => loadNativeScheduleStore().deleteScheduleYaml(dir, id));
}

/** Delete every `*.yaml` in `dir`, then `dir` unless other files remain; a missing `dir` is fine. */
export function deleteRepoScheduleYamls(dir: string): Promise<void> {
    return fsCall(() => loadNativeScheduleStore().deleteRepoScheduleYamls(dir));
}

/**
 * Write a repo schedule as `<scheduleDir>/<stem>.yaml`: name, `on:` (bare),
 * target, params, onFailure, then the fields that differ from their
 * defaults (`outputFolder` against `~/.coc/repos/<repoId>/tasks`). Rejects
 * with the `on:` block error when the event triggers are invalid.
 */
export function writeRepoScheduleYaml(scheduleDir: string, stem: string, entry: unknown, repoId: string): Promise<void> {
    return fsCall(() => loadNativeScheduleStore().writeRepoScheduleYaml(scheduleDir, stem, JSON.stringify(entry), repoId));
}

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

/** The repo whose schedules change; `rootPath` is its folder, when known. */
export interface ScheduleScope {
    repoId: string;
    rootPath?: string;
}

/**
 * The changes to schedule files: a user schedule's YAML, a repo schedule's
 * `.github/schedules/` file and its machine-local status and API trigger.
 * `E` is coc's schedule entry.
 *
 * Every change runs in the process that owns the `schedules` store
 * (`COC_STORE_OWNER_SCHEDULES`): here through the addon, or in coc-server over
 * the internal channel, where it fails with `unavailable` when coc-server is
 * not there. Each reads the files, applies one change and writes them back in
 * one step, and answers the schedule as it is stored.
 */
export class NativeScheduleStore<E extends { id: string }> {
    public constructor(private readonly dataDir: string) {}

    /** Tell coc-server, when it owns the store, where it is; it answers AutomationService calls itself from then on. */
    public async open(): Promise<void> {
        if (storeOwner('schedules') === 'server') await internalChannel().call('schedules', 'open', { dataDir: this.dataDir });
    }

    /** Write one user schedule as it is. */
    public async save(repoId: string, entry: E): Promise<void> {
        await this.call('save', { repoId }, { entry });
    }

    /** Add a user schedule under a new id. */
    public create(repoId: string, entry: Omit<E, 'id' | 'createdAt'>): Promise<E> {
        return this.call('create', { repoId }, { entry });
    }

    /**
     * Change a schedule's fields; undefined when there is no such schedule.
     * `cron: null` and `events: null` remove those triggers; any other key set
     * to undefined is cleared.
     */
    public async update(scope: ScheduleScope, id: string, updates: object): Promise<E | undefined> {
        const entries = Object.entries(updates).map(([key, value]) => value === undefined ? [key] : [key, value]);
        return await this.call<E | null>('update', scope, { id, updates: entries }) ?? undefined;
    }

    /** Set (or, without `api`, clear) the API trigger; undefined when there is no such schedule. */
    public async setApi(scope: ScheduleScope, id: string, api: unknown): Promise<E | undefined> {
        return await this.call<E | null>('setApi', scope, { id, api }) ?? undefined;
    }

    /** Delete a schedule. False when the user has none with this id; rejects for a repo schedule that is not there. */
    public remove(scope: ScheduleScope, id: string): Promise<boolean> {
        return this.call('remove', scope, { id });
    }

    /** Move a schedule between the user's and the repo's; answers it under its new id. */
    public move(scope: ScheduleScope, id: string, destination: 'user' | 'repo'): Promise<E> {
        return this.call('move', scope, { id, destination });
    }

    private async call<T>(op: string, scope: ScheduleScope, input: object): Promise<T> {
        const args = JSON.stringify({ ...scope, ...input, nowMs: Date.now(), timeZone: localTimeZone() });
        const text = storeOwner('schedules') === 'server'
            ? await internalChannel().call<string>('schedules', op, { dataDir: this.dataDir, args })
            : await loadNativeScheduleStore().scheduleStoreCallJson(this.dataDir, op, args);
        const { answer, error } = JSON.parse(text) as { answer: T; error?: string };
        if (error !== undefined) throw withFsCode(new Error(error));
        return answer;
    }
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

// ============================================================================
// Repo event diff
// ============================================================================

/** One list item, normalized across kinds. Free text is untrusted. */
export interface RepoItem {
    /** PR or issue number; release or workflow run id. */
    id: number;
    url: string;
    createdAt: string;
    /**
     * When the item last changed. Absent when the provider does not say
     * (Azure DevOps PRs): the diff then uses when a poll first saw the change.
     */
    updatedAt?: string;
    /** PR/issue: open | closed. Release: draft | published. Workflow run: its status. */
    state: string;
    author?: string;
    title?: string;
    body?: string;
    labels?: string[];
    assignees?: string[];
    merged?: boolean;
    draft?: boolean;
    base?: string;
    head?: string;
    headSha?: string;
    tag?: string;
    workflow?: string;
    conclusion?: string;
    branch?: string;
}

/** What is kept of an item between polls: enough to diff, no free text. */
export interface RepoItemSnapshot {
    state: string;
    createdAt: string;
    updatedAt: string;
    contentHash: string;
    merged?: boolean;
    draft?: boolean;
    headSha?: string;
    labels?: string[];
    assignees?: string[];
}

export interface RepoItemDiffInput {
    kind: Bindings.RepoEvent['event'];
    /** `owner/repo`. */
    repo: string;
    previous: Record<string, RepoItemSnapshot>;
    page: RepoItem[];
    /** Items missing from `previous` count as new only if created at or after this time. */
    newSince: string;
    /** Now, for dating undated changes and pruning. */
    nowMs: number;
}

export interface RepoItemDiffResult {
    events: Bindings.RepoEvent[];
    snapshot: Record<string, RepoItemSnapshot>;
}

/** Snapshots older than this are dropped; items created before it never count as new. */
export const REPO_EVENT_SNAPSHOT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** Most items kept per snapshot; the least recently updated go first. */
export const MAX_REPO_EVENT_SNAPSHOT_ITEMS = 1000;

/**
 * Compare a poll's page with the previous snapshot: the events (named like
 * GitHub's webhook actions) and the snapshot to keep, pruned to
 * {@link REPO_EVENT_SNAPSHOT_RETENTION_MS} and {@link MAX_REPO_EVENT_SNAPSHOT_ITEMS}. Throws
 * `Invalid time value` when `nowMs` is not a valid date.
 */
export function diffRepoItems(input: RepoItemDiffInput): RepoItemDiffResult {
    const text = loadNativeScheduleStore().diffRepoEventItems(
        input.kind, input.repo, JSON.stringify(input.previous), JSON.stringify(input.page), input.newSince, input.nowMs);
    return JSON.parse(text) as RepoItemDiffResult;
}

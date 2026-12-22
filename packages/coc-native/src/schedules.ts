/**
 * coc's chat-loop crons, one-shot wakeups and repo schedules in Rust: the
 * cron, wakeup and schedule-run stores over a shared {@link NativeDatabase},
 * the rules a cron tick and the cron lifecycle follow, repo schedule files
 * (`.github/schedules/*.yaml`, parsed by the caller) and their machine-local
 * overrides file.
 *
 * Everything is synchronous, as the TypeScript it replaced was. Timers, the
 * queue enqueue, events and YAML text parsing stay with the caller. Dates
 * cross as epoch milliseconds parsed here with `Date` rules and come back as
 * `toISOString` text. There is no JavaScript fallback.
 *
 * Pinned by `rust/core/tests/fixtures/schedules/golden.json`, recorded from
 * the pre-port TypeScript.
 */

import * as path from 'path';
import { observed } from './observe';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { type NativeDatabase, nativeDatabaseHandle, withSqliteError } from './sqlite';

/** The exact addon slice the schedules capability requires. */
export interface NativeSchedulesAddon {
    NativeCronStoreHandle: typeof Bindings.NativeCronStoreHandle;
    NativeWakeupStoreHandle: typeof Bindings.NativeWakeupStoreHandle;
    NativeScheduleRunStoreHandle: typeof Bindings.NativeScheduleRunStoreHandle;
    cronTickAction: typeof Bindings.cronTickAction;
    completeCronTick: typeof Bindings.completeCronTick;
    pauseCronEntry: typeof Bindings.pauseCronEntry;
    expireCronEntry: typeof Bindings.expireCronEntry;
    cancelCronEntry: typeof Bindings.cancelCronEntry;
    resumeCronEntry: typeof Bindings.resumeCronEntry;
    wakeupDelayMs: typeof Bindings.wakeupDelayMs;
    wakeupTimes: typeof Bindings.wakeupTimes;
    parseRepoScheduleOnBlock: typeof Bindings.parseRepoScheduleOnBlock;
    repoScheduleOnBlockError: typeof Bindings.repoScheduleOnBlockError;
    toRepoScheduleOnBlock: typeof Bindings.toRepoScheduleOnBlock;
    repoScheduleId: typeof Bindings.repoScheduleId;
    repoScheduleFromFile: typeof Bindings.repoScheduleFromFile;
    loadRepoScheduleOverrides: typeof Bindings.loadRepoScheduleOverrides;
    saveRepoScheduleOverrides: typeof Bindings.saveRepoScheduleOverrides;
    setRepoScheduleOverride: typeof Bindings.setRepoScheduleOverride;
    removeRepoScheduleOverride: typeof Bindings.removeRepoScheduleOverride;
}

const CLASSES = ['NativeCronStoreHandle', 'NativeWakeupStoreHandle', 'NativeScheduleRunStoreHandle'] as const;
const FUNCTIONS = [
    'cronTickAction', 'completeCronTick', 'pauseCronEntry', 'expireCronEntry', 'cancelCronEntry', 'resumeCronEntry',
    'wakeupDelayMs', 'wakeupTimes', 'parseRepoScheduleOnBlock', 'repoScheduleOnBlockError', 'toRepoScheduleOnBlock',
    'repoScheduleId', 'repoScheduleFromFile', 'loadRepoScheduleOverrides', 'saveRepoScheduleOverrides',
    'setRepoScheduleOverride', 'removeRepoScheduleOverride',
] as const;

function isSchedulesAddon(addon: unknown): addon is NativeSchedulesAddon {
    const candidate = addon as Record<string, unknown> | null;
    return !!candidate && [...CLASSES, ...FUNCTIONS].every(name => typeof candidate[name] === 'function');
}

/** Throws {@link NativeAddonLoadError} for a missing, unloadable or capability-stale binary. */
export function loadNativeSchedules(): NativeSchedulesAddon {
    const addon = loadNativeAddon();
    if (isSchedulesAddon(addon)) return addon;
    const { binaryPath } = nativeAddonStatus();
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${binaryPath} loaded but does not export the schedules capability.\n` +
            'The binary predates it — rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** `Date.parse` semantics for a stored timestamp (`NaN` when invalid). */
function ms(iso: string): number {
    return new Date(iso).getTime();
}

// ============================================================================
// Crons
// ============================================================================

/** A cron as stored in `crons`. `status` is `active`, `paused`, `cancelled` or `expired`. */
export interface NativeCronRecord {
    id: string;
    processId: string;
    description: string;
    intervalMs: number;
    status: string;
    createdAt: string;
    lastTickAt: string | null;
    nextTickAt: string | null;
    tickCount: number;
    consecutiveFailures: number;
    expiresAt: string;
    pausedReason: string | null;
    prompt: string;
    model: string | null;
    workspaceId?: string;
}

function toCron<T extends NativeCronRecord>(entry: Bindings.NativeCronEntry): T {
    return {
        id: entry.id,
        processId: entry.processId,
        description: entry.description,
        intervalMs: entry.intervalMs,
        status: entry.status,
        createdAt: entry.createdAt,
        lastTickAt: entry.lastTickAt ?? null,
        nextTickAt: entry.nextTickAt ?? null,
        tickCount: entry.tickCount,
        consecutiveFailures: entry.consecutiveFailures,
        expiresAt: entry.expiresAt,
        pausedReason: entry.pausedReason ?? null,
        prompt: entry.prompt,
        model: entry.model ?? null,
        ...(entry.workspaceId != null ? { workspaceId: entry.workspaceId } : {}),
    } as T;
}

function fromCron(cron: NativeCronRecord): Bindings.NativeCronEntry {
    return {
        ...cron,
        lastTickAt: cron.lastTickAt ?? undefined,
        nextTickAt: cron.nextTickAt ?? undefined,
        pausedReason: cron.pausedReason ?? undefined,
        model: cron.model ?? undefined,
        workspaceId: cron.workspaceId ?? undefined,
    };
}

/** Copy the fields a cron rule may change back onto the caller's object. */
function applyCron(target: NativeCronRecord, next: Bindings.NativeCronEntry): void {
    target.status = next.status;
    target.pausedReason = next.pausedReason ?? null;
    target.nextTickAt = next.nextTickAt ?? null;
    target.lastTickAt = next.lastTickAt ?? null;
    target.tickCount = next.tickCount;
    target.consecutiveFailures = next.consecutiveFailures;
}

/**
 * Crons in a shared database. Opening it creates the `crons` table, its
 * indexes and (on older databases) the `workspace_id` column.
 */
export class NativeCronStore<T extends NativeCronRecord = NativeCronRecord> {
    private readonly handle: Bindings.NativeCronStoreHandle;

    public constructor(database: NativeDatabase) {
        const databaseHandle = nativeDatabaseHandle(database);
        this.handle = observed(withSqliteError(() => new (loadNativeSchedules().NativeCronStoreHandle)(databaseHandle)), 'cron');
    }

    /** Insert a cron; an active one past the server-wide limit of 50 throws. */
    public insert(cron: T): void {
        withSqliteError(() => this.handle.insert(fromCron(cron)));
    }

    /** Overwrite everything but the cron's process and creation time. */
    public update(cron: T): void {
        withSqliteError(() => this.handle.update(fromCron(cron)));
    }

    public getById(id: string): T | null {
        const found = withSqliteError(() => this.handle.getById(id));
        return found ? toCron<T>(found) : null;
    }

    /** A process's crons, newest first. */
    public getByProcess(processId: string): T[] {
        return withSqliteError(() => this.handle.getByProcess(processId)).map(entry => toCron<T>(entry));
    }

    /** A workspace's crons, newest first. */
    public getByWorkspace(workspaceId: string): T[] {
        return withSqliteError(() => this.handle.getByWorkspace(workspaceId)).map(entry => toCron<T>(entry));
    }

    /** Active crons, oldest first. */
    public getActive(): T[] {
        return withSqliteError(() => this.handle.getActive()).map(entry => toCron<T>(entry));
    }

    /** Every cron, newest first. */
    public getAll(): T[] {
        return withSqliteError(() => this.handle.getAll()).map(entry => toCron<T>(entry));
    }
}

/** What a cron tick does; `pause` carries the reason. */
export type NativeCronTickAction =
    | { action: 'skip-inactive' | 'expire' | 'skip-inflight' | 'skip-running' | 'enqueue' }
    | { action: 'pause'; reason: string };

export interface NativeCronTickState {
    /** Ticks the cron's process took in a row. */
    wakeupCount: number;
    /** Whether the process already has a cron tick queued or running. */
    inflight: boolean;
    /** The process's status; undefined when the process is unknown. */
    processStatus?: string;
}

/**
 * What a tick of `cron` does now, guards in order: not active, expired, too
 * many ticks in a row (pause), a tick already in flight (skip), process
 * cancelled or failed (pause), process running (skip), else enqueue.
 */
export function cronTickAction(cron: NativeCronRecord, state: NativeCronTickState, nowMs = Date.now()): NativeCronTickAction {
    const result = loadNativeSchedules().cronTickAction({
        status: cron.status,
        expiresAtMs: ms(cron.expiresAt),
        nowMs,
        wakeupCount: state.wakeupCount,
        inflight: state.inflight,
        processStatus: state.processStatus,
    });
    return (result.action === 'pause' ? { action: 'pause', reason: result.reason ?? '' } : { action: result.action }) as NativeCronTickAction;
}

/**
 * Count a finished tick on `cron` (in place): a success resets the failure
 * streak and records the tick; the third failure in a row pauses the cron.
 * `reschedule` means arm the next tick.
 */
export function completeCronTick(cron: NativeCronRecord, success: boolean, nowMs = Date.now()): 'ignored' | 'paused' | 'reschedule' {
    const change = loadNativeSchedules().completeCronTick(fromCron(cron), success, nowMs);
    applyCron(cron, change.cron);
    return change.outcome as 'ignored' | 'paused' | 'reschedule';
}

/**
 * Pause `cron` in place with `reason`. With `requireActive`, a cron that is
 * not active is left as is and the error is returned.
 */
export function pauseCron(cron: NativeCronRecord, reason: string, requireActive = false): string | undefined {
    const change = loadNativeSchedules().pauseCronEntry(fromCron(cron), reason, requireActive);
    if (change.error != null) return change.error;
    applyCron(cron, change.cron);
    return undefined;
}

/** Mark `cron` expired in place. */
export function expireCron(cron: NativeCronRecord): void {
    applyCron(cron, loadNativeSchedules().expireCronEntry(fromCron(cron)).cron);
}

/** Mark `cron` cancelled in place. */
export function cancelCron(cron: NativeCronRecord): void {
    applyCron(cron, loadNativeSchedules().cancelCronEntry(fromCron(cron)).cron);
}

/**
 * Resume a paused `cron` in place: `resumed` (next tick one interval from
 * now), `expired` (past its expiry; now expired) or `refused` (not paused;
 * unchanged). The last two carry the error to report.
 */
export function resumeCron(
    cron: NativeCronRecord,
    nowMs = Date.now(),
): { outcome: 'resumed' } | { outcome: 'expired' | 'refused'; error: string } {
    const change = loadNativeSchedules().resumeCronEntry(fromCron(cron), nowMs, ms(cron.expiresAt));
    applyCron(cron, change.cron);
    return change.error != null
        ? { outcome: change.outcome as 'expired' | 'refused', error: change.error }
        : { outcome: 'resumed' };
}

// ============================================================================
// Wakeups
// ============================================================================

/** A wakeup as stored in `wakeups`. `status` is `pending`, `fired`, `failed` or `cancelled`. */
export interface NativeWakeupRecord {
    id: string;
    processId: string;
    prompt: string;
    model: string | null;
    status: string;
    createdAt: string;
    firesAt: string;
    firedAt: string | null;
    failureReason: string | null;
    workspaceId?: string;
}

function toWakeup<T extends NativeWakeupRecord>(entry: Bindings.NativeWakeupEntry): T {
    return {
        id: entry.id,
        processId: entry.processId,
        prompt: entry.prompt,
        model: entry.model ?? null,
        status: entry.status,
        createdAt: entry.createdAt,
        firesAt: entry.firesAt,
        firedAt: entry.firedAt ?? null,
        failureReason: entry.failureReason ?? null,
        ...(entry.workspaceId != null ? { workspaceId: entry.workspaceId } : {}),
    } as T;
}

/** Wakeups in a shared database. Opening it creates the `wakeups` table and its indexes. */
export class NativeWakeupStore<T extends NativeWakeupRecord = NativeWakeupRecord> {
    private readonly handle: Bindings.NativeWakeupStoreHandle;

    public constructor(database: NativeDatabase) {
        const databaseHandle = nativeDatabaseHandle(database);
        this.handle = observed(withSqliteError(() => new (loadNativeSchedules().NativeWakeupStoreHandle)(databaseHandle)), 'wakeup');
    }

    public insert(wakeup: T): void {
        withSqliteError(() => this.handle.insert({
            ...wakeup,
            model: wakeup.model ?? undefined,
            firedAt: wakeup.firedAt ?? undefined,
            failureReason: wakeup.failureReason ?? undefined,
            workspaceId: wakeup.workspaceId ?? undefined,
        }));
    }

    public getById(id: string): T | null {
        const found = withSqliteError(() => this.handle.getById(id));
        return found ? toWakeup<T>(found) : null;
    }

    /** A process's wakeups, newest first. */
    public getByProcess(processId: string): T[] {
        return withSqliteError(() => this.handle.getByProcess(processId)).map(entry => toWakeup<T>(entry));
    }

    /** A workspace's wakeups, newest first. */
    public getByWorkspace(workspaceId: string): T[] {
        return withSqliteError(() => this.handle.getByWorkspace(workspaceId)).map(entry => toWakeup<T>(entry));
    }

    /** Pending wakeups, soonest first. */
    public getPending(): T[] {
        return withSqliteError(() => this.handle.getPending()).map(entry => toWakeup<T>(entry));
    }

    /** Every wakeup, newest first. */
    public getAll(): T[] {
        return withSqliteError(() => this.handle.getAll()).map(entry => toWakeup<T>(entry));
    }

    /** Mark a pending wakeup fired; false when it is missing or already terminal. */
    public markFired(id: string, firedAt: string): boolean {
        return withSqliteError(() => this.handle.markFired(id, firedAt));
    }

    /** Mark a pending wakeup failed; false when it is missing or already terminal. */
    public markFailed(id: string, failureReason: string, firedAt: string): boolean {
        return withSqliteError(() => this.handle.markFailed(id, failureReason, firedAt));
    }

    /** Cancel a pending wakeup; false when it is missing or already terminal. */
    public cancel(id: string): boolean {
        return withSqliteError(() => this.handle.cancel(id));
    }

    /** Delete terminal wakeups created before the ISO cutoff; returns how many. */
    public pruneTerminalBefore(cutoffIso: string): number {
        return withSqliteError(() => this.handle.pruneTerminalBefore(cutoffIso));
    }
}

/** Milliseconds until a wakeup firing at `firesAt` is due: 0 when overdue or invalid. */
export function wakeupDelayMs(firesAt: string, nowMs = Date.now()): number {
    return loadNativeSchedules().wakeupDelayMs(ms(firesAt), nowMs);
}

/** A new wakeup's `createdAt` (now) and `firesAt` (now plus the delay). */
export function wakeupTimes(nowMs: number, delayMs: number): { createdAt: string; firesAt: string } {
    return loadNativeSchedules().wakeupTimes(nowMs, delayMs);
}

// ============================================================================
// Schedule runs
// ============================================================================

export interface NativeScheduleRunRecord {
    id: string;
    scheduleId: string;
    repoId: string;
    startedAt: string;
    completedAt?: string;
    status: string;
    trigger: string;
    summary?: string;
    error?: string;
    durationMs?: number;
    processId?: string;
    taskId?: string;
}

/** One schedule's runs, newest first. */
export interface NativeScheduleRunGroup<T extends NativeScheduleRunRecord = NativeScheduleRunRecord> {
    repoId: string;
    scheduleId: string;
    runs: T[];
}

function toRun<T extends NativeScheduleRunRecord>(run: Bindings.NativeScheduleRun): T {
    const record: NativeScheduleRunRecord = {
        id: run.id,
        scheduleId: run.scheduleId,
        repoId: run.repoId,
        startedAt: run.startedAt,
        status: run.status,
        trigger: run.trigger,
    };
    if (run.summary != null) record.summary = run.summary;
    if (run.completedAt != null) record.completedAt = run.completedAt;
    if (run.error != null) record.error = run.error;
    if (run.durationMs != null) record.durationMs = run.durationMs;
    if (run.processId != null) record.processId = run.processId;
    if (run.taskId != null) record.taskId = run.taskId;
    return record as T;
}

/**
 * Schedule run history in a shared database's `schedule_runs` table, trimmed
 * to `maxRuns` (default 100) per repository; running and missed runs are
 * never trimmed.
 */
export class NativeScheduleRunStore<T extends NativeScheduleRunRecord = NativeScheduleRunRecord> {
    private readonly handle: Bindings.NativeScheduleRunStoreHandle;

    public constructor(database: NativeDatabase, maxRuns?: number) {
        const databaseHandle = nativeDatabaseHandle(database);
        this.handle = observed(new (loadNativeSchedules().NativeScheduleRunStoreHandle)(databaseHandle, maxRuns), 'scheduleRun');
    }

    /** Insert a run or overwrite the run with its id. */
    public upsert(run: T): void {
        withSqliteError(() => this.handle.upsert(run));
    }

    /** Every run, grouped by repository and schedule (groups by newest run), newest first. */
    public loadAll(): NativeScheduleRunGroup<T>[] {
        return withSqliteError(() => this.handle.loadAll()).map(group => ({
            repoId: group.repoId,
            scheduleId: group.scheduleId,
            runs: group.runs.map(run => toRun<T>(run)),
        }));
    }

    /** Drop a repository's oldest completed and failed runs past the limit. */
    public trim(repoId: string): void {
        withSqliteError(() => this.handle.trim(repoId));
    }
}

// ============================================================================
// Repo schedule files
// ============================================================================

/** An event trigger as `parseRepoEventTriggers` returns it. */
export type NativeRepoEventTrigger = Record<string, unknown> & { event: string };

/**
 * Parse an untrusted `on:` value from a repo schedule file: its timer
 * (`schedule:`) and repo-event triggers. A missing block has neither.
 */
export function parseRepoScheduleOnBlock<E = NativeRepoEventTrigger>(
    raw: unknown,
): { ok: true; value: { cron?: string; events: E[] } } | { ok: false; error: string } {
    return JSON.parse(loadNativeSchedules().parseRepoScheduleOnBlock(JSON.stringify(raw ?? null)));
}

/** Why a repo schedule file can't hold these event triggers, or null when it can. */
export function repoScheduleOnBlockError(events: readonly unknown[] | undefined): string | null {
    return loadNativeSchedules().repoScheduleOnBlockError(events ? JSON.stringify(events) : undefined) ?? null;
}

/** The `on:` block for a schedule's timer and events, or undefined when it has neither. */
export function toRepoScheduleOnBlock(entry: { cron?: string; events?: readonly unknown[] }): Record<string, unknown> | undefined {
    const block = loadNativeSchedules().toRepoScheduleOnBlock(
        entry.cron || undefined,
        entry.events ? JSON.stringify(entry.events) : undefined,
    );
    return block == null ? undefined : JSON.parse(block);
}

/** The id (`repo:<stem>`) of the schedule a `.github/schedules/` file defines. */
export function repoScheduleId(file: string): string {
    return loadNativeSchedules().repoScheduleId(file);
}

/** The schedule entry fields a repo schedule file sets; the API trigger comes from the overrides. */
export interface NativeRepoScheduleEntry {
    id: string;
    name: string;
    target: string;
    cron?: string;
    events?: NativeRepoEventTrigger[];
    params: Record<string, unknown>;
    onFailure: unknown;
    status: unknown;
    createdAt: string;
    targetType: unknown;
    outputFolder?: string;
    model?: string;
    mode: string;
    provider?: string;
    chatPolicy?: 'one-per-item';
    source: 'repo';
}

/**
 * What a parsed schedule file yields: an `entry`, `ignored` (not a map or no
 * name), `top-level-triggers` (`cron:`/`events:` outside `on:`) or
 * `invalid-on` (with the error). `status` is the file's override status.
 */
export type NativeRepoScheduleFile =
    | { kind: 'entry'; entry: NativeRepoScheduleEntry }
    | { kind: 'ignored' | 'top-level-triggers' }
    | { kind: 'invalid-on'; error: string };

export function repoScheduleFromFile(file: string, parsed: unknown, status: unknown, nowMs = Date.now()): NativeRepoScheduleFile {
    const result = loadNativeSchedules().repoScheduleFromFile(
        file,
        JSON.stringify(parsed ?? null),
        JSON.stringify(status ?? null),
        nowMs,
    );
    if (result.kind === 'entry') return { kind: 'entry', entry: JSON.parse(result.entryJson ?? '{}') };
    if (result.kind === 'invalid-on') return { kind: 'invalid-on', error: result.error ?? '' };
    return { kind: result.kind as 'ignored' | 'top-level-triggers' };
}

// ============================================================================
// Repo schedule overrides
// ============================================================================

export interface NativeRepoScheduleOverride<S extends string = string, A = { tokenHash: string; createdAt: string }> {
    status?: S;
    api?: A;
}

export type NativeRepoScheduleOverrides<S extends string = string, A = { tokenHash: string; createdAt: string }> = Record<
    string,
    NativeRepoScheduleOverride<S, A>
>;

/**
 * Machine-local state of repo schedules (status and API trigger), kept in
 * `<dataDir>/repos/<repoId>/repo-schedule-overrides.json` because the
 * schedule files are checked in. Writes are atomic.
 */
export class NativeRepoScheduleOverrideStore<S extends string = string, A = { tokenHash: string; createdAt: string }> {
    public constructor(private readonly dataDir: string) {}

    private file(repoId: string): string {
        return path.join(this.dataDir, 'repos', repoId, 'repo-schedule-overrides.json');
    }

    /** The repo's overrides; `{}` when the file is missing or unreadable. */
    public load(repoId: string): NativeRepoScheduleOverrides<S, A> {
        return JSON.parse(loadNativeSchedules().loadRepoScheduleOverrides(this.file(repoId)));
    }

    public save(repoId: string, overrides: NativeRepoScheduleOverrides<S, A>): void {
        loadNativeSchedules().saveRepoScheduleOverrides(this.file(repoId), JSON.stringify(overrides));
    }

    public setStatus(repoId: string, scheduleId: string, status: S | undefined): void {
        this.set(repoId, scheduleId, 'status', status);
    }

    /** Store or clear (`undefined`) the API trigger for a repo schedule. */
    public setApi(repoId: string, scheduleId: string, api: A | undefined): void {
        this.set(repoId, scheduleId, 'api', api);
    }

    public remove(repoId: string, scheduleId: string): void {
        loadNativeSchedules().removeRepoScheduleOverride(this.file(repoId), scheduleId);
    }

    private set(repoId: string, scheduleId: string, field: 'status' | 'api', value: unknown): void {
        loadNativeSchedules().setRepoScheduleOverride(
            this.file(repoId),
            scheduleId,
            field,
            value === undefined ? undefined : JSON.stringify(value),
        );
    }
}

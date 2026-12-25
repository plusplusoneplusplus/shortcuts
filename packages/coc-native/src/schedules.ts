/**
 * coc's chat-loop crons and one-shot wakeups in Rust: their stores over a
 * shared {@link NativeDatabase}, and the rules a cron tick and the cron
 * lifecycle follow.
 *
 * Everything is synchronous, as the TypeScript it replaced was. Timers, the
 * queue enqueue and events stay with the caller. Dates cross as epoch milliseconds parsed here with `Date` rules and come back as
 * `toISOString` text. There is no JavaScript fallback.
 *
 * Pinned by `rust/core/tests/fixtures/schedules/golden.json`, recorded from
 * the pre-port TypeScript.
 */

import { observed } from './observe';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { type NativeDatabase, nativeDatabaseHandle, withSqliteError } from './sqlite';

/** The exact addon slice the schedules capability requires. */
export interface NativeSchedulesAddon {
    NativeCronStoreHandle: typeof Bindings.NativeCronStoreHandle;
    NativeWakeupStoreHandle: typeof Bindings.NativeWakeupStoreHandle;
    cronTickAction: typeof Bindings.cronTickAction;
    completeCronTick: typeof Bindings.completeCronTick;
    pauseCronEntry: typeof Bindings.pauseCronEntry;
    expireCronEntry: typeof Bindings.expireCronEntry;
    wakeupDelayMs: typeof Bindings.wakeupDelayMs;
    wakeupTimes: typeof Bindings.wakeupTimes;
}

const CLASSES = ['NativeCronStoreHandle', 'NativeWakeupStoreHandle'] as const;
const FUNCTIONS = [
    'cronTickAction', 'completeCronTick', 'pauseCronEntry', 'expireCronEntry',
    'wakeupDelayMs', 'wakeupTimes',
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

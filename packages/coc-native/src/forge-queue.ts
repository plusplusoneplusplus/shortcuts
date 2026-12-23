import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

/**
 * forge's queue rules: follow-prompt text, pause and delay limits (with the
 * `RangeError`s a value outside them gets, and a timed freeze's deadline),
 * queue process ids; the `QueueExecutor`'s concurrency slots, cancel marks and
 * failure rules ({@link NativeQueueExecutorState}); and the
 * `RepoQueueRegistry`'s repository keys ({@link NativeRepoQueueKeys}). The
 * executor and registry are pinned to the TypeScript they replaced by
 * `rust/core/tests/fixtures/forge_queue_runtime/golden.json`, the limits'
 * errors and the freeze deadline by `queue_edits/golden.json`.
 */
const FUNCTIONS = [
    'forgeQueueIsValidPauseHours', 'forgeQueueIsValidTaskDelay', 'forgeQueueFreezeUntil', 'forgeQueueTaskDelayError',
    'forgeQueueToProcessId', 'forgeQueueToTaskId', 'forgeQueueIsProcessId', 'forgeQueueEnsureProcessId',
    'forgeQueueFailurePlan', 'forgeQueueTaskTimeout', 'forgeQueueMarkerPauseUntil', 'forgeQueueRegistryTotals',
    'NativeQueueExecutorStateHandle', 'NativeRepoQueueKeysHandle',
] as const;

export type NativeForgeQueueAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;
export type NativeQueueExecutorSlotCounts = Bindings.QueueExecutorSlotCounts;
export type NativeQueueExecutorFailurePlan = Bindings.QueueExecutorFailurePlan;
export type NativeQueueRegistryKey = Bindings.QueueRegistryKey;
export type NativeQueueRegistryAdmission = Bindings.QueueRegistryAdmission;
export type NativeQueueRegistryRelocation = Bindings.QueueRegistryRelocation;
export type NativeQueueRegistryTotals = Bindings.QueueRegistryTotals;

function isForgeQueueAddon(addon: unknown): addon is NativeForgeQueueAddon {
    const candidate = addon as NativeForgeQueueAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

export function loadNativeForgeQueue(): NativeForgeQueueAddon {
    const addon = loadNativeAddon();
    if (isForgeQueueAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the forge queue capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export function nativeForgeQueueStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded || isForgeQueueAddon(loadNativeAddon())) return status;
    return { loaded: false, binaryPath: status.binaryPath, reason: 'Missing forge queue capability' };
}

export function forgeQueueIsValidPauseHours(value: unknown): boolean {
    return typeof value === 'number' && loadNativeForgeQueue().forgeQueueIsValidPauseHours(value);
}

export function forgeQueueIsValidTaskDelay(value: unknown): boolean {
    return typeof value === 'number' && loadNativeForgeQueue().forgeQueueIsValidTaskDelay(value);
}

/**
 * When a task frozen at `now` for `durationHours` thaws; `undefined` for an
 * indefinite freeze (no hours). Throws a `RangeError` for anything but a
 * number in (0, 24].
 */
export function forgeQueueFreezeUntil(durationHours: unknown, now: number): number | undefined {
    const hours = durationHours === undefined ? undefined : typeof durationHours === 'number' ? durationHours : NaN;
    const { until, error } = loadNativeForgeQueue().forgeQueueFreezeUntil(hours, now);
    if (typeof error === 'string') throw new RangeError(error);
    return until ?? undefined;
}

/** Throws a `RangeError` for a cooldown that is neither `null` (off) nor whole minutes in [1, 1440]. */
export function forgeQueueCheckTaskDelay(minutes: unknown): void {
    const value = minutes === null ? null : typeof minutes === 'number' ? minutes : NaN;
    const error = loadNativeForgeQueue().forgeQueueTaskDelayError(value);
    if (typeof error === 'string') throw new RangeError(error);
}

export function forgeQueueToProcessId(taskId: string): string {
    return loadNativeForgeQueue().forgeQueueToProcessId(taskId);
}

/** Throws when the `queue_` prefix is missing. */
export function forgeQueueToTaskId(processId: string): string {
    const id = loadNativeForgeQueue().forgeQueueToTaskId(processId);
    if (id === null || id === undefined) {
        throw new Error(`Expected process ID to start with "queue_", got "${processId}"`);
    }
    return id;
}

export function forgeQueueIsProcessId(id: string): boolean {
    return loadNativeForgeQueue().forgeQueueIsProcessId(id);
}

export function forgeQueueEnsureProcessId(id: string): string {
    return loadNativeForgeQueue().forgeQueueEnsureProcessId(id);
}

/** The concurrency options an executor was given, as its options object held them. */
export interface NativeQueueExecutorOptions {
    maxConcurrency?: number;
    sharedConcurrency?: number;
    exclusiveConcurrency?: number;
}

function concurrencyOption(options: object, key: keyof NativeQueueExecutorOptions): Bindings.QueueExecutorConcurrencyOption {
    const present = Object.prototype.hasOwnProperty.call(options, key);
    const value = (options as NativeQueueExecutorOptions)[key];
    return { present, value: value ?? undefined };
}

/**
 * One `QueueExecutor`'s two concurrency slots (shared and exclusive work),
 * the options that size them and the cancel marks cancelled tasks leave.
 * Setting a concurrency replaces that slot, so a slot taken before is
 * released into nothing.
 */
export class NativeQueueExecutorState {
    private readonly handle: Bindings.NativeQueueExecutorStateHandle;

    /** Throws `maxConcurrency must be at least 1` for a limit below 1. */
    public constructor(options: NativeQueueExecutorOptions = {}) {
        this.handle = new (loadNativeForgeQueue().NativeQueueExecutorStateHandle)({
            max: concurrencyOption(options, 'maxConcurrency'),
            shared: concurrencyOption(options, 'sharedConcurrency'),
            exclusive: concurrencyOption(options, 'exclusiveConcurrency'),
        });
    }

    public maxConcurrency(): number | undefined {
        return this.handle.maxConcurrency() ?? undefined;
    }

    public sharedConcurrency(): number | undefined {
        return this.handle.sharedConcurrency() ?? undefined;
    }

    public exclusiveConcurrency(): number | undefined {
        return this.handle.exclusiveConcurrency() ?? undefined;
    }

    public setMaxConcurrency(n: number): void {
        this.handle.setMaxConcurrency(n);
    }

    public setSharedConcurrency(n: number): void {
        this.handle.setSharedConcurrency(n);
    }

    public setExclusiveConcurrency(n: number): void {
        this.handle.setExclusiveConcurrency(n);
    }

    /** A token for the slot taken, or `undefined` when none is free. */
    public tryAcquire(exclusive: boolean): number | undefined {
        return this.handle.tryAcquire(exclusive) ?? undefined;
    }

    public release(token: number): void {
        this.handle.release(token);
    }

    public counts(): NativeQueueExecutorSlotCounts {
        return this.handle.counts();
    }

    /**
     * Marks a queued task, or a running one unless `keepRunning`
     * (`config.cancelRunning === false`). Whether it was marked.
     */
    public requestCancel(taskId: string, status: unknown, keepRunning: boolean): boolean {
        return this.handle.requestCancel(taskId, typeof status === 'string' ? status : undefined, keepRunning);
    }

    public isCancelled(taskId: string): boolean {
        return this.handle.isCancelled(taskId);
    }

    /** Whether the task had a mark. */
    public forgetCancelled(taskId: string): boolean {
        return this.handle.forgetCancelled(taskId);
    }

    public clearCancelled(): void {
        this.handle.clearCancelled();
    }
}

const num = (value: unknown): number | undefined => (typeof value === 'number' ? value : undefined);

/**
 * A failed task's fate: `retryOnFailure && (retryCount || 0) < (retryAttempts ?? 3)`
 * retries after `retryDelayMs ?? 1000`, reporting attempt `retryCount + 1`.
 */
export function forgeQueueFailurePlan(payload: {
    retryOnFailure: unknown; retryCount: unknown; retryAttempts: unknown; retryDelayMs: unknown;
}): NativeQueueExecutorFailurePlan {
    return loadNativeForgeQueue().forgeQueueFailurePlan(
        !!payload.retryOnFailure, num(payload.retryCount), num(payload.retryAttempts), num(payload.retryDelayMs),
    );
}

/** `timeoutMs ?? 8 hours`, or `undefined` for `0` (no limit). */
export function forgeQueueTaskTimeout(timeoutMs: unknown): number | undefined {
    return loadNativeForgeQueue().forgeQueueTaskTimeout(num(timeoutMs)) ?? undefined;
}

/**
 * When a pause marker's pause ends (`now + durationHours` hours), or
 * `undefined` (until resumed) when `durationHours` is `undefined`.
 */
export function forgeQueueMarkerPauseUntil(durationHours: unknown, now: number): number | undefined {
    if (durationHours === undefined) return undefined;
    return loadNativeForgeQueue().forgeQueueMarkerPauseUntil(Number(durationHours), now) ?? undefined;
}

/** Per-repository queue counts summed in order. */
export function forgeQueueRegistryTotals(stats: NativeQueueRegistryTotals[]): NativeQueueRegistryTotals {
    return loadNativeForgeQueue().forgeQueueRegistryTotals(stats);
}

/**
 * The `RepoQueueRegistry`'s keys: which resolved repository path names which
 * queue slot, in insertion order (a relocated queue goes last). Paths
 * resolve as Node's `path.resolve` against `process.cwd()`.
 */
export class NativeRepoQueueKeys {
    private readonly handle: Bindings.NativeRepoQueueKeysHandle;

    public constructor() {
        this.handle = new (loadNativeForgeQueue().NativeRepoQueueKeysHandle)();
    }

    public getOrInsert(repoPath: string): NativeQueueRegistryAdmission {
        return this.handle.getOrInsert(process.cwd(), repoPath);
    }

    public find(repoPath: string): NativeQueueRegistryKey | undefined {
        return this.handle.find(process.cwd(), repoPath) ?? undefined;
    }

    /** `undefined` when nothing moved; throws when the new path has a queue. */
    public relocate(previousPath: string, nextPath: string): NativeQueueRegistryRelocation | undefined {
        return this.handle.relocate(process.cwd(), previousPath, nextPath) ?? undefined;
    }

    public remove(repoPath: string): NativeQueueRegistryKey | undefined {
        return this.handle.remove(process.cwd(), repoPath) ?? undefined;
    }

    public entries(): NativeQueueRegistryKey[] {
        return this.handle.entries();
    }

    public clear(): NativeQueueRegistryKey[] {
        return this.handle.clear();
    }
}

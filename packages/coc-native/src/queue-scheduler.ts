/**
 * Task queue scheduling decisions: where a task is inserted, which queued
 * item runs next, which same-conversation task a new one waits for, when a
 * cooldown between tasks elapses, which chain takes a released repository
 * gate, and which timed pauses and freezes expired.
 *
 * Pure functions over a projection of the queue that forge's
 * `TaskQueueManager` builds on each call; the manager keeps the task
 * objects, the running set, history, events and rollback, and applies the
 * answers. Pinned to the TypeScript they replaced by
 * `rust/core/tests/fixtures/queue_scheduler/golden.json`. There is no
 * JavaScript fallback.
 *
 * These shapes alias `native-bindings.ts`, generated from the `#[napi]` items
 * in `rust/napi/src/queue_scheduler.rs`.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

export type NativeQueueSchedulerEntry = Bindings.QueueSchedulerEntry;
export type NativeQueueSchedulerDelay = Bindings.QueueSchedulerDelay;
export type NativeQueueSchedulerPickContext = Bindings.QueueSchedulerPickContext;
export type NativeQueueSchedulerAdmission = Bindings.QueueSchedulerAdmission;
export type NativeQueueSchedulerPauses = Bindings.QueueSchedulerPauses;
export type NativeQueueSchedulerSweep = Bindings.QueueSchedulerSweep;
export type NativeQueueDelayScope = 'all' | 'autopilot';

/** The exact addon slice the queue scheduler capability requires. */
export interface NativeQueueSchedulerAddon {
    queueInsertIndex: typeof Bindings.queueInsertIndex;
    queuePickNext: typeof Bindings.queuePickNext;
    queuePlanProcessAdmission: typeof Bindings.queuePlanProcessAdmission;
    queueTaskDelayUntil: typeof Bindings.queueTaskDelayUntil;
    queueGateSuccessor: typeof Bindings.queueGateSuccessor;
    queueSweepExpiries: typeof Bindings.queueSweepExpiries;
}

const FUNCTIONS = [
    'queueInsertIndex',
    'queuePickNext',
    'queuePlanProcessAdmission',
    'queueTaskDelayUntil',
    'queueGateSuccessor',
    'queueSweepExpiries',
] as const;

function isQueueSchedulerAddon(addon: unknown): addon is NativeQueueSchedulerAddon {
    const candidate = addon as NativeQueueSchedulerAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

/**
 * Load the queue scheduler capability.
 *
 * Throws {@link NativeAddonLoadError} for a missing, unloadable, or
 * capability-stale binary.
 */
export function loadNativeQueueScheduler(): NativeQueueSchedulerAddon {
    const addon = loadNativeAddon();
    if (isQueueSchedulerAddon(addon)) return addon;
    const { binaryPath } = nativeAddonStatus();
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${binaryPath} loaded but does not export the queue scheduler capability.\n` +
            'The binary predates it — rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Whether the capability is usable, and why not. Never throws. */
export function nativeQueueSchedulerStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded) return status;
    if (isQueueSchedulerAddon(loadNativeAddon())) return status;
    return {
        loaded: false,
        binaryPath: status.binaryPath,
        reason: `${status.binaryPath} does not export the queue scheduler capability`,
    };
}

/**
 * Where `task` goes in `queue`. `admission` routes a newly admitted task
 * (queue barriers, session continuations, the non-exclusive fast path);
 * otherwise priority order alone.
 */
export function queueInsertIndex(
    queue: NativeQueueSchedulerEntry[],
    task: NativeQueueSchedulerEntry,
    admission: boolean,
): number {
    return loadNativeQueueScheduler().queueInsertIndex(queue, task, admission);
}

/** The index of the item that runs next, or `undefined`. */
export function queuePickNext(
    queue: NativeQueueSchedulerEntry[],
    ctx: NativeQueueSchedulerPickContext,
    mode: 'peek' | 'dequeue',
): number | undefined {
    return loadNativeQueueScheduler().queuePickNext(queue, ctx, mode) ?? undefined;
}

/** Dependency links for a task joining conversation `processId`. */
export function queuePlanProcessAdmission(
    queue: NativeQueueSchedulerEntry[],
    running: NativeQueueSchedulerEntry[],
    processId: string,
    hasPredecessorKey: boolean,
    beforeQueued: boolean,
): NativeQueueSchedulerAdmission {
    return loadNativeQueueScheduler().queuePlanProcessAdmission(
        queue, running, processId, hasPredecessorKey, beforeQueued,
    );
}

/** When the scope's cooldown elapses, or `undefined` when nothing is held. */
export function queueTaskDelayUntil(
    queue: NativeQueueSchedulerEntry[],
    scope: NativeQueueDelayScope,
    delay: NativeQueueSchedulerDelay,
    now: number,
): number | undefined {
    return loadNativeQueueScheduler().queueTaskDelayUntil(queue, scope, delay, now) ?? undefined;
}

/** The queue index of the task whose chain takes a released gate, or `undefined`. */
export function queueGateSuccessor(
    queue: NativeQueueSchedulerEntry[],
    repoId: string,
    releasedChain: string,
): number | undefined {
    return loadNativeQueueScheduler().queueGateSuccessor(queue, repoId, releasedChain) ?? undefined;
}

/** Timed pauses and freezes that expired by `now`. */
export function queueSweepExpiries(
    queue: NativeQueueSchedulerEntry[],
    pauses: NativeQueueSchedulerPauses,
    now: number,
): NativeQueueSchedulerSweep {
    return loadNativeQueueScheduler().queueSweepExpiries(queue, pauses, now);
}

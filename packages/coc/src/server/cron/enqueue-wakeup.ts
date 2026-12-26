/**
 * A `scheduleWakeup` tool call creates a **durable** wakeup: the command
 * persists a `WakeupEntry` (status `pending`, absolute `firesAt`) and names it
 * to coc-server, which keeps its one-shot timer. Persisting first is what makes
 * wakeups recoverable: a restart arms every pending wakeup from the store
 * (overdue ones fire immediately). The end of a turn does not touch them.
 */

import { wakeupTimes } from '@plusplusoneplusplus/coc-native';
import type { WakeupEntry, WakeupStore, WakeupTimers } from './wakeup-types';

/** Options passed when scheduling a durable wakeup. */
export interface WakeupEnqueueOptions {
    processId: string;
    prompt: string;
    delayMs: number;
    wakeupId: string;
    model?: string;
    workspaceId?: string;
}

export interface EnqueueWakeupDeps {
    store: WakeupStore;
    executor: Pick<WakeupTimers, 'arm'>;
    /** Clock injection for deterministic tests. Defaults to `Date.now`. */
    now?: () => number;
}

/**
 * Build the `enqueueWakeup` callback handed to the scheduleWakeup tool. The
 * returned function persists a pending wakeup record and arms its one-shot
 * timer. If the timer fires, the executor runs the follow-up and marks the
 * wakeup terminally fired/failed.
 */
export function createEnqueueWakeup(deps: EnqueueWakeupDeps): (opts: WakeupEnqueueOptions) => void {
    const now = deps.now ?? Date.now;
    return (opts: WakeupEnqueueOptions) => {
        const { createdAt, firesAt } = wakeupTimes(now(), opts.delayMs);
        const wakeup: WakeupEntry = {
            id: opts.wakeupId,
            processId: opts.processId,
            prompt: opts.prompt,
            model: opts.model ?? null,
            status: 'pending',
            createdAt,
            firesAt,
            firedAt: null,
            failureReason: null,
            ...(opts.workspaceId != null ? { workspaceId: opts.workspaceId } : {}),
        };
        deps.store.insert(wakeup);
        deps.executor.arm(wakeup);
    };
}

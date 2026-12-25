/**
 * Wake a PR's owner thread as soon as its PR merges or closes.
 *
 * A project thread that waits on its PR usually schedules a wake-up (the
 * agent's `scheduleWakeup` tool) to check again later. When the PR's monitor
 * sees it merged or closed, that wait is over: the thread's earliest pending
 * wake-up runs now, with a note saying why, instead of at its scheduled time.
 * A thread with no pending wake-up is left alone (it is either still working
 * in a turn or not waiting on the PR). The pick and the note are decided by
 * coc-native (`pickPrSettledWake`).
 */

import { pickPrSettledWake } from '@plusplusoneplusplus/coc-native';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import type { WakeupExecutor } from '../cron/wakeup-executor';
import type { WakeupEntry, WakeupStore } from '../cron/wakeup-types';

export interface PrSettledWakeDeps {
    store: Pick<WakeupStore, 'getByProcess'>;
    executor: Pick<WakeupExecutor, 'fireNow'>;
}

/** The wake-ups CoC schedules for itself: usage-limit retries, and resuming after a restart. */
const OWN_WAKEUPS = ['usage-retry_', 'restart-resume_'];

const isAgentWakeup = ({ id }: WakeupEntry) => !OWN_WAKEUPS.some(prefix => id.startsWith(prefix));

/**
 * Fire `processId`'s earliest pending agent wake-up now. Returns the id of the
 * wake-up that ran, or undefined when there was none.
 */
export function wakeOwnerOnPrSettled(
    deps: PrSettledWakeDeps,
    processId: string,
    settled: { status: 'merged' | 'closed'; prNumber: string },
): string | undefined {
    const next = pickPrSettledWake(deps.store.getByProcess(processId).filter(isAgentWakeup), settled);
    if (!next) return undefined;
    if (!deps.executor.fireNow(next.id, next.note)) return undefined;
    getLogger().info(LogCategory.AI, `[PrSettledWake] PR #${settled.prNumber} ${settled.status}: ran wake-up ${next.id} of ${processId} early`);
    return next.id;
}

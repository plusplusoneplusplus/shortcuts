/**
 * Wake a PR's owner thread as soon as its PR merges or closes.
 *
 * A project thread that waits on its PR usually schedules a wake-up (the
 * agent's `scheduleWakeup` tool) to check again later. When the PR's monitor
 * sees it merged or closed, that wait is over: the thread's earliest pending
 * wake-up runs now, with a note saying why, instead of at its scheduled time.
 * A thread with no pending wake-up is left alone (it is either still working
 * in a turn or not waiting on the PR).
 */

import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import type { WakeupStore } from '../cron/wakeup-types';
import type { WakeupExecutor } from '../cron/wakeup-executor';
import { isAgentWakeup } from '../rpc/chat-automations';

export interface PrSettledWakeDeps {
    store: Pick<WakeupStore, 'getByProcess'>;
    executor: Pick<WakeupExecutor, 'fireNow'>;
}

/**
 * Fire `processId`'s earliest pending agent wake-up now. Returns the id of the
 * wake-up that ran, or undefined when there was none.
 */
export function wakeOwnerOnPrSettled(
    deps: PrSettledWakeDeps,
    processId: string,
    settled: { status: 'merged' | 'closed'; prNumber: string },
): string | undefined {
    const next = deps.store.getByProcess(processId)
        .filter(wakeup => wakeup.status === 'pending' && isAgentWakeup(wakeup))
        .sort((a, b) => Date.parse(a.firesAt) - Date.parse(b.firesAt))[0];
    if (!next) return undefined;
    const note = `PR #${settled.prNumber} was ${settled.status}, so this wake-up (set for ${formatUtc(next.firesAt)}) runs now.`;
    if (!deps.executor.fireNow(next.id, note)) return undefined;
    getLogger().info(LogCategory.AI, `[PrSettledWake] PR #${settled.prNumber} ${settled.status}: ran wake-up ${next.id} of ${processId} early`);
    return next.id;
}

function formatUtc(iso: string): string {
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? iso : `${date.toISOString().slice(11, 16)} UTC`;
}

/**
 * Drop CI auto-fix requests that went out of date while they waited.
 *
 * A fix request for a chat that is mid-turn is buffered as a pending message
 * and only runs when that turn ends. By then the chat may already have pushed
 * the fix (the PR head moved on) or the PR may be merged. Running the request
 * anyway makes the chat answer a stale message ("this was already fixed"),
 * and that answer can become the thread's result. So right before a buffered
 * request would run, the PR is checked again and an outdated request is
 * removed without creating any turn. The monitor then judges the current head
 * on its next tick.
 */

import type { PendingMessage, ProcessStore } from '@plusplusoneplusplus/forge';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import { processOperationAdmission } from './process-operation-admission';

/** The trigger manager's view used here (see `TriggerManager`). */
export interface StaleRepairJudge {
    findStaleRepairReason(triggerId: string, deliveryId: string): Promise<string | undefined>;
    releaseStaleRepair(triggerId: string, deliveryId: string, reason: string): void;
}

/** The trigger delivery a buffered message carries, if it is a trigger wake. */
export function triggerWakeOf(message: Pick<PendingMessage, 'context'>): { triggerId: string; deliveryId: string } | undefined {
    const context = message.context;
    if (context?.source !== 'trigger') return undefined;
    const { triggerId, deliveryId } = context as { triggerId?: unknown; deliveryId?: unknown };
    return typeof triggerId === 'string' && typeof deliveryId === 'string' ? { triggerId, deliveryId } : undefined;
}

/** Whether `message` is an outdated fix request; never throws. */
export async function staleRepairReason(judge: StaleRepairJudge, message: Pick<PendingMessage, 'context'>): Promise<string | undefined> {
    const wake = triggerWakeOf(message);
    if (!wake) return undefined;
    try {
        return await judge.findStaleRepairReason(wake.triggerId, wake.deliveryId);
    } catch (err) {
        getLogger().debug(LogCategory.AI, `[StalePrRepair] Could not check ${wake.triggerId}: ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
    }
}

/**
 * Remove the process's outdated buffered fix requests. The PR is read outside
 * the process lock; removal happens under it. `onlyIds` limits the check to
 * those messages. Returns how many were dropped.
 * Never throws.
 */
export async function dropStalePrRepairs(
    store: ProcessStore, processId: string, judge: StaleRepairJudge, onlyIds?: readonly string[],
): Promise<number> {
    try {
        const proc = await store.getProcess(processId);
        const stale: Array<{ id: string; triggerId: string; deliveryId: string; reason: string }> = [];
        for (const message of proc?.pendingMessages ?? []) {
            if (onlyIds && !onlyIds.includes(message.id)) continue;
            const wake = triggerWakeOf(message);
            if (!wake) continue;
            const reason = await staleRepairReason(judge, message);
            if (reason) stale.push({ id: message.id, ...wake, reason });
        }
        if (stale.length === 0) return 0;
        let dropped = 0;
        await processOperationAdmission.runExclusive(processId, async () => {
            const current = await store.getProcess(processId);
            for (const entry of stale) {
                if (!current?.pendingMessages?.some(message => message.id === entry.id)) continue;
                await store.removePendingMessage(processId, entry.id);
                judge.releaseStaleRepair(entry.triggerId, entry.deliveryId, entry.reason);
                dropped += 1;
            }
        });
        return dropped;
    } catch (err) {
        getLogger().warn(LogCategory.AI, `[StalePrRepair] Could not drop outdated fix requests for ${processId}: ${err instanceof Error ? err.message : String(err)}`);
        return 0;
    }
}

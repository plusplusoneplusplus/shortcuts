import type { ProcessStore, QueuedTask } from '@plusplusoneplusplus/forge';
import { processOperationAdmission } from './process-operation-admission';

/** Sentinel PR outcome reviews were removed; old queued ones are dropped. */
export function isLegacyPrOutcomeReview(context: unknown): boolean {
    return typeof context === 'object' && context !== null
        && (context as { sentinelPrOutcomeReview?: unknown }).sentinelPrOutcomeReview === true;
}

/**
 * Drop a queued Sentinel PR outcome review left by an older server, with its
 * buffered message. Returns true when the task was one and must not run.
 */
export async function dropLegacyPrOutcomeReview(store: ProcessStore, task: QueuedTask): Promise<boolean> {
    const context = task.payload.context as Record<string, unknown> | undefined;
    if (!isLegacyPrOutcomeReview(context)) return false;
    const processId = typeof task.payload.processId === 'string' ? task.payload.processId : task.processId;
    const deliveryId = context?.deliveryId;
    if (!processId) return true;
    await processOperationAdmission.runExclusive(processId, async () => {
        const process = await store.getProcess(processId);
        if (!process) return;
        await store.updateProcess(processId, {
            pendingMessages: process.pendingMessages?.filter(message => message.context?.deliveryId !== deliveryId),
            ...(process.status === 'queued' || process.status === 'running' ? { status: 'completed' as const } : {}),
        });
    });
    return true;
}

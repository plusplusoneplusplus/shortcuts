/**
 * The status line of a chat whose turn ended with a command still running.
 *
 * The chat executor writes "Reply finished · still running: <command>" as the
 * chat's live status when its turn ends with background commands, and
 * coc-server keeps that line in step (`rust/server/src/running_work.rs`). A
 * restart ends these commands, so the lines left over are removed at startup.
 *
 * A running chat's live status belongs to its turn, so a running chat is never
 * touched here; nor is a line that is not a residual-tasks line.
 */

import { getProcessInfo, type AIProcessStatus, type GenericProcessMetadata, type ProcessStore } from '@plusplusoneplusplus/forge';
import { isResidualTasksStatus } from '@plusplusoneplusplus/coc-native';
import { ACTIVE_PROCESS_STATUSES } from './running-work';

type StatusStore = Pick<ProcessStore, 'getProcess' | 'getProcessInfo' | 'updateProcess'>;

async function clearResidualStatus(store: StatusStore, processId: string): Promise<void> {
    const proc = await getProcessInfo(store, processId).catch(() => undefined);
    if (!proc || ACTIVE_PROCESS_STATUSES.includes(proc.status)) return;
    const { liveStatus, ...rest } = (proc.metadata ?? {}) as GenericProcessMetadata & { liveStatus?: { text?: string } };
    if (!isResidualTasksStatus(liveStatus?.text)) return;
    await store.updateProcess(processId, { metadata: { ...rest, type: proc.metadata?.type ?? 'chat' } }, proc.metadata);
}

/**
 * Startup: nothing is tracked yet, so every idle chat's residual line is left
 * over from before the restart. Returns how many were removed.
 */
export async function clearStaleBackgroundCommandStatus(store: StatusStore & Pick<ProcessStore, 'getProcessSummaries'>): Promise<number> {
    if (!store.getProcessSummaries) return 0;
    const { entries } = await store.getProcessSummaries();
    let cleared = 0;
    for (const entry of entries) {
        if (!isResidualTasksStatus(entry.liveStatus) || ACTIVE_PROCESS_STATUSES.includes(entry.status as AIProcessStatus)) continue;
        await clearResidualStatus(store, entry.id);
        cleared++;
    }
    return cleared;
}

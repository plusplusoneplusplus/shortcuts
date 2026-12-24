/**
 * The status line of a chat whose turn ended with a command still running.
 *
 * The chat executor writes "Reply finished · still running: <command>" as the
 * chat's live status when its turn ends with tracked background commands
 * ({@link BackgroundCommandsTracker}). This keeps that line in step once the
 * turn is over: rewritten when some commands exit, removed when the last one
 * does, and removed at startup, when nothing is tracked any more.
 *
 * A running chat's live status belongs to its turn, so a running chat is never
 * touched here; nor is a line that is not a residual-tasks line.
 */

import { getProcessInfo, type AIProcessStatus, type GenericProcessMetadata, type ProcessStore } from '@plusplusoneplusplus/forge';
import { formatResidualTasksStatus, isResidualTasksStatus } from '@plusplusoneplusplus/coc-native';
import { backgroundCommandsTracker, type BackgroundCommand, type BackgroundCommandsTracker } from '../streaming/background-tasks-registry';
import { ACTIVE_PROCESS_STATUSES } from './running-work';

type StatusStore = Pick<ProcessStore, 'getProcess' | 'getProcessInfo' | 'updateProcess'>;

/** Rewrite (or, with no commands, remove) an idle chat's residual status line. */
export async function syncBackgroundCommandStatus(store: StatusStore, processId: string, commands: readonly BackgroundCommand[]): Promise<void> {
    const proc = await getProcessInfo(store, processId).catch(() => undefined);
    if (!proc || ACTIVE_PROCESS_STATUSES.includes(proc.status)) return;
    const { liveStatus, ...rest } = (proc.metadata ?? {}) as GenericProcessMetadata & { liveStatus?: { text?: string } };
    if (!isResidualTasksStatus(liveStatus?.text)) return;
    const text = commands.length > 0 ? formatResidualTasksStatus(commands) : undefined;
    if (text === liveStatus?.text) return;
    const metadata: GenericProcessMetadata = {
        ...rest,
        type: proc.metadata?.type ?? 'chat',
        ...(text ? { liveStatus: { text, at: new Date().toISOString() } } : {}),
    };
    await store.updateProcess(processId, { metadata }, proc.metadata);
}

/** Keep idle chats' status lines in step with the tracker. Returns the unsubscribe. */
export function watchBackgroundCommandStatus(store: StatusStore, tracker: BackgroundCommandsTracker = backgroundCommandsTracker): () => void {
    return tracker.onChange((processId, commands) => {
        void syncBackgroundCommandStatus(store, processId, commands).catch(() => { /* non-fatal */ });
    });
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
        await syncBackgroundCommandStatus(store, entry.id, []);
        cleared++;
    }
    return cleared;
}

/**
 * What follows once a running task is marked failed from outside: its work is
 * stopped and its chat shows the failure. The task's queue slot stays held
 * until the work has really ended, so the repo's next task never runs beside
 * it; while work that does not stop holds it, the chat's error says so.
 *
 * With COC_STORE_OWNER_RUNNING_WORK=server, coc-server does this
 * (`rust/server/src/running_work.rs`) and only asks to have the work stopped.
 */
import { internalChannel, isTerminalProcessStatus, storeOwner } from '@plusplusoneplusplus/coc-native';
import { getProcessInfo, type ProcessStore, type QueuedTask } from '@plusplusoneplusplus/forge';
import type { MultiRepoQueueRouter } from '../queue/multi-repo-queue-router';
import { backgroundCommandsTracker } from '../streaming/background-tasks-registry';
import { finalizeOrphanedProcess } from './finalize-orphaned-turn';

export type TaskWork = Pick<MultiRepoQueueRouter, 'stopTaskWork'>;

/** How long to wait for stopped work before its chat says it still runs. */
const STOP_WAIT_MS = 10_000;
/** The same for coc-server's answer, which comes once it has waited itself. */
const FRONT_TIMEOUT_MS = 60_000;

export const STILL_RUNNING = 'Its work could not be stopped and may still be changing files. The next task in this repository starts when it ends.';

/** `task` is already marked failed with `reason`. Resolves once its work has ended, or its chat says that it goes on. */
export async function endForceFailed(
    work: TaskWork | undefined, store: ProcessStore | undefined, task: QueuedTask, reason: string, waitMs = STOP_WAIT_MS,
): Promise<void> {
    if (storeOwner('running_work') === 'server') {
        await internalChannel().call('running_work', 'failed', { task: task.id, reason }, FRONT_TIMEOUT_MS);
        return;
    }
    const { processId } = task;
    // Before the stop, which would otherwise settle the chat as cancelled.
    if (store && processId) {
        await store.updateProcess(processId, { status: 'failed', endTime: new Date(), error: reason }).catch(() => undefined);
    }
    const running = work?.stopTaskWork(task);
    if (!running) {
        if (store && processId) {await finalizeOrphanedProcess(store, processId, reason);}
        return;
    }
    const show = async (error: string) => {
        if (!store || !processId) {return;}
        // Work that was given a new message meanwhile has moved on.
        const status = (await getProcessInfo(store, processId))?.status;
        if (status === 'cancelling' || isTerminalProcessStatus(status)) {await finalizeOrphanedProcess(store, processId, error);}
    };
    const commands = processId && running.stopping
        ? backgroundCommandsTracker.stop(processId).then(() => undefined, (error: Error) => error.message) : undefined;
    const over = running.ended.then(async () => {
        const left = await commands;
        await show(left ? `${reason} ${left}` : reason);
        return true;
    });
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), running.stopping ? waitMs : 0); });
    const ended = await Promise.race([over, late]).finally(() => clearTimeout(timer));
    if (ended) {return;}
    process.stderr.write(`[Queue] the work of force-failed task=${task.id} still runs\n`);
    await show(`${reason.replace(/[.\s]*$/, '')}. ${STILL_RUNNING}`);
    // The server may close while the work goes on.
    void over.catch(() => undefined);
}

/**
 * What follows once a running task is marked failed from outside. coc-server
 * stops its work and shows the failure in its chat
 * (`rust/server/src/running_work.rs`), and asks to have work stopped that runs
 * here.
 */
import { internalChannel } from '@plusplusoneplusplus/coc-native';
import type { QueuedTask } from '@plusplusoneplusplus/forge';

/** coc-server answers once it has waited for the work to end. */
const TIMEOUT_MS = 60_000;

/** `task` is already marked failed with `reason`. Resolves once its work has ended, or its chat says that it goes on. */
export async function endForceFailed(task: Pick<QueuedTask, 'id'>, reason: string): Promise<void> {
    await internalChannel().call('running_work', 'failed', { task: task.id, reason }, TIMEOUT_MS);
}

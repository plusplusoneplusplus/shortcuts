import { getProcessInfo, type ProcessStore, type QueuedTask } from '@plusplusoneplusplus/forge';
import { processOperationAdmission } from '../processes/process-operation-admission';
import { getServerLogger } from '../logging/server-logger';

/**
 * A message sent after a turn took up those that waited, but before its task
 * was over, only waits in the chat: nobody drains again. Once the task is over
 * (completed or failed, no longer running), give such a message its turn.
 * One behind a chat's failed first turn stays, as the turn left it; a
 * cancelled task is not given here.
 */
export function takeUpMessages(
    task: QueuedTask | undefined,
    store: ProcessStore | undefined,
    recover: (workspaceId: string, chat: string) => Promise<void>,
): void {
    const chat = task?.processId;
    if (!store || !chat || (task.status === 'failed' && !task.payload.processId)) {return;}
    // A delivery that saw the task running may still be about to store its
    // message: read only once the chat's lock is free, so that message is seen.
    void processOperationAdmission.runExclusive(chat, () => getProcessInfo(store, chat)).then(async process => {
        const workspaceId = process?.metadata?.workspaceId;
        if (workspaceId && process.pendingMessages?.length) {await recover(workspaceId, chat);}
    }).catch(error => getServerLogger().warn({ err: error, chat }, 'messages that wait in the chat were not taken up'));
}

import { getProcessInfo, isQueueProcessId, toQueueProcessId, toTaskId, type AIProcessStatus, type PendingMessage, type ProcessStore } from '@plusplusoneplusplus/forge';
import type { QueueExecutorBridge } from '../core/api-handler';
import { APIError, badRequest, notFound } from '../errors';
import { serverTurns } from '../executors/server-turns';
import { stoppedReplies } from '../executors/stopped-replies';
import { backgroundCommandsTracker, isAgentIdleOnBackgroundTasks } from '../streaming/background-tasks-registry';
import { processOperationAdmission } from './process-operation-admission';

/**
 * True for a queued message the user typed into this chat. Anything CoC
 * queued itself carries a source: a server receipt (`relayRequestId`: thread
 * results, reviews, remote relays), another chat (`relayFrom`), or an
 * automation (`context.source`: cron, wakeup, trigger such as PR auto-fix).
 */
export function isUserTypedPendingMessage(message: PendingMessage): boolean {
    return message.relayRequestId === undefined && !message.relayFrom
        && (message.context as { source?: unknown } | undefined)?.source === undefined;
}

const TERMINAL_STATUSES = new Set<AIProcessStatus>(['completed', 'failed', 'cancelled']);
const CANCEL_TIMEOUT_MS = 30_000;
/** How long Stop waits for the stopped reply to be stored. */
const STOP_WAIT_MS = 5_000;

const after = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms).unref?.(); });

export interface ConversationCancellationResult {
    processId: string;
    workspaceId?: string;
    cancelled: boolean;
    status: AIProcessStatus;
    /** Text of queued messages Stop removed, oldest first, for the composer. */
    restoredMessages?: string[];
    /**
     * The reply was already finished and only background tasks ran: Stop
     * ended the tasks and the turn completes normally (it is not stopped).
     */
    backgroundTasksStopped?: boolean;
}

/** Shared stop lifecycle for REST and tools; never removes history or appends a turn. */
export async function cancelConversation(
    store: ProcessStore,
    bridge: QueueExecutorBridge | undefined,
    processId: string,
    workspaceId?: string,
): Promise<ConversationCancellationResult> {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(processId) || processId === 'queue_') {
        throw badRequest('Invalid local conversation processId.');
    }
    if (workspaceId !== undefined && (!workspaceId.trim() || workspaceId.startsWith('remote:') || workspaceId.includes('@'))) {
        throw badRequest('Cancel requires an exact local workspace ID, not a remote route.');
    }
    let existing = await getProcessInfo(store, processId);
    if (!existing && isQueueProcessId(processId)) existing = await getProcessInfo(store, toTaskId(processId));
    const taskId = isQueueProcessId(processId) ? toTaskId(processId) : processId;
    const queueTaskId = existing && !isQueueProcessId(existing.id) ? undefined : taskId;
    const task = queueTaskId === undefined ? undefined : bridge?.getTask?.(queueTaskId);
    // A follow-up task's identity must not alias the conversation it targets.
    const taskProcessId = task?.processId ?? task?.payload.processId;
    if (!existing && taskProcessId && taskProcessId !== toQueueProcessId(taskId)) {
        throw badRequest('Use the conversation processId, not a follow-up task ID.');
    }
    const canonicalId = existing?.id ?? toQueueProcessId(taskId);
    let stored: Promise<void> | undefined;
    let storeFailure: string | undefined;
    const stop = async (): Promise<ConversationCancellationResult> => {
        const current = await getProcessInfo(store, canonicalId);
        const queuedTask = queueTaskId === undefined ? undefined : bridge?.getTask?.(queueTaskId);
        if (!current && !queuedTask) throw notFound('Conversation');
        const owner = current?.metadata?.workspaceId ?? queuedTask?.repoId;
        if (workspaceId !== undefined && owner !== workspaceId) throw notFound('Conversation');
        const status = current?.status ?? queuedTask!.status;
        const result = { processId: canonicalId, ...(owner ? { workspaceId: owner } : {}) };
        // A terminal process can still have an admitted follow-up waiting in its queue.
        const activeTask = bridge?.findTaskByProcessId?.(canonicalId);
        // Only messages the user typed are Stop's to take back; CoC's own
        // queued messages stay for the chat's next turn.
        const hasPendingWork = queuedTask?.status === 'queued' || queuedTask?.status === 'running'
            || activeTask?.status === 'queued' || activeTask?.status === 'running'
            || !!current?.pendingMessages?.some(isUserTypedPendingMessage);
        const terminalWithoutPending = TERMINAL_STATUSES.has(status) && !hasPendingWork;
        const compaction = bridge?.findCompactionTask?.(canonicalId);
        const runningTask = activeTask?.status === 'running' ? bridge?.getTask?.(activeTask.id) : undefined;
        if (!terminalWithoutPending && (compaction?.status === 'running'
            || (queuedTask?.status === 'running' && queuedTask.config.cancelRunning === false)
            || runningTask?.config.cancelRunning === false)) {
            throw new APIError(409, 'This running operation cannot be cancelled.', 'CONFLICT');
        }
        let backgroundCommandsStopped = false;
        try {
            backgroundCommandsStopped = await backgroundCommandsTracker.stop(canonicalId);
        } catch (error) {
            throw new APIError(409, error instanceof Error ? error.message : 'Could not stop the background command.', 'BACKGROUND_STOP_FAILED');
        }
        if (terminalWithoutPending) {
            return { ...result, cancelled: backgroundCommandsStopped, status,
                ...(backgroundCommandsStopped ? { backgroundTasksStopped: true } : {}) };
        }
        // A finished reply held open only by background tasks (e.g. a dev
        // server): end the tasks and let the turn complete as Done, with its
        // result reported as usual. Queued messages then drain normally.
        if (current?.status === 'running' && isAgentIdleOnBackgroundTasks(canonicalId)
            && await bridge?.stopBackgroundTasks?.(canonicalId)) {
            process.stderr.write(`[Process] stop-background-tasks id=${canonicalId}\n`);
            return { ...result, cancelled: true, status: current.status, backgroundTasksStopped: true };
        }
        if (!bridge?.cancelProcess) {
            throw new APIError(503, 'Conversation cancellation is not available.', 'CANCEL_UNAVAILABLE');
        }
        if (current && !TERMINAL_STATUSES.has(current.status)) {
            await store.updateProcess(canonicalId, { status: 'cancelling' });
        }
        process.stderr.write(`[Process] cancel id=${canonicalId} prevStatus=${status}\n`);
        let timer: ReturnType<typeof setTimeout> | undefined;
        // Starting the cancel aborts the turn at once; the processes can take
        // long to end, so the stopped reply is stored without waiting for them.
        const cancelling = Promise.race([
            bridge.cancelProcess(canonicalId),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new APIError(504, 'Conversation cancellation timed out.', 'CANCEL_TIMEOUT')), CANCEL_TIMEOUT_MS);
            }),
        ]);
        cancelling.catch(() => undefined);
        let replyStored = false;
        try {
            replyStored = await stoppedReplies().store(canonicalId);
        } catch (error) {
            storeFailure = error instanceof Error ? error.message : String(error);
            process.stderr.write(`[Process] stopped reply not stored id=${canonicalId}: ${storeFailure}\n`);
        }
        // Not stored here: the turn stores it, and the chat stays locked until it does.
        if (!replyStored) stored = stoppedReplies().stored(canonicalId);
        try {
            await cancelling;
        } finally {
            if (timer !== undefined) clearTimeout(timer);
        }
        const updated = await getProcessInfo(store, canonicalId);
        // Stop never sends what the user queued, but that text is their work:
        // hand it back for the composer. Messages CoC queued itself (thread
        // results, relays, automation prompts) never go to the composer and
        // are not dropped: a lost thread result is never reported again. They
        // stay pending, start no turn now, and drain after the chat's next turn.
        const restoredMessages: string[] = [];
        for (const message of updated?.pendingMessages ?? []) {
            if (!isUserTypedPendingMessage(message)) continue;
            await store.removePendingMessage(canonicalId, message.id);
            const text = (message.displayContent ?? message.content ?? '').trim();
            if (text) restoredMessages.push(text);
        }
        if (updated && !TERMINAL_STATUSES.has(updated.status)) {
            await store.updateProcess(canonicalId, { status: 'cancelled', endTime: new Date() });
        }
        await serverTurns().stopped(canonicalId);
        const finalProcess = await getProcessInfo(store, canonicalId);
        const finalTask = queueTaskId === undefined ? undefined : bridge.getTask?.(queueTaskId);
        const remainingTask = bridge.findTaskByProcessId?.(canonicalId);
        if ((!finalProcess && finalTask?.status !== 'cancelled')
            || (finalProcess && !TERMINAL_STATUSES.has(finalProcess.status))
            || remainingTask?.status === 'queued' || remainingTask?.status === 'running') {
            throw new APIError(500, 'Conversation task was not cancelled.', 'CANCEL_FAILED');
        }
        // The turn is stopped, but its reply is not stored by Stop: say so
        // instead of answering as if it were. The chat stays locked until the
        // turn stores its own reply, so nothing sent meanwhile goes ahead of it.
        if (storeFailure !== undefined) {
            throw new APIError(500, `The turn was stopped, but its reply could not be stored (${storeFailure}). The chat accepts new messages once the reply is stored.`, 'STOPPED_REPLY_NOT_STORED');
        }
        return { ...result, cancelled: true, status: finalProcess?.status ?? 'cancelled',
            ...(restoredMessages.length ? { restoredMessages } : {}) };
    };
    // What the user sends next must come after the stopped reply. Stop stores
    // the reply before it answers (and before the chat's lock is let go), so
    // that message, or a restart, finds it stored. Only when it could not be
    // stored here (Stop then fails with STOPPED_REPLY_NOT_STORED) does the chat stay locked, with no time limit (a timeout
    // would let the next message overtake the reply), until the turn ends and
    // has stored it; a turn always settles its reply in its `finally`.
    return new Promise((resolve, reject) => {
        void processOperationAdmission.runExclusive(canonicalId, async () => {
            let result: ConversationCancellationResult | undefined;
            let failure: unknown;
            try {
                result = await stop();
            } catch (error) {
                failure = error;
            }
            if (stored && result) {await Promise.race([stored, after(STOP_WAIT_MS)]);}
            if (result) {resolve(result);} else {reject(failure);}
            if (stored) {await stored;}
        }).catch(reject);
    });
}

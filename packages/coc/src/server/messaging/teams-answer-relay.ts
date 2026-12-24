import { createHash, randomUUID } from 'node:crypto';
import { isQueueProcessId, toTaskId, toQueueProcessId, type AIProcess, type ProcessStore, type QueuedTask, type TaskQueueManager } from '@plusplusoneplusplus/forge';
import {
    escapeTeamsHtml, formatTeamsAnswerChunks, formatTeamsQuestionChunks, TeamsOperationError, TeamsReceiptStore, teamsRequestOutcome,
    type InboundTeamsMessage, type TeamsAnswerStep, type TeamsChannelMessage, type TeamsReceipt,
} from '@plusplusoneplusplus/coc-native';
import type { ScheduleQueueEventBus } from '../schedule/schedule-queue-await';
import { TeamsMessageNotSentError } from './teams-messaging-manager';
import type { QuestionTransport } from './ask-user-relay';
import { formatJobNotice, type JobNoticeTransport } from './job-notices';
import { queuedChatTask } from './local-topics';
import { onTaskTerminal } from './chat-target';
import { RELAY_ANSWER_TEXT, findRequestFailureText, findRequestAnswer, findRequestTurn } from './relay-answer';
import { validateBotControlMetadata } from './bot-control-metadata';
import { ProcessOperationAdmission } from '../processes/process-operation-admission';
import { releaseBotControlledConversation } from './bot-control-admission';

export interface TeamsAnswerRelayDeps {
    dataDir: string;
    store: ProcessStore;
    queue: Pick<ScheduleQueueEventBus, 'on' | 'off' | 'getTask'>
        & Partial<Pick<TaskQueueManager, 'replaceBotControl'>> & { getAll?: () => QueuedTask[] };
    isEnabled: () => boolean;
    isBotManagedConversationsEnabled?: () => boolean;
    target: () => { connected: boolean; teamId?: string; channelId?: string };
    resolveFixedThread?: (msg: InboundTeamsMessage) => Promise<{ process: AIProcess; workspaceId: string } | null | undefined>;
    /** Reply in `rootId`'s thread, or post a new top-level message when it is omitted. */
    send: (text: string, rootId?: string) => Promise<string>;
    /** Called after reconnect reconciliation (e.g. to post pending job notices). */
    onReconnected?: () => Promise<void>;
}

export function teamsQuestionChatKey(teamId: string, channelId: string): string {
    return `${teamId}\0${channelId}`;
}

export class TeamsBindingReleaseError extends Error {
    constructor(readonly failures: { workspaceId: string; processId: string; error: unknown }[]) {
        super('Teams binding release reconciliation failed');
        this.name = 'TeamsBindingReleaseError';
    }
}

/** Relays answers of new chats and their follow-ups to the Teams threads that asked. */
export class TeamsAnswerRelay {
    private readonly receipts: TeamsReceiptStore;
    private readonly admittingThreads = new Map<string, Promise<{ taskId: string; duplicate: boolean }>>();
    private readonly ownerAdmission = new ProcessOperationAdmission();
    /** Receipts being answered now. */
    private readonly active = new Set<string>();
    private disposed = false;
    private retryTimer: NodeJS.Timeout | undefined;
    private readonly onTerminal = (task: QueuedTask) => {
        try {
            const requestId = task.payload?.relayRequestId;
            this.receipts.taskEnded({
                id: task.id, workspaceId: task.repoId, processId: task.processId, status: task.status,
                requestId: typeof requestId === 'string' ? requestId : undefined,
            });
        } catch {
            console.error('[teams-answer-relay] Failed to persist terminal receipt');
        }
        void this.reconcileProcess(task.processId, task.id).catch(() => {
            console.error('[teams-answer-relay] Failed to reconcile terminal task');
        });
    };

    private readonly unsubscribeTerminal: () => void;

    constructor(private readonly deps: TeamsAnswerRelayDeps) {
        this.receipts = new TeamsReceiptStore(deps.dataDir);
        this.unsubscribeTerminal = onTaskTerminal(deps.queue, this.onTerminal);
    }

    hasInbound(msg: InboundTeamsMessage, includeAnswers = true): boolean {
        const message = this.message(msg);
        return !!message && this.receipts.hasMessage(message, !includeAnswers);
    }

    threadRoots(teamId: string, channelId: string): string[] {
        return this.receipts.threadRoots(teamId, channelId);
    }

    recordDiscoveredRoot(teamId: string, msg: InboundTeamsMessage): void {
        if (!this.deps.isEnabled() || !teamId || !msg.channelId || !msg.messageId) return;
        this.receipts.foundRoot({ teamId, channelId: msg.channelId, id: msg.messageId });
    }

    /** The message in the connected team; undefined while no team is connected. */
    private message(msg: InboundTeamsMessage): TeamsChannelMessage | undefined {
        const { teamId } = this.deps.target();
        return teamId ? { teamId, channelId: msg.channelId, id: msg.messageId } : undefined;
    }

    /** The thread a reply is in; undefined for a top-level message. */
    private threadOf(msg: InboundTeamsMessage): TeamsChannelMessage | undefined {
        const { teamId } = this.deps.target();
        return teamId && msg.replyToMessageId ? { teamId, channelId: msg.channelId, id: msg.replyToMessageId } : undefined;
    }

    private isTargetChannel(msg: InboundTeamsMessage): boolean {
        return this.deps.target().channelId === msg.channelId;
    }

    getThreadSelection(msg: InboundTeamsMessage): { workspaceId: string } | null {
        const root = this.threadOf(msg);
        const chat = root && this.isTargetChannel(msg) ? this.receipts.thread(root) : undefined;
        return chat && !chat.released ? { workspaceId: chat.workspaceId } : null;
    }

    async resolveThread(msg: InboundTeamsMessage): Promise<{
        process?: AIProcess; taskId?: string; workspaceId: string;
    } | null> {
        const root = this.threadOf(msg);
        if (!root || !this.isTargetChannel(msg)) return null;
        const fixed = await this.deps.resolveFixedThread?.(msg);
        if (fixed !== undefined) return fixed;
        const chat = this.receipts.thread(root);
        if (!chat) return null;
        if (chat.released) throw new Error('Teams thread binding is unavailable');
        const { workspaceId, processId, taskId } = chat;
        if (!(await this.deps.store.getWorkspaces()).some(ws => ws.id === workspaceId)) {
            throw new Error('Teams thread workspace is unavailable');
        }
        if (!processId) return { workspaceId };
        if (chat.chatReleased) throw new Error('Teams thread binding is unavailable');
        const process = await this.deps.store.getProcess(processId, workspaceId);
        if (process) {
            if (process.id !== processId || process.metadata?.workspaceId !== workspaceId
                || ['failed', 'cancelled'].includes(process.status)) {
                throw new Error('Teams thread chat is unavailable');
            }
            return { process, workspaceId };
        }
        if (!taskId) throw new Error('Teams thread chat is unavailable');
        const task = this.deps.queue.getTask(taskId);
        if (!task || task.repoId !== workspaceId || (task.processId ?? toQueueProcessId(task.id)) !== processId
            || !['queued', 'running'].includes(task.status)) {
            throw new Error('Teams thread chat is unavailable');
        }
        return { taskId, workspaceId };
    }

    async selectThreadTarget(msg: InboundTeamsMessage, workspaceId: string, processId: string | null, allowQueued = false): Promise<void> {
        if (this.disposed || !this.deps.isEnabled()) throw new Error('Teams thread selection is unavailable');
        const target = this.deps.target();
        if (!target.connected || !target.teamId || target.channelId !== msg.channelId || !msg.replyToMessageId) {
            throw new Error('Teams thread target is unavailable');
        }
        if (!(await this.deps.store.getWorkspaces()).some(ws => ws.id === workspaceId)) {
            throw new Error('Teams thread workspace is unavailable');
        }
        let taskId: string | undefined;
        if (processId) {
            const process = await this.deps.store.getProcess(processId, workspaceId);
            const queued = !process && allowQueued && isQueueProcessId(processId)
                ? this.deps.queue.getTask(toTaskId(processId)) : undefined;
            if (queuedChatTask(queued, workspaceId) && toQueueProcessId(queued!.id) === processId) {
                taskId = queued!.id;
            } else if (!process || process.id !== processId || process.metadata?.workspaceId !== workspaceId
                || ['failed', 'cancelled'].includes(process.status)) {
                throw new Error('Teams thread chat is unavailable');
            }
        }
        this.saveThreadSelection(msg.channelId, msg.replyToMessageId!, workspaceId, processId, taskId, msg.messageId);
    }

    private saveThreadSelection(channelId: string, rootId: string, workspaceId: string, processId: string | null, taskId?: string, commandId?: string): void {
        this.receipts.select({ teamId: this.deps.target().teamId!, channelId, id: rootId }, { workspaceId, processId, taskId }, commandId);
    }

    async admitThreadNew(
        msg: InboundTeamsMessage, workspaceId: string, enqueue: (taskId: string) => Promise<string>,
    ): Promise<{ taskId: string; duplicate: boolean }> {
        const target = this.deps.target();
        if (!target.teamId || !msg.replyToMessageId) throw new Error('Teams thread target is unavailable');
        const key = JSON.stringify([target.teamId, msg.channelId, msg.replyToMessageId]);
        const pending = this.admittingThreads.get(key);
        if (pending) {
            const prior = await pending;
            if (this.hasInbound(msg)) return { taskId: prior.taskId, duplicate: true };
            throw new Error('Teams thread chat is starting. Retry your question shortly.');
        }
        const admission = this.startThreadChat(msg, workspaceId, enqueue);
        this.admittingThreads.set(key, admission);
        try {
            return await admission;
        } finally {
            this.admittingThreads.delete(key);
        }
    }

    private async startThreadChat(
        msg: InboundTeamsMessage, workspaceId: string, enqueue: (taskId: string) => Promise<string>,
    ): Promise<{ taskId: string; duplicate: boolean }> {
        const message = this.message(msg);
        const prior = message && this.receipts.taskOf(message);
        if (prior) return { taskId: prior, duplicate: true };
        const selected = this.getThreadSelection(msg);
        const bound = await this.resolveThread(msg);
        if (!selected || selected.workspaceId !== workspaceId || bound?.process || bound?.taskId) {
            throw new Error('Teams thread is not ready for a new chat');
        }
        const taskId = `${Date.now()}-${randomUUID()}`;
        this.saveThreadSelection(msg.channelId, msg.replyToMessageId!, workspaceId, toQueueProcessId(taskId), taskId);
        try {
            return await this.admitNew(msg, workspaceId, enqueue, taskId);
        } catch (error) {
            if (!this.hasInbound(msg)) {
                try {
                    this.saveThreadSelection(msg.channelId, msg.replyToMessageId!, workspaceId, null);
                } catch (rollbackError) {
                    throw Object.assign(new Error('Teams thread admission rollback failed'), {
                        errors: [error, rollbackError],
                    });
                }
            }
            throw error;
        }
    }

    hasCommand(msg: InboundTeamsMessage): boolean {
        const root = this.threadOf(msg);
        return !!root && this.receipts.hasCommand(root, msg.messageId);
    }

    recordCommand(msg: InboundTeamsMessage): void {
        const root = this.threadOf(msg);
        if (!root) throw new Error('Teams thread target is unavailable');
        this.receipts.recordCommand(root, msg.messageId);
    }

    isOwnReply(teamId: string, msg: InboundTeamsMessage): boolean {
        return !!msg.replyToMessageId
            && this.receipts.isOwnReply({ teamId, channelId: msg.channelId, id: msg.replyToMessageId }, msg.messageId, msg.text);
    }

    hasSeenReply(teamId: string, msg: InboundTeamsMessage): boolean {
        if (this.hasInbound(msg)) return true;
        const time = Date.parse(msg.createdDateTime ?? '');
        return !!msg.replyToMessageId && Number.isFinite(time)
            && this.receipts.hasSeen({ teamId, channelId: msg.channelId, id: msg.replyToMessageId }, msg.messageId, time);
    }

    recordSeenReply(teamId: string, msg: InboundTeamsMessage): void {
        const time = Date.parse(msg.createdDateTime ?? '');
        if (!msg.replyToMessageId || !Number.isFinite(time)) return;
        this.receipts.recordSeen({ teamId, channelId: msg.channelId, id: msg.replyToMessageId }, msg.messageId, time);
    }

    recordOutbound(teamId: string, channelId: string, rootId: string, messageId: string): void {
        this.receipts.recordSent({ teamId, channelId, id: rootId }, messageId);
    }

    async restore(): Promise<void> {
        this.receipts.load((await this.deps.store.getWorkspaces()).map(workspace => workspace.id));
        for (const value of this.receipts.unsettled()) {
            if (value.status === 'admitting') {
                const process = await this.deps.store.getProcess(value.processId, value.workspaceId);
                const matchingTurn = process?.conversationTurns?.some(turn =>
                    turn.role === 'user' && turn.relayRequestId === value.requestId);
                const admittedTask = this.deps.queue.getTask(value.taskId);
                const taskMatches = admittedTask?.repoId === value.workspaceId
                    && admittedTask.processId === value.processId
                    && (value.requestId ? admittedTask.payload?.relayRequestId === value.requestId
                        : admittedTask.id === value.taskId);
                const queued = this.deps.queue.getAll?.().some(task => task.repoId === value.workspaceId
                    && task.processId === value.processId
                    && (value.requestId ? task.payload?.relayRequestId === value.requestId : task.id === value.taskId));
                if (taskMatches || queued || value.terminalStatus
                    || (!value.requestId && process?.metadata?.queueTaskId === value.taskId)
                    || (value.requestId && matchingTurn)) {
                    this.receipts.setStatus(value.file, 'awaiting');
                } else {
                    this.receipts.setStatus(value.file, 'ambiguous');
                    console.error('[teams-answer-relay] Admission outcome ambiguous; manual reconciliation required');
                }
            } else {
                this.receipts.setStatus(value.file, 'ambiguous');
            }
        }
        await this.reconcile();
        this.scheduleRetry();
    }

    async admitNew(
        msg: InboundTeamsMessage,
        workspaceId: string,
        enqueue: (taskId: string) => Promise<string>,
        reservedTaskId?: string,
        admission?: { admissionOnly: true; prompt: string },
    ): Promise<{ taskId: string; duplicate: boolean }> {
        const taskId = reservedTaskId ?? `${Date.now()}-${randomUUID()}`;
        return this.withOwnerAdmission(workspaceId, toQueueProcessId(taskId), () =>
            this.startNew(msg, workspaceId, enqueue, taskId, admission));
    }

    private async startNew(
        msg: InboundTeamsMessage, workspaceId: string, enqueue: (taskId: string) => Promise<string>,
        reservedTaskId: string, admission?: { admissionOnly: true; prompt: string },
    ): Promise<{ taskId: string; duplicate: boolean }> {
        if (this.disposed || !(admission
            ? !!msg.images?.length || this.deps.isBotManagedConversationsEnabled?.() === true : this.deps.isEnabled())) {
            throw new Error('Teams conversation admission is unavailable');
        }
        const target = this.deps.target();
        if (!target.connected || !target.teamId || target.channelId !== msg.channelId || !msg.messageId) {
            throw new Error('Teams target is unavailable');
        }
        if (!(await this.deps.store.getWorkspaces()).some(ws => ws.id === workspaceId)) {
            throw new Error('Teams workspace is unavailable');
        }
        const taskId = reservedTaskId;
        const processId = toQueueProcessId(taskId);
        const admitted = this.receipts.admit({
            workspaceId, teamId: target.teamId, channelId: msg.channelId, messageId: msg.messageId,
            rootId: msg.replyToMessageId || msg.messageId, taskId, processId,
            admissionOnly: !!admission, pending: false,
        });
        if ('duplicateOf' in admitted) return { taskId: admitted.duplicateOf, duplicate: true };
        try {
            if (await enqueue(taskId) !== taskId) throw new Error('Queue returned a different task ID');
            return { taskId, duplicate: false };
        } catch (error) {
            const task = this.deps.queue.getTask(taskId);
            if (task?.id === taskId && task.repoId === workspaceId
                && task.processId === processId && task.type === 'chat'
                && task.payload?.kind === 'chat' && task.payload.workspaceId === workspaceId
                && !task.payload.processId
                && (!admission || (task.payload.prompt === admission.prompt
                    && !task.payload.relayRequestId && (!!msg.images?.length || task.botControl !== undefined)))) {
                if (task.botControl !== undefined && validateBotControlMetadata(task.botControl).source !== 'teams') {
                    throw new Error('Teams admission has competing bot control');
                }
                console.error('[teams-answer-relay] Queued request observer failed; admission retained');
                return { taskId, duplicate: false };
            }
            if (!task) {
                // Rejected durable admission leaves no executable task; permit the same delivery to retry.
                this.discardRejected(admitted.file, error);
            } else {
                console.error('[teams-answer-relay] Admission identity mismatch requires reconciliation');
            }
            throw error;
        }
    }

    async acknowledged(taskId: string): Promise<void> {
        this.receipts.acknowledgeTask(taskId);
        await this.reconcileTask(taskId);
    }

    async admitFollowUp(
        msg: InboundTeamsMessage,
        process: AIProcess,
        admit: (requestId: string) => Promise<{ taskId?: string }>,
        reservedTaskId?: string,
        admissionOnly = false,
    ): Promise<{ duplicate: boolean; taskId: string }> {
        const workspaceId = process.metadata?.workspaceId;
        if (typeof workspaceId !== 'string' || !workspaceId) throw new Error('Teams follow-up target is unavailable');
        return this.withOwnerAdmission(workspaceId, process.id, () =>
            this.startFollowUp(msg, process, admit, reservedTaskId, admissionOnly));
    }

    private async startFollowUp(
        msg: InboundTeamsMessage, process: AIProcess,
        admit: (requestId: string) => Promise<{ taskId?: string }>,
        reservedTaskId?: string, admissionOnly = false,
    ): Promise<{ duplicate: boolean; taskId: string }> {
        if (this.disposed || !(admissionOnly
            ? !!msg.images?.length || this.deps.isBotManagedConversationsEnabled?.() === true : this.deps.isEnabled())) {
            throw new Error('Teams conversation admission is unavailable');
        }
        const target = this.deps.target();
        const workspaceId = process.metadata?.workspaceId;
        if (msg.replyToMessageId) {
            const bound = await this.resolveThread(msg);
            if (!bound?.process || bound.process.id !== process.id
                || bound.workspaceId !== workspaceId) {
                throw new Error('Teams thread chat is unavailable');
            }
        }
        if (typeof workspaceId !== 'string' || !workspaceId || !target.connected
            || !target.teamId || target.channelId !== msg.channelId || !msg.messageId
            || !(await this.deps.store.getWorkspaces()).some(ws => ws.id === workspaceId)) {
            throw new Error('Teams follow-up target is unavailable');
        }
        const queueTaskId = process.metadata?.queueTaskId;
        const taskId = reservedTaskId ?? (typeof queueTaskId === 'string' ? queueTaskId : process.id);
        const requestId = randomUUID();
        const admitted = this.receipts.admit({
            workspaceId, teamId: target.teamId, channelId: msg.channelId, messageId: msg.messageId,
            rootId: msg.replyToMessageId || msg.messageId, taskId, processId: process.id, requestId,
            admissionOnly, pending: false,
        });
        if ('duplicateOf' in admitted) return { duplicate: true, taskId: admitted.duplicateOf };
        try {
            const result = await admit(requestId);
            if (result.taskId) this.receipts.setTask(admitted.file, result.taskId);
            return { duplicate: false, taskId };
        } catch (error) {
            if (reservedTaskId && !this.deps.queue.getTask(reservedTaskId)) {
                this.discardRejected(admitted.file, error);
            } else {
                console.error('[teams-answer-relay] Follow-up admission outcome requires reconciliation');
            }
            throw error;
        }
    }

    private pendingTopicOwner(msg: InboundTeamsMessage, selectedTaskId: string, workspaceId?: string):
        (Pick<TeamsReceipt, 'workspaceId' | 'processId' | 'taskId' | 'teamId' | 'channelId' | 'releaseState'> & { originReceipt: boolean }) | undefined {
        const target = this.deps.target();
        const bound = target.teamId ? this.receipts.starting(target.teamId, msg.channelId, selectedTaskId) : undefined;
        if (bound) return workspaceId && bound.workspaceId !== workspaceId ? undefined : { ...bound, originReceipt: true };
        const taskId = isQueueProcessId(selectedTaskId) ? toTaskId(selectedTaskId) : selectedTaskId;
        const root = this.threadOf(msg);
        const chat = root && this.receipts.thread(root);
        const selected = chat?.selected ? chat : undefined;
        // A foreign queued task needs an explicit owner-qualified selection.
        if (!workspaceId && selected?.processId !== toQueueProcessId(taskId)) return undefined;
        const task = queuedChatTask(this.deps.queue.getTask(taskId), workspaceId ?? selected?.workspaceId);
        if (!task || !target.teamId) return undefined;
        return { workspaceId: task.repoId!, processId: toQueueProcessId(task.id), taskId: task.id,
            teamId: target.teamId, channelId: msg.channelId, originReceipt: false };
    }

    async admitPendingFollowUp(
        msg: InboundTeamsMessage,
        selectedTaskId: string,
        enqueue: (workspaceId: string, processId: string, requestId: string, taskId: string) => Promise<string>,
        message = msg.text.trim(),
        admissionOnly = false, workspaceId?: string,
    ): Promise<{ duplicate: boolean } | null> {
        if (this.disposed || (!this.deps.isEnabled() && !admissionOnly)) return null;
        const target = this.deps.target();
        if (!target.connected || !target.teamId || target.channelId !== msg.channelId || !msg.messageId) {
            throw new Error('Teams topic is unavailable');
        }
        const parent = this.pendingTopicOwner(msg, selectedTaskId, workspaceId);
        if (!parent) return null;
        return this.withOwnerAdmission(parent.workspaceId, parent.processId, () =>
            this.startPendingFollowUp(msg, selectedTaskId, enqueue, message, admissionOnly, workspaceId));
    }

    private async startPendingFollowUp(
        msg: InboundTeamsMessage, selectedTaskId: string,
        enqueue: (workspaceId: string, processId: string, requestId: string, taskId: string) => Promise<string>,
        message: string, admissionOnly: boolean, workspaceId?: string,
    ): Promise<{ duplicate: boolean } | null> {
        if (this.disposed || (!this.deps.isEnabled() && !admissionOnly)) return null;
        const target = this.deps.target();
        if (!target.connected || !target.teamId || target.channelId !== msg.channelId || !msg.messageId) {
            throw new Error('Teams topic is unavailable');
        }
        if (msg.replyToMessageId) {
            const bound = await this.resolveThread(msg);
            if (!bound?.taskId || bound.taskId !== selectedTaskId) {
                throw new Error('Teams thread chat is unavailable');
            }
        }
        const parent = this.pendingTopicOwner(msg, selectedTaskId, workspaceId);
        if (!parent) return null;
        if (parent.releaseState) throw new Error('Teams topic binding is unavailable');
        const task = this.deps.queue.getTask(parent.taskId);
        if (!task || task.id !== parent.taskId || !['queued', 'running'].includes(task.status)
            || task.repoId !== parent.workspaceId || (task.processId ?? toQueueProcessId(task.id)) !== parent.processId
            || parent.processId !== toQueueProcessId(parent.taskId)
            || task.type !== 'chat' || task.payload?.kind !== 'chat'
            || task.payload.workspaceId !== parent.workspaceId
            || task.payload.processId || (parent.originReceipt && task.payload.relayRequestId)
            || !(await this.deps.store.getWorkspaces()).some(ws => ws.id === parent.workspaceId)) {
            throw new Error('Teams topic is unavailable');
        }
        if (task.botControl !== undefined && validateBotControlMetadata(task.botControl).source !== 'teams') {
            throw new Error('Teams topic has competing bot control');
        }
        const process = await this.deps.store.getProcess(parent.processId, parent.workspaceId);
        if (process && (process.id !== parent.processId || process.metadata?.workspaceId !== parent.workspaceId
            || ['failed', 'cancelled'].includes(process.status))) {
            throw new Error('Teams topic is unavailable');
        }
        if (process?.metadata?.botControl !== undefined
            && validateBotControlMetadata({ ...process.metadata.botControl, externalThreadUrl: undefined }).source !== 'teams') {
            throw new Error('Teams topic has competing bot control');
        }
        const requestId = randomUUID();
        const taskId = randomUUID();
        const receipt = this.receipts.admit({
            workspaceId: parent.workspaceId, teamId: parent.teamId, channelId: parent.channelId, messageId: msg.messageId,
            rootId: msg.replyToMessageId || msg.messageId, taskId, processId: parent.processId, requestId,
            admissionOnly, pending: true,
        });
        if ('duplicateOf' in receipt) return { duplicate: true };
        try {
            if (await enqueue(parent.workspaceId, parent.processId, requestId, taskId) !== taskId) {
                throw new Error('Queue returned a different task ID');
            }
            return { duplicate: false };
        } catch (error) {
            const admitted = this.deps.queue.getTask(taskId);
            if (admitted?.id === taskId && admitted.repoId === parent.workspaceId
                && admitted.processId === parent.processId && admitted.type === 'chat'
                && admitted.payload?.kind === 'chat' && admitted.payload.workspaceId === parent.workspaceId
                && admitted.payload.processId === parent.processId && admitted.payload.prompt === message
                && admitted.payload.relayRequestId === requestId && admitted.botControl === undefined) {
                console.error('[teams-answer-relay] Pending follow-up observer failed; admission retained');
                return { duplicate: false };
            }
            if (!admitted) {
                this.discardRejected(receipt.file, error);
            }
            console.error('[teams-answer-relay] Pending follow-up admission requires reconciliation');
            throw error;
        }
    }

    async acknowledgedMessage(msg: InboundTeamsMessage): Promise<void> {
        const message = this.message(msg);
        const taskIds = message ? this.receipts.acknowledgeMessage(message) : [];
        for (const taskId of taskIds) await this.reconcileTask(taskId);
    }

    async reconcile(): Promise<void> {
        let failure: TeamsBindingReleaseError | undefined;
        try {
            await this.reconcileReleases();
        } catch (error) {
            if (!(error instanceof TeamsBindingReleaseError)) throw error;
            failure = error;
        }
        await this.deliverDue();
        if (failure) throw failure;
    }

    async reconcileReleases(): Promise<void> {
        const failures: TeamsBindingReleaseError['failures'] = [];
        for (const value of this.receipts.unreleased()) {
            try {
                await this.removeBinding(value.workspaceId, value.teamId, value.channelId, value.messageId);
            } catch (error) {
                failures.push({ workspaceId: value.workspaceId, processId: value.processId, error });
            }
        }
        if (failures.length) throw new TeamsBindingReleaseError(failures);
    }

    /** Explicit owner removal; delivery compaction and selection never invoke release. */
    async removeBinding(workspaceId: string, teamId: string, channelId: string, messageId: string): Promise<void> {
        const file = this.receipts.fileOf(workspaceId, { teamId, channelId, id: messageId });
        const processId = file && this.receipts.get(file)?.processId;
        if (!processId) throw new Error('Teams binding release target is unavailable');
        await this.ownerAdmission.runExclusive(processId, async () => {
            const release = this.receipts.release(file);
            if (!release || release.kind === 'done') return;
            if (release.kind === 'shared') {
                this.receipts.setRelease(file, 'released');
                return;
            }
            const replace = this.deps.queue.replaceBotControl;
            if (!replace) throw new Error('Teams binding release lifecycle is unavailable');
            await releaseBotControlledConversation(this.deps.store, {
                getTask: id => this.deps.queue.getTask(id),
                replaceBotControl: (id, expected, replacement) => replace.call(this.deps.queue, id, expected, replacement),
            }, workspaceId, processId, 'teams', release.origin, async () => {
                this.receipts.setRelease(file, 'released');
            }, () => this.receipts.setRelease(file, 'releasing'));
        });
    }

    private withOwnerAdmission<T>(workspaceId: string, processId: string, operation: () => Promise<T>): Promise<T> {
        return this.ownerAdmission.runExclusive(processId, async () => {
            if (this.receipts.releasing(workspaceId, processId)) {
                throw new Error('Teams conversation binding release is pending');
            }
            return operation();
        });
    }

    private discardRejected(file: string, admissionError: unknown): void {
        try {
            this.receipts.discard(file);
        } catch (rollbackError) {
            throw Object.assign(new Error('Teams admission receipt rollback failed'), {
                errors: [admissionError, rollbackError],
            });
        }
    }

    async reconnected(): Promise<void> {
        await this.reconcile();
        this.scheduleRetry();
        await this.deps.onReconnected?.();
    }

    async reconcileTask(taskId: string): Promise<void> {
        await this.deliverDue(taskId);
    }

    private canDeliver(): boolean {
        return !this.disposed && this.deps.isEnabled() && this.deps.target().connected;
    }

    private async deliverDue(taskId?: string): Promise<void> {
        if (!this.canDeliver()) return;
        for (const receipt of this.receipts.due(taskId)) {
            if (this.active.has(receipt.file)) continue;
            this.active.add(receipt.file);
            try {
                await this.deliver(receipt);
            } finally {
                this.active.delete(receipt.file);
            }
            if (!this.canDeliver()) return;
        }
    }

    private async reconcileProcess(processId: string | undefined, taskId: string): Promise<void> {
        const ids = new Set([...(processId ? this.receipts.tasksOf(processId) : []), taskId]);
        for (const id of ids) await this.reconcileTask(id);
    }

    /** Names the repo and chat an answer came from. */
    private async sourceLabel(receipt: TeamsReceipt, process: AIProcess | undefined): Promise<string> {
        const workspace = (await this.deps.store.getWorkspaces()).find(w => w.id === receipt.workspaceId);
        const chat = process?.title ?? process?.customTitle ?? createHash('sha256').update(receipt.processId).digest('hex').slice(0, 8);
        return `Repo ${workspace?.name ?? 'unavailable'} · Chat ${chat}`.slice(0, 140);
    }

    private async deliver(receipt: TeamsReceipt): Promise<void> {
        const { file, workspaceId, processId, requestId } = receipt;
        const candidate = this.deps.queue.getTask(receipt.taskId);
        const task = !requestId || candidate?.payload?.relayRequestId === requestId ? candidate
            : this.deps.queue.getAll?.().find(queued => queued.payload?.relayRequestId === requestId
                && queued.repoId === workspaceId && queued.processId === processId);
        if (task && (task.repoId !== workspaceId
            || (requestId ? task.processId !== processId : task.processId && task.processId !== processId))) return;
        if (requestId && task && !receipt.terminalStatus) {
            this.receipts.taskEnded({ id: task.id, workspaceId, processId, requestId, status: task.status });
        }
        const process = await this.deps.store.getProcess(processId, workspaceId);
        if (process && (process.id !== processId || process.metadata?.workspaceId !== workspaceId
            || (!requestId && process.metadata?.queueTaskId !== receipt.taskId))) return;
        const turns = process?.conversationTurns ?? [];
        const userIndex = requestId ? findRequestTurn(turns, requestId) : turns[0]?.role === 'user' ? 0 : -1;
        const { answer, closed } = findRequestAnswer(turns, userIndex);
        const outcome = teamsRequestOutcome({
            followUp: !!requestId,
            taskStatus: task?.status,
            receiptStatus: this.receipts.get(file)?.terminalStatus,
            chatStatus: process?.status,
            turnFound: userIndex >= 0,
            answered: typeof answer?.content === 'string',
            closed,
        });
        if (outcome === 'wait') return;
        const text = outcome === 'cancelled' ? RELAY_ANSWER_TEXT.cancelled
            : outcome === 'failed' ? findRequestFailureText(turns, userIndex, process?.status === 'failed' ? process.error : undefined)
                : answer?.content.trim() ? answer.content : RELAY_ANSWER_TEXT.empty;
        try {
            await this.sendAnswer(receipt, process, text);
        } finally {
            this.receipts.endAnswer(file);
        }
    }

    private async sendAnswer(receipt: TeamsReceipt, process: AIProcess | undefined, text: string): Promise<void> {
        const { file } = receipt;
        const reachable = () => {
            const target = this.deps.target();
            return this.canDeliver() && target.teamId === receipt.teamId && target.channelId === receipt.channelId;
        };
        const next = async (ask: (source?: string) => TeamsAnswerStep): Promise<TeamsAnswerStep> => {
            if (!reachable()) return { kind: 'done' };
            const step = ask();
            if (step.kind !== 'source') return step;
            const source = await this.sourceLabel(receipt, process);
            return reachable() ? ask(source) : { kind: 'done' };
        };
        let step = await next(source => this.receipts.startAnswer(file, text, source));
        while (step.kind === 'send') {
            if (!reachable()) {
                this.receipts.setStatus(file, 'awaiting');
                return;
            }
            try {
                if (!this.receipts.partSent(file, await this.deps.send(step.text, receipt.rootId))) {
                    console.error('[teams-answer-relay] Send confirmation missing; manual reconciliation required');
                    return;
                }
            } catch (error) {
                this.sendFailed(file, error);
                return;
            }
            step = await next(source => this.receipts.nextPart(file, source));
        }
        if (step.kind === 'stopped') console.error(`[teams-answer-relay] ${step.text}`);
    }

    private sendFailed(file: string, error: unknown): void {
        const refused = error instanceof TeamsMessageNotSentError
            || (error instanceof TeamsOperationError && error.outcome !== 'unknown');
        if (!refused) {
            this.receipts.setStatus(file, 'ambiguous');
            console.error('[teams-answer-relay] Send outcome ambiguous; manual reconciliation required');
        } else if (this.receipts.partRefused(file, error instanceof TeamsOperationError ? error.retryAfterMs : undefined)) {
            this.scheduleRetry();
        } else {
            console.error('[teams-answer-relay] Definite send rejection exceeded retry budget');
        }
    }

    private scheduleRetry(): void {
        if (this.retryTimer) clearTimeout(this.retryTimer);
        if (this.disposed || !this.deps.isEnabled()) return;
        const next = this.receipts.nextRetry();
        if (next === undefined) return;
        this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            void this.reconcile().catch(() => console.error('[teams-answer-relay] Retry reconciliation failed'));
        }, Math.max(1, next - Date.now()));
        this.retryTimer.unref();
    }

    /** Posts relayed ask_user questions as replies in the thread of the request that started the turn. */
    questionTransport(): QuestionTransport {
        return {
            platform: 'teams',
            locate: request => {
                if (request.origin) {
                    const target = this.deps.target();
                    return !this.disposed && this.deps.isEnabled() && target.connected && target.teamId && target.channelId
                        && teamsQuestionChatKey(target.teamId, target.channelId) === request.origin.chatKey
                        ? { chatKey: request.origin.chatKey, threadId: request.origin.threadId } : undefined;
                }
                const binding = this.receipts.asking(request.processId, request.requestId);
                return binding
                    ? { chatKey: teamsQuestionChatKey(binding.teamId, binding.channelId), threadId: binding.rootId }
                    : undefined;
            },
            post: async (target, layout, request) => {
                const current = this.deps.target();
                const binding = this.receipts.asking(request.processId, request.requestId);
                if ((!request.origin && (!binding || binding.rootId !== target.threadId
                    || teamsQuestionChatKey(binding.teamId, binding.channelId) !== target.chatKey))
                    || this.disposed || !this.deps.isEnabled() || !current.connected || !current.teamId || !current.channelId
                    || teamsQuestionChatKey(current.teamId, current.channelId) !== target.chatKey) {
                    throw new TeamsMessageNotSentError();
                }
                let id = '';
                for (const part of formatTeamsQuestionChunks(layout)) {
                    if (this.disposed || !this.deps.isEnabled() || !this.deps.target().connected
                        || this.deps.target().teamId !== current.teamId || this.deps.target().channelId !== current.channelId) {
                        throw new TeamsMessageNotSentError();
                    }
                    id = await this.deps.send(part, target.threadId);
                    if (!id) throw new TeamsMessageNotSentError();
                }
                return id;
            },
        };
    }

    /**
     * Posts job completion notices as their own top-level channel posts and
     * binds each as a thread root selecting the job: replies route by thread
     * root, so a reply in the notice's thread continues the job, while a
     * notice inside the dispatcher's thread would route back to the dispatcher.
     */
    noticeTransport(): JobNoticeTransport {
        const connected = (chatKey: string) => {
            const target = this.deps.target();
            return !this.disposed && this.deps.isEnabled() && target.connected && !!target.teamId && !!target.channelId
                && teamsQuestionChatKey(target.teamId, target.channelId) === chatKey;
        };
        return {
            platform: 'teams',
            connected,
            post: async (chatKey, notice) => {
                if (!connected(chatKey)) return undefined;
                const { line, detail } = formatJobNotice(notice);
                let id: string | undefined;
                try {
                    const bodies = notice.desktopResult?.chunks ?? (notice.body !== undefined ? formatTeamsAnswerChunks(notice.body, 'result', line)
                        : [`<p>${escapeTeamsHtml(line)}</p>${detail ? `<p>${escapeTeamsHtml(detail)}</p>` : ''}`]);
                    for (const [index, body] of bodies.entries()) {
                        if (!connected(chatKey) || (notice.desktopResult
                            ? !await notice.desktopResult.beforePart(index) : notice.beforeSend && !await notice.beforeSend())
                            || notice.canSend && !notice.canSend()) {
                            if (!id) return undefined;
                            throw new Error('Teams route unavailable after partial result delivery');
                        }
                        const sent = notice.threadId ? await this.deps.send(body, notice.threadId) : await this.deps.send(body);
                        if (!/^[A-Za-z0-9:_@.-]{1,256}$/.test(sent)) throw new Error('Teams send confirmation missing');
                        id = sent;
                        if (notice.operation !== 'compact' && !notice.threadId) {
                            this.saveThreadSelection(this.deps.target().channelId!, id, notice.workspaceId, notice.processId);
                        }
                    }
                } catch (error) {
                    if (!id && error instanceof TeamsMessageNotSentError) return undefined;
                    throw error;
                }
                return id;
            },
        };
    }

    dispose(): void {
        this.disposed = true;
        if (this.retryTimer) clearTimeout(this.retryTimer);
        this.unsubscribeTerminal();
    }
}

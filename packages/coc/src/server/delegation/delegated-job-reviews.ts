import { toQueueProcessId, type ProcessStore, type QueuedTask } from '@plusplusoneplusplus/forge';
import { delegatedReviewReceipt, projectReplyPrompt } from '@plusplusoneplusplus/coc-native';
import { onTaskTerminal } from '../messaging/chat-target';
import { isTerminalStatus } from '../messaging/relay-answer';
import type { ScheduleQueueEventBus } from '../schedule/schedule-queue-await';
import {
    emitDeliveryEvents, ProcessMessageDeliveryService, ReviewDeliveryRejectedError,
} from '../processes/process-message-delivery-service';
import { isProjectMessage, type DelegatedJob, type DelegatedJobDelivery, type DelegatedJobStore } from './delegated-job-store';

/** Durable delivery of the replies to messages between projects: the reply, or a display-only notice for cancellation. */
export class DelegatedJobReviews {
    private readonly inFlight = new Map<string, Promise<void>>();
    private readonly unsubscribe: () => void;
    private disposed = false;

    constructor(private readonly deps: {
        jobs: DelegatedJobStore;
        store: ProcessStore;
        delivery: Pick<ProcessMessageDeliveryService, 'deliverOnce' | 'deliverNoticeOnce'>;
        queue: ScheduleQueueEventBus;
        getRetainedTask?: (workspaceId: string, taskId: string) => QueuedTask | undefined;
        reconcileMessagingNotices?: () => Promise<void>;
        recoverPendingMessages?: (workspaceId: string, processId: string) => Promise<void>;
        /** Queues the result of a job with `replyTo` for its server. */
        replyToServer?: (job: DelegatedJob) => void | Promise<void>;
    }) {
        this.unsubscribe = onTaskTerminal(deps.queue, task => {
            void this.settleTask({ ...task, payload: { ...task.payload } }).then(() => this.reconcileNotices()).catch(error =>
                console.error('[delegated-job-reviews] Could not settle review:', error));
        });
    }

    dispose(): void {
        this.disposed = true;
        this.unsubscribe();
    }

    /** Called for newly recorded results and registered terminal rows during startup. */
    schedule(job: DelegatedJob): Promise<void> {
        if (this.disposed || !job.terminal || !isProjectMessage(job) || (job.child.serverId && !job.remote)
            || !['pending', 'queued'].includes(job.terminal.delivery.state)) return Promise.resolve();
        const receiptId = delegatedReviewReceipt(job);
        if (job.replyTo) {
            // The channel's outbox is durable, so a queued result counts as delivered.
            return Promise.resolve().then(() => this.deps.replyToServer?.(job)).then(() => {
                this.updateDelivery(job, 'pending', { state: 'queued', receiptId });
                this.updateDelivery(job, 'queued', { state: 'delivered', receiptId });
            });
        }
        const existing = this.inFlight.get(receiptId);
        if (existing) return existing;
        const work = this.admit(job, receiptId).finally(async () => {
            this.inFlight.delete(receiptId);
            await this.reconcileNotices();
        });
        this.inFlight.set(receiptId, work);
        return work;
    }

    private async reconcileNotices(): Promise<void> {
        try { await this.deps.reconcileMessagingNotices?.(); }
        catch (error) { console.error('[delegated-job-reviews] Could not reconcile direct notices:', error); }
    }

    private async admit(job: DelegatedJob, receiptId: string): Promise<void> {
        try {
            const repository = job.remote ? undefined : (await this.deps.store.getWorkspaces()).find(workspace => workspace.id === job.child.workspaceId);
            if (this.disposed) return;
            if (job.terminal!.result.outcome === 'cancelled' && !job.remote) {
                // Fixed server wording, never partial child output or suggested work.
                const text = `Delegated job ${JSON.stringify(job.title)} in ${JSON.stringify(repository?.name ?? job.child.workspaceId)} was cancelled.`;
                const delivered = await this.deps.delivery.deliverNoticeOnce(
                    job.parent.workspaceId, job.parent.processId, receiptId, text,
                );
                if (delivered === 'delivered') {
                    this.updateDelivery(job, 'pending', { state: 'queued', receiptId });
                    this.updateDelivery(job, 'queued', { state: 'delivered', receiptId });
                }
                return;
            }
            const content = projectReplyPrompt(job, this.deps.jobs.serverIdentity);
            const result = await this.deps.delivery.deliverOnce(
                job.parent.workspaceId, job.parent.processId, receiptId, { content, displayContent: content },
            );
            // Reused receipts carry no intents, even when the ledger acknowledgement failed.
            emitDeliveryEvents(this.deps.store, job.parent.processId, result.events);
            this.updateDelivery(job, 'pending', { state: 'queued', receiptId });
            if (result.path === 'buffered') {
                await this.deps.recoverPendingMessages?.(job.parent.workspaceId, job.parent.processId);
            }
            const task = this.deps.queue.getTask(receiptId) ?? this.deps.getRetainedTask?.(job.parent.workspaceId, receiptId);
            if (task && isTerminalStatus(task.status)) await this.settle(job, task, receiptId);
        } catch (error) {
            if (!(error instanceof ReviewDeliveryRejectedError)) throw error;
            this.updateDelivery(job, job.terminal!.delivery.state,
                { state: 'failed', reason: error.message.slice(0, 2_000) });
        }
    }

    private updateDelivery(job: DelegatedJob, expected: DelegatedJobDelivery['state'], next: DelegatedJobDelivery): void {
        this.deps.jobs.updateDelivery(job.parent.workspaceId, job.id, expected, next);
    }

    private async settle(job: DelegatedJob, task: QueuedTask, receiptId: string): Promise<void> {
        if (task.type !== 'chat' || task.processId !== job.parent.processId
            || task.payload.processId !== job.parent.processId
            || task.payload.workspaceId !== job.parent.workspaceId
            || task.payload.relayRequestId !== receiptId) return;
        this.updateDelivery(job, 'queued', task.status === 'completed'
            ? { state: 'delivered', receiptId }
            : { state: 'failed', reason: `Parent result review ${task.status}.` });
    }

    private async settleTask(task: QueuedTask): Promise<void> {
        if (this.disposed || !isTerminalStatus(task.status)) return;
        const workspaceId = task.payload.workspaceId ?? task.repoId;
        if (typeof workspaceId !== 'string') return;
        const rows = this.deps.jobs.list(workspaceId).filter(isProjectMessage);
        const processId = task.processId ?? toQueueProcessId(task.id);
        for (const row of rows) {
            if (row.parent.processId === processId && row.terminal?.result.outcome === 'cancelled') {
                try {
                    // A parent terminal event can race an admission that just deferred.
                    await this.inFlight.get(delegatedReviewReceipt(row))?.catch(() => {});
                    const current = this.deps.jobs.list(workspaceId).find(job => job.id === row.id);
                    if (current) await this.schedule(current);
                }
                catch (error) { console.error('[delegated-job-reviews] Could not deliver cancellation:', error); }
            }
        }
        if (!task.payload.relayRequestId) return;
        const job = rows.find(row => row.terminal?.delivery.state === 'queued'
            && row.terminal.delivery.receiptId === task.id);
        if (job) await this.settle(job, task, task.id);
    }
}

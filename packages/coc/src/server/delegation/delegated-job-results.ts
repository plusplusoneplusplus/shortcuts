import { toQueueProcessId, type AIProcess, type ProcessStore, type QueuedTask, type TaskQueueManager } from '@plusplusoneplusplus/forge';
import { buildDashboardChatReference, getRalphContext } from '@plusplusoneplusplus/coc-native';
import { onTaskTerminal } from '../messaging/chat-target';
import { findRequestAnswer, findRequestFailureEvidence, findRequestTurn, isTerminalStatus, relayFailureText } from '../messaging/relay-answer';
import type { ScheduleQueueEventBus } from '../schedule/schedule-queue-await';
import { isProjectMessage, type DelegatedJob, type DelegatedJobStore } from './delegated-job-store';

function responseText(result: unknown): string | undefined {
    if (typeof result === 'string') return result;
    if (result && typeof result === 'object' && 'response' in result && typeof result.response === 'string') {
        return result.response;
    }
    return undefined;
}

function matchesChild(job: DelegatedJob, task: QueuedTask): boolean {
    return task.type === 'chat'
        && (task.processId ?? toQueueProcessId(task.id)) === job.child.processId
        && (task.payload.workspaceId ?? task.repoId) === job.child.workspaceId;
}

/**
 * Record the results of messages between projects before their reply is delivered.
 * Only registered relationships are reconciled. Older ledgers also hold rows of
 * removed features (Sentinel hand-offs, delegated Ralph runs and their grilling
 * milestones); they are left as they are, as `coc-server` does.
 */
export class DelegatedJobResults {
    private readonly unsubscribe: () => void;
    private disposed = false;

    constructor(private readonly deps: {
        jobs: Pick<DelegatedJobStore, 'list' | 'recordResult' | 'serverIdentity'>;
        getRetainedTask?: (workspaceId: string, taskId: string) => QueuedTask | undefined;
        store: Pick<ProcessStore, 'getWorkspaces' | 'getProcess'>;
        queue: Pick<ScheduleQueueEventBus, 'on' | 'off' | 'getTask'> & Pick<TaskQueueManager, 'getHistory' | 'getQueued' | 'getRunning'>;
        onResult?: (job: DelegatedJob) => Promise<void>;
    }) {
        this.unsubscribe = onTaskTerminal(deps.queue, task => {
            // Queue task objects can be reused by follow-ups before async reads finish.
            const terminal = { ...task, payload: { ...task.payload }, result: responseText(task.result) };
            void this.recordTerminal(terminal).catch(error =>
                console.error('[delegated-job-results] Could not record terminal result:', error));
        });
    }

    dispose(): void {
        this.disposed = true;
        this.unsubscribe();
    }

    /** Run during startup, with restored queues stopped and before new dispatch. */
    async restore(): Promise<void> {
        for (const workspace of await this.deps.store.getWorkspaces()) {
            if (this.disposed) return;
            try {
                for (const job of this.deps.jobs.list(workspace.id).filter(isProjectMessage)) {
                    try {
                        if (job.terminal) await this.deps.onResult?.(job);
                        // Another server's reply arrives over the channel between servers.
                        else if (!job.child.serverId) await this.restoreRequest(job);
                    } catch (error) {
                        console.error(`[delegated-job-results] Could not recover job ${job.id}:`, error);
                    }
                }
            } catch (error) {
                // One damaged workspace must not hide other workspaces' results.
                console.error(`[delegated-job-results] Could not read workspace ${workspace.id}:`, error);
            }
        }
    }

    /** Request rows settle from their own task, or from that request's turns after restart. */
    private async restoreRequest(job: DelegatedJob): Promise<void> {
        const requestId = job.child.requestId!;
        const task = [
            ...this.deps.queue.getQueued(), ...this.deps.queue.getRunning(),
            this.deps.queue.getTask(requestId), this.deps.queue.getTask(`pending-${job.child.processId}-${requestId}`),
            this.deps.getRetainedTask?.(job.child.workspaceId, requestId),
            this.deps.getRetainedTask?.(job.child.workspaceId, `pending-${job.child.processId}-${requestId}`),
            ...this.deps.queue.getHistory(),
        ].find((candidate): candidate is QueuedTask => !!candidate && candidate.payload.relayRequestId === requestId
            && matchesChild(job, candidate));
        if (task) {
            // A restored queued/running task wins over stale process status.
            if (isTerminalStatus(task.status)) await this.recordRequest(job, task);
            return;
        }
        const process = await this.childProcess(job);
        if (this.disposed) return;
        // Still buffered: its drained task will settle it.
        if (process?.pendingMessages?.some(message => message.id === requestId || message.relayRequestId === requestId)) return;
        const turns = process?.conversationTurns ?? [];
        const start = findRequestTurn(turns, requestId);
        if ((!process || start < 0) && job.replyTo) {
            // The other server waits for an answer, so it gets the failure.
            const reason = 'The message was lost when the server restarted.';
            await this.saveResult(job, 'failed', reason, reason);
            return;
        }
        if (!process || start < 0) {
            this.deps.jobs.recordResult(job.parent.workspaceId, job.id, {
                terminalEventId: this.terminalEventId(job), outcome: 'failed',
                summary: 'The follow-up request is unavailable after restart.',
                reason: 'Neither its queue task nor its conversation turn exists in the recorded workspace.',
                links: this.links(job),
            }, { state: 'failed', reason: 'Follow-up request unavailable during startup recovery.' });
            return;
        }
        const { closed } = findRequestAnswer(turns, start);
        // Only an unclosed request is still described by the process status.
        if (!closed && !isTerminalStatus(process.status)) return;
        await this.saveRequestResult(job, process);
    }

    private async recordRequest(job: DelegatedJob, task: QueuedTask): Promise<void> {
        if (!isTerminalStatus(task.status)) return;
        if (job.terminal) {
            await this.deps.onResult?.(job);
            return;
        }
        const terminal = { status: task.status, result: responseText(task.result), error: task.error };
        const process = await this.childProcess(job);
        if (this.disposed) return;
        await this.saveRequestResult(job, process, terminal);
    }

    private async saveRequestResult(
        job: DelegatedJob, process?: AIProcess,
        task?: { status: 'completed' | 'failed' | 'cancelled'; result?: string; error?: string },
    ): Promise<void> {
        const turns = process?.conversationTurns ?? [];
        const start = findRequestTurn(turns, job.child.requestId!);
        const { answer, closed } = start >= 0 ? findRequestAnswer(turns, start) : { answer: undefined, closed: true };
        const failure = findRequestFailureEvidence(turns, start);
        // Process state describes this request only until the next user turn.
        const status = !closed ? process?.status : undefined;
        const outcome = task?.status === 'cancelled' || status === 'cancelled' ? 'cancelled'
            : failure || task?.status === 'failed' || status === 'failed' ? 'failed' : 'completed';
        const summary = task?.result || answer?.content;
        if (outcome === 'failed') {
            const error = task?.error ?? (!closed ? process?.error : undefined) ?? answer?.content;
            const reason = relayFailureText(failure, false, error);
            await this.saveResult(job, outcome, reason, reason);
        } else if (outcome === 'completed' && !summary) {
            const reason = 'The delegated request ended without a stored answer.';
            await this.saveResult(job, 'failed', reason, reason);
        } else {
            await this.saveResult(job, outcome, summary, undefined,
                !task && !closed && outcome === 'completed' ? process?.resultFilePath : undefined);
        }
    }

    private async recordTerminal(task: QueuedTask): Promise<void> {
        // A Ralph step never settles a request.
        if (!isTerminalStatus(task.status) || task.type !== 'chat' || getRalphContext(task)) return;
        const requestId = task.payload.relayRequestId;
        if (typeof requestId !== 'string') return;
        for (const workspace of await this.deps.store.getWorkspaces()) {
            if (this.disposed) return;
            try {
                const request = this.deps.jobs.list(workspace.id).find(row => isProjectMessage(row)
                    && !row.child.serverId && row.child.requestId === requestId && matchesChild(row, task));
                if (request) await this.recordRequest(request, task);
            } catch (error) {
                console.error(`[delegated-job-results] Could not record workspace ${workspace.id}:`, error);
            }
        }
    }

    private async saveResult(
        job: DelegatedJob,
        outcome: 'completed' | 'failed' | 'cancelled',
        summary?: string,
        reason?: string,
        resultFilePath?: string,
    ): Promise<void> {
        this.deps.jobs.recordResult(job.parent.workspaceId, job.id, {
            terminalEventId: this.terminalEventId(job), outcome,
            // A cancelled job receives a notice, never a review of partial output.
            summary: outcome === 'cancelled' ? 'The user cancelled the delegated job.'
                : summary || `The delegated job ${outcome}; no result summary was stored.`,
            ...(outcome === 'failed' && reason ? { reason } : {}),
            links: this.links(job, resultFilePath),
        });
        const recorded = this.deps.jobs.list(job.parent.workspaceId).find(row => row.id === job.id);
        if (recorded) await this.deps.onResult?.(recorded);
    }

    private async childProcess(job: DelegatedJob): Promise<AIProcess | undefined> {
        const process = await this.deps.store.getProcess(job.child.processId, job.child.workspaceId);
        // The native store looks up by ID and ignores the optional workspace scope.
        return process?.id === job.child.processId && process.metadata?.workspaceId === job.child.workspaceId
            ? process : undefined;
    }

    private terminalEventId(job: DelegatedJob): string {
        return `request:${job.child.workspaceId}:${job.child.processId}:${job.child.requestId}:terminal`;
    }

    private links(job: DelegatedJob, resultFilePath?: string): string[] {
        return [buildDashboardChatReference(this.deps.jobs.serverIdentity, job.child.workspaceId, job.child.processId),
            ...(resultFilePath ? [resultFilePath.slice(0, 2_000)] : [])];
    }
}

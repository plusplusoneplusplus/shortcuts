/**
 * Completion notices for jobs a WhatsApp/Teams-started turn handed off with
 * `send_message` create mode, or that a mode-prefixed message to a
 * sentinel started directly (`job-handoff.ts`).
 *
 * Platform-neutral: the per-repo notice ledger, terminal-event matching, the
 * notice wording and failure-text rules live here. Each connector registers a
 * {@link JobNoticeTransport} that formats and posts a notice and binds the
 * posted message to the job, so a reply to the notice continues that job.
 *
 * Ledger rules (`messaging-job-notices-native.json` per job workspace, written with
 * `saveMessagingRows`): a terminal turn is recorded as pending before it
 * is sent, so a disconnected connector or a restart only delays it; a send in
 * flight is marked `sending`, and a crash there leaves the notice done (never
 * resent). Each queue task id is noticed at most once.
 */

import { toQueueProcessId, toTaskId, type AIProcess, type ProcessStore, type QueuedTask } from '@plusplusoneplusplus/forge';
import { readAutoCompact } from '../processes/auto-compact';
import type { DelegatedJobStore } from '../delegation/delegated-job-store';
import { getRepoDataPath } from '../paths';
import type { ScheduleQueueEventBus } from '../schedule/schedule-queue-await';
import { onTaskTerminal } from './chat-target';
import { RELAY_ANSWER_TEXT, findRequestFailureText, isTerminalStatus, type RelayTerminalStatus } from './relay-answer';
import {
    chunkEchoMatches, desktopResultLabel, formatAutoCompactionDetail, formatJobNoticeLine, formatTeamsAnswerChunks,
    formatWhatsAppAnswer, formatWhatsAppResultChunks, jobNoticesToKeep, readDesktopResultMarker, readJobNoticeLedger,
    saveMessagingRows, type MessagingPlatform, type MessagingJobOrigin,
} from '@plusplusoneplusplus/coc-native';

/** An inbound connector message that may be the echo of a post CoC sent itself. */
export interface ConnectorEcho {
    connector: MessagingPlatform;
    chatKey: string;
    threadId?: string;
    text: string;
    accountKey?: string;
    isSelf?: boolean;
    workspaceId?: string;
    processId?: string;
}

export type MessagingOriginAuthority = 'ready' | 'wait' | 'suppress';

export function connectorMessagingOrigin(origin: MessagingJobOrigin): MessagingJobOrigin {
    return { connector: origin.connector, chatKey: origin.chatKey,
        ...(origin.threadId ? { threadId: origin.threadId } : {}) };
}

export interface JobNotice {
    operation?: 'compact' | 'result';
    /** Automatic chat compaction (start or outcome), not a user-requested one. */
    auto?: true;
    /** Parent review answer or fixed cancellation notice, already scoped to its receipt. */
    body?: string;
    threadId?: string;
    workspaceId: string;
    processId: string;
    repo: string;
    title: string;
    /** `running` only for an automatic compaction's start notice. */
    status: RelayTerminalStatus | 'running';
    /** Safe failure text (fixed, or a recognized usage-limit reset); failed notices only. */
    detail?: string;
    /** Ephemeral authority recheck before each physical part; never persisted or formatted. */
    beforeSend?: () => Promise<boolean>;
    /** Final synchronous lifecycle gate after asynchronous authority checks. */
    canSend?: () => boolean;
    /** Immutable private desktop result parts and durable before-dispatch evidence. */
    desktopResult?: { chunks: readonly string[]; beforePart: (index: number) => Promise<boolean> };
}

/** `<repo> · <title> · ✅`, plus the failure detail line. Each connector escapes/formats it. */
export function formatJobNotice(notice: JobNotice): { line: string; detail?: string } {
    return {
        line: formatJobNoticeLine(notice.repo, notice.title,
            notice.operation !== 'compact' ? undefined : notice.auto ? 'auto' : 'compact', notice.status),
        ...(notice.detail ? { detail: notice.detail } : {}),
    };
}

export interface JobNoticeTransport {
    readonly platform: MessagingPlatform;
    /** Whether a notice can be posted to `chatKey` now. */
    connected(chatKey: string): boolean;
    /**
     * Post a notice and bind its message to the job. Resolves the message id,
     * or undefined when it was definitely not sent (retried on reconnect).
     * Throws when the outcome is unknown; that notice is never resent.
     */
    post(chatKey: string, notice: JobNotice): Promise<string | undefined>;
}

interface NoticeJob {
    /** A single compaction/result receipt; ordinary jobs notice every turn. */
    taskId?: string;
    processId: string;
    workspaceId: string;
    origin: MessagingJobOrigin;
    createdAt: string;
    /** Queue task ids whose notice was posted or attempted with an unknown outcome. */
    done: string[];
    /** Terminal turns waiting for their connector; an automatic compaction's start uses `<taskId>:start`. */
    pending: Array<{ taskId: string; status: RelayTerminalStatus | 'running' }>;
    /** Automatic compaction triggered by the response at `turnIndex`; `started` once execution began. */
    autoCompact?: { turnIndex: number; started?: true };
    /** Task id of the send in flight. */
    sending?: string;
    noticeIds: string[];
    result?: Pick<JobNotice, 'repo' | 'title' | 'body' | 'status'>;
    resultChunks?: string[];
    resultAttemptedPartCount?: number;
}

const FILE = 'messaging-job-notices-native.json';
const ARCHIVED_FILE = 'messaging-job-notices.json';
const MAX_DONE = 50;

/** Never ends in half an emoji: the ledger could not be read again. */
function cutResult(body: string): string {
    return (body.slice(0, 16_000) as string & { toWellFormed(): string }).toWellFormed();
}
const startKey = (taskId: string) => `${taskId}:start`;

function isAutoCompactionTask(task: QueuedTask): boolean {
    return task.payload?.kind === 'compact' && task.payload.trigger === 'auto';
}

/** What the rest of the server calls, whoever tells the notices. */
export interface JobNoticeCalls {
    restore(): Promise<void>;
    track(job: Parameters<MessagingJobNotices['track']>[0]): void | Promise<void>;
    /** Saved once this is over. */
    queueResult(job: Parameters<MessagingJobNotices['queueResult']>[0]): void | Promise<void>;
    reconcile(): Promise<void>;
}

export class MessagingJobNotices implements JobNoticeCalls {
    private readonly transports = new Map<MessagingPlatform, JobNoticeTransport>();
    private readonly jobs = new Map<string, NoticeJob[]>();
    private readonly active = new Map<NoticeJob, Promise<void>>();
    private readonly rerun = new Set<NoticeJob>();
    /** Automatic compaction admissions still resolving their destination, by task id. */
    private readonly autoAdmissions = new Map<string, Promise<void>>();
    private readonly unsubscribe: () => void;
    private disposed = false;

    constructor(private readonly deps: {
        dataDir: string;
        delegatedJobs?: Pick<DelegatedJobStore, 'list'>;
        store: Pick<ProcessStore, 'getProcess' | 'getWorkspaces'>;
        queue: Pick<ScheduleQueueEventBus, 'on' | 'off'> & { getAll?: () => QueuedTask[] };
        /** The triggering request's own bound origin for an automatic compaction, if any. */
        locateAutoCompactionOrigin?: (proc: AIProcess, turnIndex: number) => Promise<MessagingJobOrigin | undefined>;
        /** Rechecks that origin before each send; `wait` holds notices behind the triggering answer. */
        authorizeAutoCompactionOrigin?: (
            origin: MessagingJobOrigin, owner: { workspaceId: string; processId: string },
        ) => Promise<MessagingOriginAuthority>;
    }) {
        const unsubscribeTerminal = onTaskTerminal(deps.queue, task => {
            void this.onTerminal(task).catch(error =>
                console.error('[job-notices] Could not record a terminal notice:', error));
        });
        if (!deps.locateAutoCompactionOrigin) {
            this.unsubscribe = unsubscribeTerminal;
            return;
        }
        const onAdded = (task: QueuedTask) => {
            if (!isAutoCompactionTask(task) || this.autoAdmissions.has(task.id)) return;
            const work = this.onAutoCompactionAdded(task).catch(error =>
                console.error('[job-notices] Could not track an automatic compaction:', error));
            this.autoAdmissions.set(task.id, work);
            void work.finally(() => { if (this.autoAdmissions.get(task.id) === work) this.autoAdmissions.delete(task.id); });
        };
        const onStarted = (task: QueuedTask) => {
            if (!isAutoCompactionTask(task)) return;
            void this.onAutoCompactionStarted(task).catch(error =>
                console.error('[job-notices] Could not record an automatic compaction start:', error));
        };
        deps.queue.on('taskAdded', onAdded);
        deps.queue.on('taskStarted', onStarted);
        this.unsubscribe = () => {
            unsubscribeTerminal();
            deps.queue.off('taskAdded', onAdded);
            deps.queue.off('taskStarted', onStarted);
        };
    }

    register(transport: JobNoticeTransport): void {
        this.transports.set(transport.platform, transport);
    }

    dispose(): void {
        this.disposed = true;
        this.unsubscribe();
    }

    /** Start tracking a handed-off local job; every terminal turn of it is noticed. */
    track(job: {
        processId: string; workspaceId: string; origin: MessagingJobOrigin; taskId?: string;
        autoCompact?: { turnIndex: number };
    }): void {
        const rows = this.load(job.workspaceId);
        if (rows.some(row => row.processId === job.processId && row.taskId === job.taskId)) return;
        rows.splice(0, rows.length, ...jobNoticesToKeep(rows, Date.now()), {
            processId: job.processId, workspaceId: job.workspaceId, origin: job.origin, ...(job.taskId ? { taskId: job.taskId } : {}),
            ...(job.taskId && job.autoCompact ? { autoCompact: { turnIndex: job.autoCompact.turnIndex } } : {}),
            createdAt: new Date().toISOString(), done: [], pending: [], noticeIds: [],
        });
        this.save(job.workspaceId);
    }

    /**
     * An admitted automatic compaction notices only the origin of the request
     * whose response triggered it, never the selected group or later bindings.
     */
    private async onAutoCompactionAdded(task: QueuedTask): Promise<void> {
        const processId = task.processId ?? task.payload.processId;
        const workspaceId = task.payload.workspaceId ?? task.repoId;
        if (typeof processId !== 'string' || typeof workspaceId !== 'string' || !processId || !workspaceId
            || (task.repoId && task.repoId !== workspaceId)) return;
        const proc = await this.deps.store.getProcess(processId, workspaceId);
        if (!proc || proc.id !== processId || proc.metadata?.workspaceId !== workspaceId) return;
        const turnIndex = readAutoCompact(proc.metadata)?.lastEvaluatedTurnIndex;
        if (turnIndex === undefined) return;
        const origin = await this.deps.locateAutoCompactionOrigin!(proc, turnIndex);
        if (!origin || this.disposed) return;
        this.track({ processId, workspaceId, origin, taskId: task.id, autoCompact: { turnIndex } });
    }

    /** The start notice is recorded once, only while the admitted compaction is current and not yet terminal. */
    private async onAutoCompactionStarted(task: QueuedTask): Promise<void> {
        await this.autoAdmissions.get(task.id);
        const processId = task.processId ?? task.payload.processId;
        const rows = typeof task.repoId === 'string' && task.repoId ? this.load(task.repoId) : [...this.jobs.values()].flat();
        const job = rows.find(row => row.autoCompact && row.taskId === task.id && row.processId === processId);
        if (!job?.autoCompact || job.autoCompact.started || job.done.includes(task.id) || job.sending === task.id
            || job.pending.some(entry => entry.taskId === task.id)) return;
        const proc = await this.deps.store.getProcess(job.processId, job.workspaceId);
        const compaction = proc?.metadata?.compaction;
        if (compaction?.taskId !== task.id || (compaction.state !== 'queued' && compaction.state !== 'running')
            || job.autoCompact.started || job.pending.some(entry => entry.taskId === task.id) || job.done.includes(task.id)) return;
        job.autoCompact.started = true;
        job.pending.push({ taskId: startKey(task.id), status: 'running' });
        try { this.save(job.workspaceId); }
        catch (error) { job.pending.pop(); delete job.autoCompact.started; throw error; }
        await this.drain(job);
    }

    /** Persist a parent result before the delegation ledger acknowledges delivery. */
    queueResult(job: {
        processId: string; workspaceId: string; origin: MessagingJobOrigin; receiptId: string;
        repo: string; title: string; body: string; status: RelayTerminalStatus;
    }): void {
        const rows = this.load(job.workspaceId);
        if (rows.some(row => row.taskId === job.receiptId && row.result)) return;
        rows.push({ processId: job.processId, workspaceId: job.workspaceId, origin: { ...job.origin },
            taskId: job.receiptId, createdAt: new Date().toISOString(), done: [], noticeIds: [],
            pending: [{ taskId: job.receiptId, status: job.status }],
            result: { repo: job.repo, title: job.title, body: cutResult(job.body), status: job.status },
        });
        try { this.save(job.workspaceId); }
        catch (error) { rows.pop(); throw error; }
        void this.reconcile(job.origin.connector).catch(error =>
            console.error('[job-notices] Could not deliver parent result:', error));
    }

    /**
     * Load every workspace's ledger, settle sends a restart interrupted, queue
     * notices for first turns that ended while the server was down, and post
     * what is pending.
     */
    async restore(): Promise<void> {
        for (const workspace of await this.deps.store.getWorkspaces()) {
            const rows = this.load(workspace.id);
            let changed = false;
            for (const job of rows) {
                if (job.sending) {
                    console.error('[job-notices] Notice send outcome unknown after restart; not resending');
                    job.done = [...job.done, job.sending].slice(-MAX_DONE);
                    job.sending = undefined;
                    changed = true;
                }
                if (job.result) continue;
                // Single-receipt rows (compaction) may already carry an automatic start notice.
                if (job.taskId ? job.done.includes(job.taskId) || job.sending === job.taskId
                    || job.pending.some(entry => entry.taskId === job.taskId)
                    : job.done.length || job.pending.length) continue;
                if (job.taskId) {
                    const task = this.deps.queue.getAll?.().find(task => task.id === job.taskId);
                    const process = await this.deps.store.getProcess(job.processId, job.workspaceId);
                    const compact = process?.metadata?.compaction;
                    const status = task?.status ?? (compact?.taskId === job.taskId ? compact.state : undefined);
                    if (isTerminalStatus(status)) {
                        job.pending.push({ taskId: job.taskId, status });
                        changed = true;
                    }
                    continue;
                }
                const process = await this.deps.store.getProcess(job.processId, job.workspaceId);
                const busy = this.deps.queue.getAll?.().some(task => (task.processId ?? toQueueProcessId(task.id)) === job.processId
                    && (task.status === 'queued' || task.status === 'running'));
                if (process && isTerminalStatus(process.status) && !busy) {
                    const taskId = typeof process.metadata?.queueTaskId === 'string' ? process.metadata.queueTaskId : toTaskId(job.processId);
                    job.pending.push({ taskId, status: process.status });
                    changed = true;
                }
            }
            if (changed) this.save(workspace.id);
        }
        await this.reconcile();
    }

    /** Post pending notices (connector reconnected, or after restore). */
    async reconcile(platform?: MessagingPlatform, desktopResultsOnly = false): Promise<void> {
        for (const rows of this.jobs.values()) {
            for (const job of rows) {
                if (job.pending.length && (!platform || job.origin.connector === platform)
                    && (!desktopResultsOnly || ((job.result || job.autoCompact) && job.origin.desktopMirror))) {
                    // Source settlement must recheck an earlier in-flight readiness snapshot.
                    if (desktopResultsOnly) await this.active.get(job);
                    await this.drain(job);
                }
            }
        }
    }

    async isOwnDesktopResultMessage(message: ConnectorEcho): Promise<boolean> {
        if (message.isSelf === false) return false;
        const marker = readDesktopResultMarker(message.connector, message.text);
        if (!marker) return false;
        const { receipt, part, total } = marker;
        try {
            for (const workspace of await this.deps.store.getWorkspaces()) {
                if (message.workspaceId && message.workspaceId !== workspace.id) continue;
                for (const job of this.load(workspace.id)) {
                    const pin = job.origin.desktopMirror;
                    if (!pin || !job.result || !job.taskId
                        || (message.connector === 'teams' ? desktopResultLabel(job.taskId) : job.taskId) !== receipt
                        || pin.workspaceId !== job.workspaceId || pin.processId !== job.processId
                        || (message.processId && message.processId !== job.processId)
                        || job.origin.connector !== message.connector || job.origin.chatKey !== message.chatKey
                        || job.origin.threadId !== message.threadId
                        || (message.accountKey && !pin.bindingId.startsWith(`${message.accountKey}:`))
                        || total !== job.resultChunks?.length || part > (job.resultAttemptedPartCount ?? 0)) continue;
                    if (!chunkEchoMatches(message.connector, job.resultChunks[part - 1], message.text)) continue;
                    if (!message.accountKey || message.isSelf !== true) throw new Error('Result sender is unverified');
                    return true;
                }
            }
            return false;
        } catch {
            console.error('[job-notices] Desktop result echo verification unavailable; admission paused');
            throw new Error('Desktop result sender verification is unavailable. Message admission is paused.');
        }
    }

    private async onTerminal(task: QueuedTask): Promise<void> {
        if (!isTerminalStatus(task.status)) return;
        await this.autoAdmissions.get(task.id);
        const processId = task.processId ?? toQueueProcessId(task.id);
        const rows = typeof task.repoId === 'string' && task.repoId ? this.load(task.repoId) : [...this.jobs.values()].flat();
        const job = rows.find(row => !row.result && row.processId === processId && (row.taskId ? row.taskId === task.id : task.payload?.kind !== 'compact'));
        if (!job || job.done.includes(task.id) || job.sending === task.id
            || job.pending.some(entry => entry.taskId === task.id)) return;
        job.pending.push({ taskId: task.id, status: task.status });
        this.save(job.workspaceId);
        await this.drain(job);
    }

    private drain(job: NoticeJob): Promise<void> {
        if (this.disposed) return Promise.resolve();
        const existing = this.active.get(job);
        if (existing) {
            this.rerun.add(job);
            return existing;
        }
        const work = this.runDrain(job).finally(() => this.active.delete(job));
        this.active.set(job, work);
        return work;
    }

    private async runDrain(job: NoticeJob): Promise<void> {
        do {
            this.rerun.delete(job);
            while (job.pending.length) {
                const transport = this.transports.get(job.origin.connector);
                if (!transport?.connected(job.origin.chatKey)) return;
                const entry = job.pending[0];
                if (entry.status === 'running' && job.pending.some(other => other.taskId === job.taskId)) {
                    // An unsent start notice is stale once the outcome is known; the outcome alone is accurate.
                    job.pending.shift();
                    job.done = [...job.done, entry.taskId].slice(-MAX_DONE);
                    this.save(job.workspaceId);
                    continue;
                }
                const notice = await this.buildNotice(job, entry.status);
                const policy = await this.directNoticePolicy(job, entry.taskId);
                if (this.disposed || policy === 'wait') return;
                const authority = policy === 'suppress' ? 'ready' : await this.desktopAuthority(job);
                if (this.disposed || authority === 'wait') return;
                if (policy === 'suppress' || authority === 'suppress') {
                    const done = job.done;
                    job.pending.shift();
                    job.done = [...done, entry.taskId].slice(-MAX_DONE);
                    try { this.save(job.workspaceId); }
                    catch (error) { job.pending.unshift(entry); job.done = done; throw error; }
                    if (authority === 'suppress') {
                        console.error(job.autoCompact
                            ? '[job-notices] Automatic compaction destination is no longer bound; notice suppressed'
                            : '[job-notices] Captured desktop destination authority unavailable; notice suppressed');
                    }
                    continue;
                }
                if (job.origin.desktopMirror || job.autoCompact) {
                    notice.beforeSend = async () => !this.disposed
                        && await this.desktopAuthority(job) === 'ready' && !this.disposed;
                    if (job.result) {
                        if (!job.resultChunks) {
                            const { line } = formatJobNotice(notice);
                            job.resultChunks = job.origin.connector === 'teams'
                                ? formatTeamsAnswerChunks(notice.body!, desktopResultLabel(entry.taskId),
                                    `Desktop result · Receipt ${entry.taskId} · ${line}`)
                                : formatWhatsAppResultChunks(`${line}\n\n${formatWhatsAppAnswer(notice.body!)}`, entry.taskId);
                            try { this.save(job.workspaceId); }
                            catch { job.resultChunks = undefined; throw new Error('Desktop result preparation storage unavailable'); }
                        }
                        notice.desktopResult = {
                            chunks: [...job.resultChunks],
                            beforePart: async index => {
                                if (!Number.isInteger(index) || index < 0 || index >= job.resultChunks!.length
                                    || !await notice.beforeSend!()) return false;
                                const previous = job.resultAttemptedPartCount;
                                job.resultAttemptedPartCount = Math.max(previous ?? 0, index + 1);
                                try { this.save(job.workspaceId); }
                                catch {
                                    job.resultAttemptedPartCount = previous;
                                    console.error('[job-notices] Desktop result attempt storage unavailable; delivery paused');
                                    return false;
                                }
                                return true;
                            },
                        };
                    }
                }
                job.pending.shift();
                job.sending = entry.taskId;
                this.save(job.workspaceId);
                let messageId: string | undefined;
                let unknown = false;
                try {
                    messageId = await transport.post(job.origin.chatKey, notice);
                } catch (error) {
                    unknown = true;
                    console.error(`[job-notices] ${job.origin.connector} notice outcome unknown; not resending:`,
                        error instanceof Error ? error.name : 'unknown error');
                }
                if (this.disposed) return;
                job.sending = undefined;
                if (!messageId && !unknown) {
                    job.pending.unshift(entry);
                    this.save(job.workspaceId);
                    return;
                }
                job.done = [...job.done, entry.taskId].slice(-MAX_DONE);
                if (messageId) job.noticeIds = [...job.noticeIds, messageId].slice(-MAX_DONE);
                this.save(job.workspaceId);
            }
        } while (!this.disposed && this.rerun.has(job));
    }

    private async desktopAuthority(job: NoticeJob): Promise<MessagingOriginAuthority> {
        const pin = job.origin.desktopMirror;
        if (job.autoCompact) {
            // The conversation owns these notices; the captured origin must still be its bound destination.
            try {
                return await this.deps.authorizeAutoCompactionOrigin?.(job.origin,
                    { workspaceId: job.workspaceId, processId: job.processId }) ?? 'suppress';
            } catch {
                console.error('[job-notices] Automatic compaction destination verification unavailable; delivery paused');
                return 'wait';
            }
        }
        // Desktop-mirror origins came from the removed Sentinel mirror; stored ones never send.
        return pin ? 'suppress' : 'ready';
    }

    /** Only the original ordinary turn shares the parent's result; later child turns keep their notices. */
    private async directNoticePolicy(job: NoticeJob, taskId: string): Promise<'send' | 'wait' | 'suppress'> {
        if (!this.deps.delegatedJobs || job.result || job.taskId || taskId !== toTaskId(job.processId)) return 'send';
        for (const workspace of await this.deps.store.getWorkspaces()) {
            const delegation = this.deps.delegatedJobs.list(workspace.id).find(row =>
                !row.child.serverId && !row.child.sessionId && !row.child.requestId
                && row.child.workspaceId === job.workspaceId && row.child.processId === job.processId
                && row.messagingOrigin?.connector === job.origin.connector
                && row.messagingOrigin.chatKey === job.origin.chatKey
                && row.messagingOrigin.threadId === job.origin.threadId);
            if (!delegation) continue;
            const delivery = delegation.terminal?.delivery;
            if (delivery?.state === 'failed') return 'send';
            if (delivery?.state === 'queued' || delivery?.state === 'delivered') {
                // Durable outbox coverage, including the crash window before ledger acknowledgement.
                if (this.load(workspace.id).some(row => row.result && row.taskId === delivery.receiptId
                    && row.processId === delegation.parent.processId
                    && row.origin.connector === job.origin.connector && row.origin.chatKey === job.origin.chatKey
                    && row.origin.threadId === job.origin.threadId)) return 'suppress';
                if (delivery.state === 'delivered') return 'send';
            }
            return 'wait';
        }
        return 'send';
    }

    private async buildNotice(job: NoticeJob, status: JobNotice['status']): Promise<JobNotice> {
        if (job.result) return { ...job.result, operation: 'result',
            workspaceId: job.workspaceId, processId: job.processId, threadId: job.origin.threadId };
        const process = await this.deps.store.getProcess(job.processId, job.workspaceId);
        const workspace = (await this.deps.store.getWorkspaces()).find(ws => ws.id === job.workspaceId);
        if (job.autoCompact) {
            return {
                workspaceId: job.workspaceId, processId: job.processId, operation: 'compact', auto: true,
                repo: workspace?.name ?? job.workspaceId,
                title: process?.title ?? process?.customTitle ?? job.processId.slice(0, 8),
                status, detail: autoCompactionDetail(job, status, process),
            };
        }
        if (status === 'running') throw new Error('Only automatic compaction records a start notice');
        const turns = process?.conversationTurns ?? [];
        const lastUser = turns.map(turn => turn.role).lastIndexOf('user');
        return {
            workspaceId: job.workspaceId,
            processId: job.processId,
            repo: workspace?.name ?? job.workspaceId,
            title: process?.title ?? process?.customTitle ?? job.processId.slice(0, 8),
            status,
            ...(job.taskId ? { operation: 'compact' as const, threadId: job.origin.threadId,
                detail: status === 'completed' ? 'Context compacted.' : status === 'cancelled' ? 'Queued compaction cancelled.' : 'Compaction failed. Later messages can continue.' } : {}),
            ...(!job.taskId && status === 'failed' ? {
                detail: process
                    ? findRequestFailureText(turns, lastUser, process.status === 'failed' ? process.error : undefined)
                    : RELAY_ANSWER_TEXT.failed,
            } : {}),
        };
    }

    private load(workspaceId: string): NoticeJob[] {
        const existing = this.jobs.get(workspaceId);
        if (existing) return existing;
        const file = (name: string) => getRepoDataPath(this.deps.dataDir, workspaceId, name);
        const rows = readJobNoticeLedger<NoticeJob>(file(FILE), file(ARCHIVED_FILE), workspaceId);
        this.jobs.set(workspaceId, rows);
        return rows;
    }

    private save(workspaceId: string): void {
        saveMessagingRows(getRepoDataPath(this.deps.dataDir, workspaceId, FILE), this.load(workspaceId));
    }
}

/** What the process records of the automatic compaction `job` tracks. */
function autoCompactionDetail(job: NoticeJob, status: JobNotice['status'], process: AIProcess | undefined): string {
    const compaction = process?.metadata?.compaction?.taskId === job.taskId ? process?.metadata?.compaction : undefined;
    const state = readAutoCompact(process?.metadata);
    const result = state?.lastResult?.turnIndex === job.autoCompact?.turnIndex ? state?.lastResult : undefined;
    return formatAutoCompactionDetail({
        status, started: !!job.autoCompact?.started, outcome: result?.outcome, paused: state?.paused?.reason === 'failures',
        messagesRemoved: compaction?.messagesRemoved, tokensRemoved: compaction?.tokensRemoved,
    });
}

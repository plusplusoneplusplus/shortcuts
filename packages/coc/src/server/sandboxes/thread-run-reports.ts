/**
 * Hands a project thread's finished run back to the chat that started it
 * (usually the project's orchestrator), so that chat can tell the user.
 *
 * - A completed or failed run goes into the parent chat as a message carrying
 *   fixed instructions and the result JSON, which the dashboard shows as a
 *   "Result from ‹thread›" row.
 * - With batching on (`chat.threadResultBatching`), a result steers into the
 *   parent's running turn when that turn is itself about thread results.
 *   Otherwise it is held in memory (the report pass retries it) and posted
 *   with the other held results as ONE message, so the chat writes one reply:
 *   at once for a failed run or a thread waiting on the user's answer, or when
 *   no other thread of that chat is running,
 *   else after a quiet window, never later than the max wait, and never while
 *   the chat answers the user or the user wrote in the last minute.
 * - While the parent waits for its provider's usage limit to end, every
 *   result is held (a turn now would fail at once and add the same error). The
 *   held results post together once the wait ends: into the retry turn, or into
 *   the turn the user starts by writing or switching provider. Held results
 *   live only in memory: after a restart the report pass offers them again.
 * - A thread's pull request opening, merging or closing goes in the same way
 *   (outcome `running`), so the user hears about a PR while the thread still
 *   works on it. A finished run's own result replaces a held PR event of the
 *   same thread (it lists the same PRs), and PRs the chat already heard about
 *   are marked `known` so it does not announce them twice.
 * - A thread waiting out a usage limit, a cancelled run, or a parent the user
 *   stopped gets a display-only notice: it never wakes or resumes the parent.
 * - The receipt is a hash of the exact parent, thread and run, so a retry
 *   after a crash or restart finds the earlier delivery instead of adding one.
 * - Links are built here from the thread's owning server identity; nothing in
 *   the thread's output decides where the result goes.
 */

import { createHash } from 'node:crypto';
import type { AIProcess, ProcessStore } from '@plusplusoneplusplus/forge';
import { readUsageLimitRetryState, usageLimitWaitAt, buildCanvasReference, buildDashboardChatReference, isThreadResultReceipt, THREAD_RESULT_INSTRUCTIONS, THREAD_RESULT_PREFIX, THREAD_RESULT_RECEIPT_PREFIX, THREAD_RESULTS_INSTRUCTIONS, type ThreadResultBatch, type ThreadResultReport } from '@plusplusoneplusplus/coc-native';
import {
    emitDeliveryEvents,
    ReviewDeliveryRejectedError,
    ReviewParentStoppedError,
    type ProcessMessageDeliveryService,
} from '../processes/process-message-delivery-service';
import type { ThreadRunReport, ThreadRunReportOutcome } from './remote-project-chats';

export { threadRunSummary } from './thread-final-reply';

/**
 * A result stays in the parent chat's context for good (an orchestrator gets
 * one per thread run), so the summary is capped; the rest stays in the thread,
 * which the result links to.
 */
export const MAX_THREAD_RESULT_SUMMARY = 4_000;
export const THREAD_RESULT_SUMMARY_CUT = '\n…[cut: the rest of this report is in the thread]';
const MAX_NOTICE_SUMMARY = 1_000;
const LIMIT_PROVIDER_LABELS: Record<string, string> = { codex: 'Codex', claude: 'Claude', copilot: 'Copilot' };

export function threadRunReceipt(report: ThreadRunReport): string {
    const { link } = report;
    const identity = [report.projectId, report.parentProcessId, link.id, link.serverId, link.sandboxId,
        link.workspaceId, link.processId ?? null, report.key];
    return `${THREAD_RESULT_RECEIPT_PREFIX}${createHash('sha256').update(JSON.stringify(identity)).digest('hex')}`;
}

/** The thread's chat link, when its owning server identity is known. */
function threadLink(report: ThreadRunReport): string | undefined {
    if (!report.serverIdentity || !report.link.processId) return undefined;
    try {
        return buildDashboardChatReference(report.serverIdentity, report.link.workspaceId, report.link.processId);
    } catch {
        return undefined;
    }
}

export function buildThreadResult(report: ThreadRunReport): ThreadResultReport {
    const { link } = report;
    const chatLink = threadLink(report);
    const prs = link.pullRequests ?? [];
    const recordLinks: string[] = [];
    const bounded = report.summary.length > MAX_THREAD_RESULT_SUMMARY
        ? `${report.summary.slice(0, MAX_THREAD_RESULT_SUMMARY).trimEnd()}${THREAD_RESULT_SUMMARY_CUT}`
        : report.summary;
    const summary = bounded.replace(
        /\b(canvas|artifact):\/\/([a-z0-9][a-z0-9-]{0,127})(?=$|[\s<>"'`*\[\](),.!;:])/gi,
        (marker, scheme: string, canvasId: string) => {
            if (!report.serverIdentity || !link.processId) return marker;
            const href = buildCanvasReference({
                canvasId, artifact: scheme.toLowerCase() === 'artifact',
                owner: { serverIdentity: report.serverIdentity, workspaceId: link.workspaceId, processId: link.processId },
            });
            recordLinks.push(href);
            return href;
        },
    );
    return {
        title: link.title,
        initial: report.initial ?? true,
        outcome: report.outcome,
        summary,
        ...(report.reason ? { reason: report.reason.slice(0, 2_000) } : {}),
        ...(report.askBatchId ? { askBatchId: report.askBatchId } : {}),
        thread: {
            ...(report.serverIdentity ? { serverIdentity: report.serverIdentity } : {}),
            workspaceId: link.workspaceId,
            ...(link.processId ? { processId: link.processId } : {}),
            threadId: link.id,
            ...(link.serverLabel ? { server: link.serverLabel } : {}),
        },
        ...(link.branch ? { branch: link.branch } : {}),
        ...(prs.length ? {
            pullRequests: prs.map(pr => ({
                name: pr.name, url: pr.url, ...(pr.state ? { state: pr.state } : {}),
                ...(isKnownPullRequest(pr, report.knownPullRequests) ? { known: true } : {}),
            })),
        } : {}),
        links: [...(chatLink ? [chatLink] : []), ...prs.map(pr => pr.url), ...new Set(recordLinks)].slice(0, 20),
    };
}

/** True when the parent chat was already told about this PR in this state. */
function isKnownPullRequest(pr: { url: string; state?: string }, known: ThreadRunReport['knownPullRequests']): boolean {
    return !!known?.some(item => item.url === pr.url && (item.state ?? 'open') === (pr.state ?? 'open'));
}

/** The parent chat's turn: fixed instructions, then the result JSON. */
export function threadResultContent(result: ThreadResultReport): string {
    return `${THREAD_RESULT_INSTRUCTIONS}\n\n${THREAD_RESULT_PREFIX}\n${JSON.stringify(result)}`;
}

const OUTCOME_WORDS: Record<ThreadResultReport['outcome'], string> = {
    completed: 'finished',
    failed: 'failed',
    cancelled: 'was cancelled',
    waiting: 'is waiting for your answer',
    running: 'has a pull request update',
};

/** Display-only text for a cancelled run or a stopped parent. */
export function threadResultNotice(result: ThreadResultReport): string {
    const lines = [`Thread ${JSON.stringify(result.title)} ${OUTCOME_WORDS[result.outcome]}.`];
    if (result.outcome !== 'cancelled') {
        const summary = (result.reason ?? result.summary).trim();
        if (summary) lines.push(summary.length > MAX_NOTICE_SUMMARY ? `${summary.slice(0, MAX_NOTICE_SUMMARY)}…` : summary);
    }
    for (const pr of result.pullRequests ?? []) lines.push(`Pull request (${pr.name}): ${pr.url}`);
    const chatLink = result.links.find(link => link.startsWith('#'));
    if (chatLink) lines.push(`[Open the thread](${chatLink})`);
    return lines.join('\n\n');
}

/** How finished thread runs are batched into one parent turn (`chat.threadResultBatching`). */
export interface ThreadResultBatching {
    enabled: boolean;
    /** Post once no new result arrived for this long, while other threads still run. */
    windowMs: number;
    /** Post at the latest this long after the first held result. */
    maxWaitMs: number;
    /** Hold while the user wrote in the chat this recently. */
    quietMs: number;
}

export const DEFAULT_THREAD_RESULT_BATCHING: ThreadResultBatching = {
    enabled: true, windowMs: 30_000, maxWaitMs: 180_000, quietMs: 60_000,
};

export interface ThreadRunReporterDeps {
    store: Pick<ProcessStore, 'getProcess'> & Parameters<typeof emitDeliveryEvents>[0];
    delivery: Pick<ProcessMessageDeliveryService, 'deliverOnce' | 'deliverNoticeOnce'>;
    /** Starts a buffered message when the parent chat is idle. */
    recoverPendingMessages?: (workspaceId: string, processId: string) => Promise<void>;
    /** Live batching settings; without it every result is its own turn. */
    batching?: () => ThreadResultBatching;
    /** The parent chat's active (running or queued) queue task, if any. */
    activeTask?: (processId: string) => { status: string; relayRequestId?: string } | undefined;
    now?: () => number;
}

/**
 * Hands each finished thread run to the chat that started it. `endPass` runs
 * after every report pass with the parents that still have running threads,
 * and posts the batches that are ready.
 */
export interface ThreadRunReporter {
    (report: ThreadRunReport): Promise<ThreadRunReportOutcome>;
    endPass(runningParents: ReadonlySet<string>): Promise<void>;
    discardHeld(projectId: string, parentProcessId: string, threadId: string, preserveTerminalPrEvents: boolean): void;
}

/** Key of a parent chat in `endPass`'s running set. */
export function threadParentKey(projectId: string, parentProcessId: string): string {
    return `${projectId}\u0000${parentProcessId}`;
}

interface HeldResult { receipt: string; result: ThreadResultReport; at: number }
interface HeldBatch {
    projectId: string; parentProcessId: string; items: Map<string, HeldResult>; firstAt: number; lastAt: number;
    /** Some result arrived while the parent waited for a usage limit. */
    heldForLimit?: boolean;
}

/** True while the chat waits for its provider's usage limit to end and CoC retries it. */
function waitsForUsageLimit(parent: AIProcess): boolean {
    return !!usageLimitWaitAt(parent.status, readUsageLimitRetryState(parent.metadata as Record<string, unknown> | undefined));
}

/** The receipt of several results posted together: stable for the same set. */
export function threadBatchReceipt(receipts: string[]): string {
    const digest = createHash('sha256').update(JSON.stringify([...receipts].sort())).digest('hex');
    return `${THREAD_RESULT_RECEIPT_PREFIX}${digest}`;
}

/** One message for several results: the plural rules, then one JSON object listing them. */
export function threadResultsContent(items: Array<{ receipt: string; result: ThreadResultReport }>): string {
    const titles = items.map(item => item.result.title);
    const batch: ThreadResultBatch = {
        title: titles.length > 2 ? `${titles.slice(0, -1).join(', ')} and ${titles.at(-1)}` : titles.join(' and '),
        summary: items.map(({ result }) => `${result.title}: ${OUTCOME_WORDS[result.outcome]}`).join('\n'),
        results: items.map(({ receipt, result }) => ({ ...result, receipt })),
    };
    return `${THREAD_RESULTS_INSTRUCTIONS}\n\n${THREAD_RESULT_PREFIX}\n${JSON.stringify(batch)}`;
}

/** A newer PR event or the run's own result lists the thread's PRs itself: its held PR events would only repeat them. */
function dropHeldPullRequestEvents(batch: HeldBatch, threadId: string): void {
    for (const [receipt, item] of batch.items) {
        if (item.result.outcome === 'running' && item.result.thread.threadId === threadId) batch.items.delete(receipt);
    }
}

function isThreadResultTask(task: { relayRequestId?: string } | undefined): boolean {
    return isThreadResultReceipt(task?.relayRequestId);
}

/** The user typed in the chat within `quietMs` (relayed and server turns don't count). */
function userActive(parent: AIProcess, now: number, quietMs: number): boolean {
    const turns = parent.conversationTurns ?? [];
    for (let i = turns.length - 1; i >= 0; i--) {
        const turn = turns[i];
        if (turn.role !== 'user' || turn.turnSource || turn.relayRequestId) continue;
        return now - new Date(turn.timestamp).getTime() < quietMs;
    }
    return false;
}

/** True when a result's receipt is already in the chat (alone, steered, queued or inside a batch). */
function alreadyDelivered(parent: AIProcess, receipt: string): boolean {
    const seen = (message: { relayRequestId?: string; content?: string }) =>
        message.relayRequestId === receipt || !!message.content?.includes(receipt);
    return (parent.conversationTurns ?? []).some(turn => turn.role === 'user' && seen(turn))
        || (parent.pendingMessages ?? []).some(seen);
}

export function createThreadRunReporter(deps: ThreadRunReporterDeps): ThreadRunReporter {
    const now = deps.now ?? Date.now;
    const held = new Map<string, HeldBatch>();
    /** Receipts posted inside a batch, until their next report marks them reported. */
    const posted = new Set<string>();

    const notice = async (report: ThreadRunReport, result: ThreadResultReport, receiptId: string): Promise<ThreadRunReportOutcome> => {
        const retry = report.usageLimitRetry;
        const provider = retry?.provider;
        const label = provider ? (LIMIT_PROVIDER_LABELS[provider] ?? provider) : '';
        // Persist an explicit UTC date, never the hosting machine's local clock.
        const chatLink = result.links.find(link => link.startsWith('#'));
        const content = retry ? [
            `Thread ${JSON.stringify(result.title)} hit its ${label ? `${label} ` : ''}usage limit and retries on ${new Date(retry.firesAt).toUTCString()}.`,
            ...(chatLink ? [`[Open the thread](${chatLink})`] : []),
        ].join('\n\n') : threadResultNotice(result);
        const state = await deps.delivery.deliverNoticeOnce(report.projectId, report.parentProcessId, `${receiptId}-notice`,
            content);
        return state === 'delivered' ? { state: 'reported' } : { state: 'wait', reason: 'The chat is busy; the notice waits until it is idle.' };
    };

    const deliver = async (projectId: string, parentProcessId: string, receiptId: string, content: string, steer: boolean) => {
        const delivered = await deps.delivery.deliverOnce(projectId, parentProcessId, receiptId,
            { content, displayContent: content, ...(steer ? { steer: true } : {}) });
        emitDeliveryEvents(deps.store, parentProcessId, delivered.events);
        if (delivered.path === 'buffered') await deps.recoverPendingMessages?.(projectId, parentProcessId);
    };

    const flush = async (batch: HeldBatch): Promise<void> => {
        const items = [...batch.items.values()];
        held.delete(threadParentKey(batch.projectId, batch.parentProcessId));
        const task = deps.activeTask?.(batch.parentProcessId);
        // After a usage-limit wait the results join the turn that ended it.
        const steer = isThreadResultTask(task) || (!!batch.heldForLimit && !!task);
        try {
            if (items.length === 1) {
                await deliver(batch.projectId, batch.parentProcessId, items[0].receipt, threadResultContent(items[0].result), steer);
            } else {
                await deliver(batch.projectId, batch.parentProcessId, threadBatchReceipt(items.map(item => item.receipt)),
                    threadResultsContent(items), steer);
            }
            for (const item of items) posted.add(item.receipt);
        } catch (error) {
            // Not posted: the next report pass offers these runs again.
            if (!(error instanceof ReviewDeliveryRejectedError)) throw error;
        }
    };

    const ready = async (batch: HeldBatch, othersRunning: boolean, settings: ThreadResultBatching): Promise<boolean> => {
        const at = now();
        const parent = await deps.store.getProcess(batch.parentProcessId, batch.projectId);
        if (!parent) return true; // Delivery reports the problem.
        if (waitsForUsageLimit(parent)) return false;
        if (batch.heldForLimit || !settings.enabled) return true;
        // Needs the user: never held behind other threads.
        if ([...batch.items.values()].some(item => item.result.outcome === 'failed' || item.result.outcome === 'waiting')) return true;
        if (at - batch.firstAt >= settings.maxWaitMs) return true;
        const task = deps.activeTask?.(batch.parentProcessId);
        if (task && !isThreadResultTask(task)) return false; // Answering the user: don't interrupt.
        if (userActive(parent, at, settings.quietMs)) return false;
        return !othersRunning || at - batch.lastAt >= settings.windowMs;
    };

    const reporter = (async (report: ThreadRunReport): Promise<ThreadRunReportOutcome> => {
        const parent = await deps.store.getProcess(report.parentProcessId, report.projectId);
        // The parent must still be the same chat in the same project: results never cross projects.
        if (!parent || parent.id !== report.parentProcessId || parent.archived
            || parent.metadata?.workspaceId !== report.projectId) {
            return { state: 'failed', reason: 'The chat that started this thread is gone or archived.' };
        }
        const result = buildThreadResult(report);
        const receiptId = threadRunReceipt(report);
        try {
            if (report.usageLimitRetry || report.outcome === 'cancelled') return await notice(report, result, receiptId);
            const settings = deps.batching?.();
            if (posted.delete(receiptId) || (settings?.enabled && alreadyDelivered(parent, receiptId))) return { state: 'reported' };
            // A stopped parent is never resumed by a result: show it instead.
            if (parent.status === 'cancelled' || parent.status === 'cancelling') throw new ReviewParentStoppedError('Review parent has been stopped');
            const task = deps.activeTask?.(report.parentProcessId);
            const waiting = waitsForUsageLimit(parent);
            if (!waiting && (!settings?.enabled || isThreadResultTask(task))) {
                const heldKey = threadParentKey(report.projectId, report.parentProcessId);
                const heldBatch = held.get(heldKey);
                if (heldBatch) {
                    dropHeldPullRequestEvents(heldBatch, report.link.id);
                    if (heldBatch.items.size === 0) held.delete(heldKey);
                }
                // Already replying about thread results: this one joins that reply.
                await deliver(report.projectId, report.parentProcessId, receiptId, threadResultContent(result), !!settings?.enabled);
                return { state: 'reported' };
            }
            const key = threadParentKey(report.projectId, report.parentProcessId);
            const at = now();
            const batch: HeldBatch = held.get(key) ?? { projectId: report.projectId, parentProcessId: report.parentProcessId, items: new Map(), firstAt: at, lastAt: at };
            if (!batch.items.has(receiptId)) {
                // The newest PR event, or the run's own result, supersedes the thread's held PR events.
                dropHeldPullRequestEvents(batch, report.link.id);
                batch.items.set(receiptId, { receipt: receiptId, result, at });
                batch.lastAt = at;
            }
            if (waiting) batch.heldForLimit = true;
            held.set(key, batch);
            return { state: 'wait', reason: 'Held to post with other thread results.' };
        } catch (error) {
            if (!(error instanceof ReviewDeliveryRejectedError)) throw error;
            if (error instanceof ReviewParentStoppedError) return notice(report, result, receiptId);
            return { state: 'failed', reason: error.message };
        }
    }) as ThreadRunReporter;

    reporter.endPass = async runningParents => {
        const settings = deps.batching?.() ?? DEFAULT_THREAD_RESULT_BATCHING;
        for (const [key, batch] of [...held]) {
            if (await ready(batch, runningParents.has(key), settings)) await flush(batch);
        }
    };
    reporter.discardHeld = (projectId, parentProcessId, threadId, preserveTerminalPrEvents) => {
        const key = threadParentKey(projectId, parentProcessId);
        const batch = held.get(key);
        if (!batch) return;
        for (const [receipt, item] of batch.items) {
            if (item.result.thread.threadId !== threadId) continue;
            if (preserveTerminalPrEvents && item.result.outcome === 'running'
                && item.result.pullRequests?.some(pr => !pr.known && (pr.state === 'merged' || pr.state === 'closed'))) continue;
            batch.items.delete(receipt);
        }
        if (batch.items.size === 0) held.delete(key);
    };
    return reporter;
}

/**
 * Hands a project thread's finished run back to the chat that started it
 * (usually the project's orchestrator), so that chat can tell the user. What
 * that chat reads, when results are held and posted together, and their
 * receipts are native (coc-native's `rust/core/src/sandboxes/run_reports.rs`,
 * which has the rules); this side reads the chat and delivers. With
 * `COC_STORE_OWNER_CHAT_DELIVERY=server` `coc-server` does all of that
 * (`rust/server/src/thread_results.rs`), and this only passes the runs on.
 */

import type { AIProcess, ProcessStore } from '@plusplusoneplusplus/forge';
import { internalChannel, readUsageLimitRetryState, runSandboxOpSync, storeOwner, usageLimitWaitAt, THREAD_RESULT_RECEIPT_PREFIX, ThreadRunReports, type StoreOwner, type ThreadResultReport } from '@plusplusoneplusplus/coc-native';
import {
    emitDeliveryEvents,
    ReviewDeliveryRejectedError,
    ReviewParentStoppedError,
    type ProcessMessageDeliveryService,
} from '../processes/process-message-delivery-service';
import type { ThreadRunReport, ThreadRunReportOutcome } from './remote-project-chats';

export { threadRunSummary } from './thread-final-reply';

export function threadRunReceipt(report: ThreadRunReport): string {
    return runSandboxOpSync('reports.receipt', report);
}

/** What the parent chat reads about the run. */
export function buildThreadResult(report: ThreadRunReport): ThreadResultReport {
    return runSandboxOpSync('reports.result', report);
}

/** The parent chat's turn: fixed instructions, then the result JSON. */
export function threadResultContent(result: ThreadResultReport): string {
    return runSandboxOpSync('reports.content', result);
}

/** The receipt of several results posted together: stable for the same set. */
export function threadBatchReceipt(receipts: string[]): string {
    return runSandboxOpSync('reports.batchReceipt', receipts);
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
}

/** Key of a parent chat in `endPass`'s running set. */
export function threadParentKey(projectId: string, parentProcessId: string): string {
    return `${projectId}\u0000${parentProcessId}`;
}

/** The chat as the native reporter reads it. */
function parentView(parent: AIProcess) {
    // Only messages that carry a receipt matter; their text can be long.
    const receipts = (content: string | undefined) => content?.includes(THREAD_RESULT_RECEIPT_PREFIX) ? content : undefined;
    return {
        id: parent.id,
        status: parent.status,
        archived: parent.archived,
        workspaceId: parent.metadata?.workspaceId,
        waitsForLimit: !!usageLimitWaitAt(parent.status, readUsageLimitRetryState(parent.metadata as Record<string, unknown> | undefined)),
        userTurns: (parent.conversationTurns ?? []).filter(turn => turn.role === 'user').map(turn => ({
            at: new Date(turn.timestamp).getTime(),
            turnSource: turn.turnSource,
            relayRequestId: turn.relayRequestId,
            content: receipts(turn.content),
        })),
        pendingMessages: (parent.pendingMessages ?? []).map(message => ({
            relayRequestId: message.relayRequestId, content: receipts(message.content),
        })),
    };
}

/** How the chat took a delivery; one it refused is an answer, not a failure. */
async function taken(deliver: () => Promise<string>): Promise<{ state: string; reason?: string }> {
    try {
        return { state: await deliver() };
    } catch (error) {
        if (!(error instanceof ReviewDeliveryRejectedError)) throw error;
        return { state: error instanceof ReviewParentStoppedError ? 'stopped' : 'rejected', reason: error.message };
    }
}

export function createThreadRunReporter(deps: ThreadRunReporterDeps, owner: StoreOwner = storeOwner('chat_delivery')): ThreadRunReporter {
    const reports = owner === 'server' ? frontReports : ownReports(deps);
    const reporter = ((report: ThreadRunReport) => reports.report(report, { batching: deps.batching?.() })) as ThreadRunReporter;
    reporter.endPass = runningParents => reports.endPass({
        batching: deps.batching?.() ?? DEFAULT_THREAD_RESULT_BATCHING,
        running: [...runningParents].map(key => key.split('\u0000')),
    });
    return reporter;
}

interface Reports {
    report(report: ThreadRunReport, settings: { batching?: ThreadResultBatching }): Promise<ThreadRunReportOutcome>;
    endPass(settings: { batching: ThreadResultBatching; running: string[][] }): Promise<void>;
}

/** `coc-server`'s; both parts go as JSON text, since a receipt depends on the order of the fields. */
const frontReports: Reports = {
    report: (report, settings) => internalChannel().call('chat_delivery', 'thread-result',
        { report: JSON.stringify(report), settings: JSON.stringify(settings) }),
    endPass: settings => internalChannel().call('chat_delivery', 'thread-results-end', { settings: JSON.stringify(settings) }),
};

function ownReports(deps: ThreadRunReporterDeps): Reports {
    const now = deps.now ?? Date.now;
    const reports = new ThreadRunReports({
        parent: async (projectId: string, processId: string) => {
            const parent = await deps.store.getProcess(processId, projectId);
            return parent && parentView(parent);
        },
        activeTask: (processId: string) => deps.activeTask?.(processId),
        notice: (projectId: string, processId: string, receipt: string, content: string) =>
            taken(() => deps.delivery.deliverNoticeOnce(projectId, processId, receipt, content)),
        deliver: (projectId: string, processId: string, receipt: string, content: string, steer: boolean) => taken(async () => {
            const delivered = await deps.delivery.deliverOnce(projectId, processId, receipt,
                { content, displayContent: content, ...(steer ? { steer: true } : {}) });
            emitDeliveryEvents(deps.store, processId, delivered.events);
            if (delivered.path === 'buffered') await deps.recoverPendingMessages?.(projectId, processId);
            return 'delivered';
        }),
    });
    return {
        report: (report, settings) => reports.report<ThreadRunReportOutcome>(report, { nowMs: now(), ...settings }),
        endPass: settings => reports.endPass({ nowMs: now(), ...settings }),
    };
}

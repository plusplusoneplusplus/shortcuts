/**
 * Hands a project thread's finished run back to the chat that started it
 * (usually the project's orchestrator), so that chat can tell the user.
 *
 * - A completed or failed run is queued into the parent chat as a new turn
 *   (`deliverOnce`, never steered) carrying fixed instructions and the result
 *   JSON, which the dashboard shows as a "Result from ‹thread›" row.
 * - A cancelled run, or a parent the user stopped, gets a display-only notice
 *   instead: it never wakes or resumes the parent.
 * - The receipt is a hash of the exact parent, thread and run, so a retry
 *   after a crash or restart finds the earlier delivery instead of adding one.
 * - Links are built here from the thread's owning server identity; nothing in
 *   the thread's output decides where the result goes.
 */

import { createHash } from 'node:crypto';
import type { AIProcess, ProcessStore } from '@plusplusoneplusplus/forge';
import {
    buildDashboardChatReference,
    THREAD_RESULT_INSTRUCTIONS,
    THREAD_RESULT_PREFIX,
    THREAD_RESULT_RECEIPT_PREFIX,
    type ThreadResultReport,
} from '@plusplusoneplusplus/coc-client';
import {
    emitDeliveryEvents,
    ReviewDeliveryRejectedError,
    ReviewParentStoppedError,
    type ProcessMessageDeliveryService,
} from '../processes/process-message-delivery-service';
import type { ThreadRunReport, ThreadRunReportOutcome } from './remote-project-chats';

const MAX_SUMMARY = 8_000;
const MAX_NOTICE_SUMMARY = 1_000;

/** Tools a reply ends with that never replace its text (same set the dashboard hides). */
const EPILOGUE_TOOLS = new Set(['suggest_follow_ups', 'react', 'update_checklist']);

function isEpilogueTool(name: string | undefined): boolean {
    if (!name) return false;
    return EPILOGUE_TOOLS.has(name.replace(/^mcp__coc_llm_tools__/, '').replace(/^coc_llm_tools-/, ''));
}

/** Final text of the latest request; aggregated turn content can include progress. */
export function threadRunSummary(process: Pick<AIProcess, 'conversationTurns'>): string {
    const turns = process.conversationTurns ?? [];
    for (let i = turns.length - 1; i >= 0; i--) {
        const turn = turns[i];
        if (turn.role === 'user') break;
        if (turn.role !== 'assistant' || turn.displayOnly || turn.historical) continue;
        // Do not fall back to an earlier message when the last response has no final text.
        if (turn.streaming || turn.interrupted) return '';
        if (!turn.timeline?.length) return turn.content.trim();
        // Text after the last real tool call or steer is the answer. Claude ends turns with
        // suggest_follow_ups (then an empty content item); such epilogue tools keep the text.
        let text = '';
        for (const item of turn.timeline) {
            if (item.type === 'content') text += item.content ?? '';
            else if ((item.type === 'tool-start' || item.type === 'tool-complete' || item.type === 'tool-failed')
                && !isEpilogueTool(item.toolCall?.name)) text = '';
            else if (item.type === 'steering') text = '';
        }
        return text.trim();
    }
    return '';
}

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
    return {
        title: link.title,
        outcome: report.outcome,
        summary: report.summary.slice(0, MAX_SUMMARY),
        ...(report.reason ? { reason: report.reason.slice(0, 2_000) } : {}),
        thread: {
            ...(report.serverIdentity ? { serverIdentity: report.serverIdentity } : {}),
            workspaceId: link.workspaceId,
            ...(link.processId ? { processId: link.processId } : {}),
            threadId: link.id,
            ...(link.serverLabel ? { server: link.serverLabel } : {}),
        },
        ...(link.branch ? { branch: link.branch } : {}),
        ...(prs.length ? { pullRequests: prs.map(pr => ({ name: pr.name, url: pr.url, ...(pr.state ? { state: pr.state } : {}) })) } : {}),
        links: [...(chatLink ? [chatLink] : []), ...prs.map(pr => pr.url)].slice(0, 20),
    };
}

/** The parent chat's turn: fixed instructions, then the result JSON. */
export function threadResultContent(result: ThreadResultReport): string {
    return `${THREAD_RESULT_INSTRUCTIONS}\n\n${THREAD_RESULT_PREFIX}\n${JSON.stringify(result)}`;
}

const OUTCOME_WORDS: Record<ThreadResultReport['outcome'], string> = {
    completed: 'finished',
    failed: 'failed',
    cancelled: 'was cancelled',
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

export interface ThreadRunReporterDeps {
    store: Pick<ProcessStore, 'getProcess'> & Parameters<typeof emitDeliveryEvents>[0];
    delivery: Pick<ProcessMessageDeliveryService, 'deliverOnce' | 'deliverNoticeOnce'>;
    /** Starts a buffered message when the parent chat is idle. */
    recoverPendingMessages?: (workspaceId: string, processId: string) => Promise<void>;
}

export function createThreadRunReporter(deps: ThreadRunReporterDeps): (report: ThreadRunReport) => Promise<ThreadRunReportOutcome> {
    const notice = async (report: ThreadRunReport, result: ThreadResultReport, receiptId: string): Promise<ThreadRunReportOutcome> => {
        const state = await deps.delivery.deliverNoticeOnce(report.projectId, report.parentProcessId, `${receiptId}-notice`,
            threadResultNotice(result));
        return state === 'delivered' ? { state: 'reported' } : { state: 'wait', reason: 'The chat is busy; the notice waits until it is idle.' };
    };
    return async report => {
        const parent = await deps.store.getProcess(report.parentProcessId, report.projectId);
        // The parent must still be the same chat in the same project: results never cross projects.
        if (!parent || parent.id !== report.parentProcessId || parent.archived
            || parent.metadata?.workspaceId !== report.projectId) {
            return { state: 'failed', reason: 'The chat that started this thread is gone or archived.' };
        }
        const result = buildThreadResult(report);
        const receiptId = threadRunReceipt(report);
        try {
            if (report.outcome === 'cancelled') return await notice(report, result, receiptId);
            const content = threadResultContent(result);
            const delivered = await deps.delivery.deliverOnce(report.projectId, report.parentProcessId, receiptId,
                { content, displayContent: content });
            emitDeliveryEvents(deps.store, report.parentProcessId, delivered.events);
            if (delivered.path === 'buffered') await deps.recoverPendingMessages?.(report.projectId, report.parentProcessId);
            return { state: 'reported' };
        } catch (error) {
            if (!(error instanceof ReviewDeliveryRejectedError)) throw error;
            // A stopped parent is never resumed by a result: show it instead.
            if (error instanceof ReviewParentStoppedError) return notice(report, result, receiptId);
            return { state: 'failed', reason: error.message };
        }
    };
}

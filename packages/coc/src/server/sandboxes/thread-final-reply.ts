/**
 * The final answer of a chat's latest run: the text after its last real tool
 * call. Thread reports (sent back to the orchestrator), finished thread rows
 * (ListSandboxThreads previews) and this server's chat summaries all use
 * forge's {@link finalReplyText}, so they never disagree.
 */

import { finalReplyText, type AIProcess } from '@plusplusoneplusplus/forge';

/** Final text of the latest request; aggregated turn content can include progress. */
export function threadRunSummary(process: Pick<AIProcess, 'conversationTurns'>): string {
    return finalReplyText(process.conversationTurns ?? []) ?? '';
}

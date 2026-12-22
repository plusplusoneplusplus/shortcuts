/**
 * The final answer of a chat's latest run: the text after its last real tool
 * call. Thread reports (sent back to the orchestrator), finished thread rows
 * (ListSandboxThreads previews) and this server's chat summaries all use
 * coc-native's {@link finalReplyText}, so they never disagree.
 */

import type { AIProcess } from '@plusplusoneplusplus/forge';
import { finalReplyText } from '@plusplusoneplusplus/coc-native';

/** Final text of the latest request; undefined means no assistant response is present yet. */
export function threadRunSummary(process: Pick<AIProcess, 'conversationTurns'>): string | undefined {
    return finalReplyText(process.conversationTurns ?? []);
}

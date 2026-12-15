/**
 * The final answer of a chat's latest run: the text after its last real tool
 * call. Thread reports (sent back to the orchestrator) and finished thread
 * rows (ListSandboxThreads previews) both use it, so they never disagree.
 */

import type { AIProcess } from '@plusplusoneplusplus/forge';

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

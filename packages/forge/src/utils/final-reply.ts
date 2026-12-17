/**
 * The final answer of a chat's latest run: the text after its last real tool
 * call, or its successful task_complete summary. Thread reports, finished thread
 * rows (local and sandbox) and the Inbox all use it, so they never disagree.
 * A run's opening text is mostly progress notes, so it is not the answer.
 */

import type { ConversationTurn } from '../ai/process-interfaces';

/** Tools a reply ends with that never replace its text (same set the dashboard hides). */
const EPILOGUE_TOOLS = new Set(['suggest_follow_ups', 'react', 'update_checklist']);

function normalizeToolName(name: string | undefined): string {
    return (name ?? '').replace(/^mcp__coc_llm_tools__/, '').replace(/^coc_llm_tools-/, '');
}

type FinalReplyTurn = Pick<ConversationTurn, 'role' | 'content' | 'timeline' | 'streaming' | 'interrupted' | 'displayOnly' | 'historical'>;

/**
 * Final text of the latest request, or '' when its last response has none
 * (still streaming, interrupted, or it ended on a tool without a completion summary). Returns undefined
 * when `turns` holds no response to the latest request at all.
 */
export function finalReplyText(turns: readonly FinalReplyTurn[]): string | undefined {
    for (let i = turns.length - 1; i >= 0; i--) {
        const turn = turns[i];
        if (turn.role === 'user') break;
        if (turn.role !== 'assistant' || turn.displayOnly || turn.historical) continue;
        // Do not fall back to an earlier message when the last response has no final text.
        if (turn.streaming || turn.interrupted) return '';
        if (!turn.timeline?.length) return (turn.content ?? '').trim();
        // Text after the last real tool call or steer is the answer. Claude ends turns with
        // suggest_follow_ups (then an empty content item); such epilogue tools keep the text.
        let text = '';
        let completion = '';
        for (const item of turn.timeline) {
            if (item.type === 'content') text += item.content ?? '';
            else if (item.type === 'tool-start' || item.type === 'tool-complete' || item.type === 'tool-failed') {
                const call = item.toolCall;
                const name = normalizeToolName(call?.name);
                if (EPILOGUE_TOOLS.has(name)) continue;
                text = '';
                completion = '';
                if (name === 'task_complete' && item.type === 'tool-complete'
                    && call?.status === 'completed' && !call.error && !call.parentToolCallId) {
                    const result = typeof call.result === 'string' ? call.result.trim() : '';
                    const summary = call.args?.summary;
                    completion = result || (typeof summary === 'string' ? summary.trim() : '');
                }
            } else if (item.type === 'steering') {
                text = '';
                completion = '';
            }
        }
        return text.trim() || completion;
    }
    return undefined;
}

/**
 * What a running chat just said: the newest non-empty text between tool calls
 * in its latest response, so a row shows one progress note, not the notes of
 * the whole run glued together. Undefined when `turns` holds no response to
 * the latest request, or it has no text yet.
 */
export function latestNoteText(turns: readonly FinalReplyTurn[]): string | undefined {
    for (let i = turns.length - 1; i >= 0; i--) {
        const turn = turns[i];
        if (turn.role === 'user') break;
        if (turn.role !== 'assistant' || turn.displayOnly || turn.historical) continue;
        if (!turn.timeline?.length) {
            const paragraphs = (turn.content ?? '').split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);
            return paragraphs[paragraphs.length - 1];
        }
        let note = '';
        let latest: string | undefined;
        const close = () => { if (note.trim()) latest = note.trim(); note = ''; };
        for (const item of turn.timeline) {
            if (item.type === 'content') note += item.content ?? '';
            else if (item.type === 'tool-start' || item.type === 'tool-complete' || item.type === 'tool-failed' || item.type === 'steering') close();
        }
        close();
        return latest;
    }
    return undefined;
}

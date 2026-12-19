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

type FinalReplyTurn = Pick<ConversationTurn, 'role' | 'content' | 'timeline' | 'streaming' | 'interrupted' | 'displayOnly' | 'historical' | 'steered'>;

/**
 * Final text of the latest request, or '' when its last response has none
 * (still streaming, interrupted, or it ended on a tool without a completion summary). Returns undefined
 * when `turns` holds no response to the latest request at all. A message steered
 * into a running response is stored as a user turn after that response, which
 * keeps writing (behind a `steering` marker), so it does not start a new request.
 */
export function finalReplyText(turns: readonly FinalReplyTurn[]): string | undefined {
    for (let i = turns.length - 1; i >= 0; i--) {
        const turn = turns[i];
        if (turn.role === 'user') {
            if (turn.steered) continue;
            break;
        }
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

/** Whitespace- and punctuation-insensitive form, to compare a note with a tool's description. */
function comparable(text: string): string {
    return text.replace(/\s+/g, ' ').replace(/[.;:!]+$/, '').trim().toLowerCase();
}

/** The short description or intent a tool call carries, if any. */
function toolBlurb(item: { toolCall?: { args?: Record<string, unknown> } }): string {
    const args = item.toolCall?.args;
    const value = args?.description ?? args?.intent;
    return typeof value === 'string' ? comparable(value) : '';
}

/**
 * What a running chat last said: the newest FINISHED note of its latest
 * response, so a row shows one progress note, not the notes of the whole run
 * glued together. A note is finished once a tool call or steer follows it, or
 * the response stopped streaming. The note still streaming is never used (it
 * is cut off mid-sentence), nor is a note that only repeats the description
 * of the tool call right after it (narration of the call, not a reply). With
 * no finished note yet, it is the previous request's final answer (or, when
 * that has none, its newest note), so the row keeps the last reply instead of
 * going blank. A steered message is part of the running request (see
 * {@link finalReplyText}). '' when there is none.
 */
export function latestNoteText(turns: readonly FinalReplyTurn[]): string {
    for (let i = turns.length - 1; i >= 0; i--) {
        const turn = turns[i];
        if (turn.role === 'user') {
            if (turn.steered) continue;
            return previousReply(turns.slice(0, i));
        }
        if (turn.role !== 'assistant' || turn.displayOnly || turn.historical) continue;
        let latest: string | undefined;
        if (!turn.timeline?.length) {
            const paragraphs = (turn.content ?? '').split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);
            // While streaming, the last paragraph may still be growing.
            latest = paragraphs[paragraphs.length - (turn.streaming ? 2 : 1)];
        } else {
            let note = '';
            const close = (blurb?: string) => {
                const text = note.trim();
                note = '';
                if (text && (!blurb || comparable(text) !== blurb)) latest = text;
            };
            for (const item of turn.timeline) {
                if (item.type === 'content') note += item.content ?? '';
                else if (item.type === 'tool-start' || item.type === 'tool-complete' || item.type === 'tool-failed' || item.type === 'steering') close(toolBlurb(item));
            }
            if (!turn.streaming) close();
        }
        return latest ?? previousReply(turns.slice(0, i));
    }
    return '';
}

/**
 * Final answer of the request before the one now running, else its newest
 * finished note (it ended on a tool call or was interrupted), else the same
 * for the requests before it ('' when `turns` holds no text at all).
 */
function previousReply(turns: readonly FinalReplyTurn[]): string {
    for (let i = turns.length - 1; i >= 0; i--) {
        if (turns[i].role === 'user') continue;
        const before = turns.slice(0, i + 1);
        return finalReplyText(before) || latestNoteText(before);
    }
    return '';
}

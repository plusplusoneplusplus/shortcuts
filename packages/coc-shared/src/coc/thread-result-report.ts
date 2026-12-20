import { THREAD_RESULT_PREFIX } from './generated-reference-types';
export { THREAD_RESULT_PREFIX, THREAD_PULL_REQUEST_EVENT_RULE, THREAD_RESULT_INSTRUCTIONS, THREAD_RESULTS_INSTRUCTIONS, THREAD_RESULT_RECEIPT_PREFIX } from './generated-reference-types';
import type { ThreadResultReport, ThreadResultBatch } from './generated-reference-types';
export type { ThreadResultReport, ThreadResultBatch } from './generated-reference-types';

/**
 * A project thread's result, handed back to the chat that started it (usually
 * the project's orchestrator) each time the thread finishes a run.
 *
 * The server writes {@link THREAD_RESULT_INSTRUCTIONS}, then
 * {@link THREAD_RESULT_PREFIX} and one line of {@link ThreadResultReport} JSON.
 * The dashboard finds the prefix to show the turn as a "Result from ‹thread›" row.
 *
 * The turn carries a {@link THREAD_RESULT_RECEIPT_PREFIX} receipt as its relay
 * request ID. Only the server writes it, so it marks the turn as automatic.
 * Conversation search indexes such a turn as {@link threadResultSearchText}
 * (coc-native `store/search_index.rs` does the same in SQL; keep them equal).
 */
/** One thread result, or several in a batch, as its source list (empty for anything else). */
export function threadResultEntries(payload: Record<string, unknown> | null): Record<string, unknown>[] {
    if (!payload) return [];
    if (!Array.isArray(payload.results)) return [payload];
    return payload.results.filter((entry): entry is Record<string, unknown> =>
        !!entry && typeof entry === 'object' && !Array.isArray(entry));
}

const THREAD_RESULT_RECEIPT = /^thread-report-[0-9a-f]{64}$/;

/** The relay request ID is the server's receipt for a thread result turn. */
export function isThreadResultReceipt(relayRequestId: string | null | undefined): boolean {
    return typeof relayRequestId === 'string' && THREAD_RESULT_RECEIPT.test(relayRequestId);
}

/** The JSON object after {@link THREAD_RESULT_PREFIX}, or null when it is missing or malformed. */
export function parseThreadResultPayload(content: string | null | undefined): Record<string, unknown> | null {
    const at = content?.indexOf(THREAD_RESULT_PREFIX) ?? -1;
    if (!content || at < 0) return null;
    try {
        const parsed: unknown = JSON.parse(content.slice(at + THREAD_RESULT_PREFIX.length));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
    } catch {
        return null;
    }
}

/** Whitespace SQLite trims in the search index (space, tab, LF, VT, FF, CR). */
function trimIndexWhitespace(value: unknown): string {
    return typeof value === 'string' ? value.replace(/^[ \t\n\v\f\r]+|[ \t\n\v\f\r]+$/g, '') : '';
}

/**
 * What search indexes for a thread result turn: the title and the text the
 * dashboard row shows (the reason, else the summary), one per line. The
 * instructions, the prefix and the other JSON fields are never indexed, and a
 * missing or malformed payload gives `''`.
 */
export function threadResultSearchText(content: string | null | undefined): string {
    const payload = parseThreadResultPayload(content);
    if (!payload) return '';
    const title = trimIndexWhitespace(payload.title);
    const shown = trimIndexWhitespace(payload.reason) || trimIndexWhitespace(payload.summary);
    return [title, shown].filter(Boolean).join('\n');
}

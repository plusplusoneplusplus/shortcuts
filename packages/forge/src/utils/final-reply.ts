/**
 * The final answer of a chat's latest run: the text after its last real tool
 * call, or its successful task_complete summary. Thread reports, finished thread
 * rows (local and sandbox) and the Inbox all use it, so they never disagree.
 * A run's opening text is mostly progress notes, so it is not the answer.
 */

import { finalReplyText as nativeFinalReplyText, latestNoteText as nativeLatestNoteText } from '@plusplusoneplusplus/coc-native';
import type { ConversationTurn } from '../ai/process-interfaces';

type FinalReplyTurn = Pick<ConversationTurn, 'role' | 'content' | 'timeline' | 'streaming' | 'interrupted' | 'displayOnly' | 'historical' | 'steered'>;

/**
 * Final text of the latest request, or '' when its last response has none
 * (still streaming, interrupted, or it ended on a tool without a completion summary). Returns undefined
 * when `turns` holds no response to the latest request at all. A message steered
 * into a running response is stored as a user turn after that response, which
 * keeps writing (behind a `steering` marker), so it does not start a new request.
 */
export function finalReplyText(turns: readonly FinalReplyTurn[]): string | undefined {
    return nativeFinalReplyText(turns as readonly Record<string, unknown>[]);
}

/**
 * What a running chat last said: the newest FINISHED note of its latest
 * response (one progress note, not the whole run glued together). A note is
 * finished once a tool call or steer follows it, or the response stopped
 * streaming; a note that only repeats the next tool call's description is
 * skipped. With no finished note yet, it is the previous request's final
 * answer (or newest note). '' when there is none.
 */
export function latestNoteText(turns: readonly FinalReplyTurn[]): string {
    return nativeLatestNoteText(turns as readonly Record<string, unknown>[]);
}

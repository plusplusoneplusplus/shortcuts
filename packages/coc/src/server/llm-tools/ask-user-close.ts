/**
 * Closing posted `ask_user` questions that the user answered in words.
 *
 * A posted question card stays open until it is answered through the card
 * (`AnswerQuestion`). When the user ignores the card and types the answer in
 * the composer instead, the chat would show "needs you" forever. So every
 * message that reaches the model while posted questions are open — a new
 * turn, or a message steered into a running one — tells the model which ones
 * (an `<coc-open-questions>` block on the outgoing prompt only), and the
 * model closes the ones the conversation answered (this message or an
 * earlier one) with `ask_user`'s `close` field.
 *
 * A close must carry the user's answer in their words. The model may not
 * drop a question it decides "no longer matters": a later message about
 * something else used to close unrelated open cards that way. Only the user
 * dismisses an unanswered question (on the card).
 *
 * Closing only removes the questions from the process's `pendingAskUser`:
 * the model already has the answer in the conversation, so no resume turn is
 * enqueued. Questions are never closed automatically, because the user's
 * message may be about something else.
 *
 * The rules are native; the store write is in the executor's ask_user
 * wiring (`closeQuestions`).
 */

import type { PendingAskUserQuestion } from '@plusplusoneplusplus/forge';
import { callNativeToolSync } from './native-tool';

/** One question the model asks to close. */
export interface AskUserCloseRequest {
    questionId: string;
    /** The user's answer as they gave it in chat. A request without one is refused. */
    answer?: string;
}

/** One closed question, as the tool result and the transcript card show it. */
export interface AskUserClosedQuestion {
    questionId: string;
    question: string;
    /** Set when the user answered in chat; absent on older records of a dropped question. */
    answer?: string;
    /** `no-longer-needed` only appears in records written before closes required an answer. */
    reason: 'answered-in-chat' | 'no-longer-needed';
}

/** What `ask_user` returns for a `close` call. */
export interface AskUserCloseResult {
    status: 'closed';
    closed: AskUserClosedQuestion[];
    /** Ids that matched no open posted question (already answered, closed, or wrong). */
    notFound: string[];
    /** Open questions left open because the request gave no answer from the user. */
    keptOpen?: string[];
    /** Why `keptOpen` questions stayed open. */
    note?: string;
}

/**
 * Remove the requested questions from the open set. Only posted (detached)
 * questions can be closed: an approval prompt or a secret request still
 * holds a tool call of the running turn. A request without the user's
 * answer leaves its question open (`keptOpen`).
 */
export function closeAskUserQuestions(
    pending: readonly PendingAskUserQuestion[] | undefined,
    requests: readonly AskUserCloseRequest[],
): { remaining?: PendingAskUserQuestion[]; result: AskUserCloseResult } {
    return callNativeToolSync('askUser.close', { pending, requests });
}

/**
 * The prompt block listing the open posted questions, or undefined when
 * there are none. It rides only the outgoing prompt, never the stored turn.
 */
export function buildOpenQuestionsBlock(pending: readonly PendingAskUserQuestion[] | undefined): string | undefined {
    return pending?.length ? callNativeToolSync('askUser.openBlock', { pending }) : undefined;
}

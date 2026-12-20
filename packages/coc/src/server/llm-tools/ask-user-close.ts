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
 * Pure helpers live here; the store write is in the executor's ask_user
 * wiring (`closeQuestions`).
 */

import type { PendingAskUserQuestion } from '@plusplusoneplusplus/forge';

/** Tag of the prompt block that lists the open posted questions. */
export const OPEN_QUESTIONS_BLOCK_TAG = 'coc-open-questions';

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

/** Tells the model why a close without the user's answer was refused. */
export const CLOSE_NEEDS_ANSWER_NOTE =
    'Questions in keptOpen stay open: close a question only with the answer the user gave in chat, in their words. ' +
    'Leave a question the user has not answered open, even if you think it no longer matters; the user can dismiss it on the card.';

/** Posted questions still open on the card: the ones a `close` call can settle. */
export function closableAskUserQuestions(pending: readonly PendingAskUserQuestion[] | undefined): PendingAskUserQuestion[] {
    return (pending ?? []).filter(question => question.detached === true && !(question as { approval?: unknown }).approval);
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
): { remaining: PendingAskUserQuestion[] | undefined; result: AskUserCloseResult } {
    const closable = new Map(closableAskUserQuestions(pending).map(question => [question.questionId, question]));
    const closedIds = new Set<string>();
    const closed: AskUserClosedQuestion[] = [];
    const notFound: string[] = [];
    const keptOpen: string[] = [];
    for (const request of requests) {
        const question = closable.get(request.questionId);
        if (!question || closedIds.has(request.questionId)) {
            if (!closedIds.has(request.questionId)) notFound.push(request.questionId);
            continue;
        }
        const answer = typeof request.answer === 'string' ? request.answer.trim() : '';
        if (!answer) {
            if (!keptOpen.includes(question.questionId)) keptOpen.push(question.questionId);
            continue;
        }
        closedIds.add(question.questionId);
        closed.push({ questionId: question.questionId, question: question.question, answer, reason: 'answered-in-chat' });
    }
    const left = (pending ?? []).filter(question => !closedIds.has(question.questionId));
    return {
        remaining: left.length > 0 ? left : undefined,
        result: {
            status: 'closed', closed, notFound,
            ...(keptOpen.length > 0 ? { keptOpen: keptOpen.filter(id => !closedIds.has(id)), note: CLOSE_NEEDS_ANSWER_NOTE } : {}),
        },
    };
}

/**
 * The prompt block listing the open posted questions, or undefined when
 * there are none. It rides only the outgoing prompt, never the stored turn.
 */
export function buildOpenQuestionsBlock(pending: readonly PendingAskUserQuestion[] | undefined): string | undefined {
    const open = closableAskUserQuestions(pending);
    if (open.length === 0) return undefined;
    const lines = open.map(question => `- ${question.questionId}: ${JSON.stringify(question.question)}`);
    return [
        `<${OPEN_QUESTIONS_BLOCK_TAG}>`,
        'These questions you asked with ask_user are still open on the question card:',
        ...lines,
        'If the user has already answered one of them in chat (in the message below or in an earlier message), ' +
        'close that one now with ask_user ' +
        '{ "close": [{ "questionId": "...", "answer": "<the user\'s answer, in their words>" }] }, then continue. ' +
        'An open question keeps this chat marked as waiting on the user. ' +
        'Close only questions the user actually answered. Leave every other question open, even if it seems to no longer matter ' +
        'or the message is about something else: the user can still answer or dismiss it on the card.',
        `</${OPEN_QUESTIONS_BLOCK_TAG}>`,
    ].join('\n');
}

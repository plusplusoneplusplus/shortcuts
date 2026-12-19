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
    /** The user's answer as they gave it in chat; omit when the question just no longer matters. */
    answer?: string;
}

/** One closed question, as the tool result and the transcript card show it. */
export interface AskUserClosedQuestion {
    questionId: string;
    question: string;
    /** Set when the user answered in chat; absent when the question was dropped. */
    answer?: string;
    reason: 'answered-in-chat' | 'no-longer-needed';
}

/** What `ask_user` returns for a `close` call. */
export interface AskUserCloseResult {
    status: 'closed';
    closed: AskUserClosedQuestion[];
    /** Ids that matched no open posted question (already answered, closed, or wrong). */
    notFound: string[];
}

/** Posted questions still open on the card: the ones a `close` call can settle. */
export function closableAskUserQuestions(pending: readonly PendingAskUserQuestion[] | undefined): PendingAskUserQuestion[] {
    return (pending ?? []).filter(question => question.detached === true && !(question as { approval?: unknown }).approval);
}

/**
 * Remove the requested questions from the open set. Only posted (detached)
 * questions can be closed: an approval prompt or a secret request still
 * holds a tool call of the running turn.
 */
export function closeAskUserQuestions(
    pending: readonly PendingAskUserQuestion[] | undefined,
    requests: readonly AskUserCloseRequest[],
): { remaining: PendingAskUserQuestion[] | undefined; result: AskUserCloseResult } {
    const closable = new Map(closableAskUserQuestions(pending).map(question => [question.questionId, question]));
    const closedIds = new Set<string>();
    const closed: AskUserClosedQuestion[] = [];
    const notFound: string[] = [];
    for (const request of requests) {
        const question = closable.get(request.questionId);
        if (!question || closedIds.has(request.questionId)) {
            if (!closedIds.has(request.questionId)) notFound.push(request.questionId);
            continue;
        }
        closedIds.add(question.questionId);
        const answer = typeof request.answer === 'string' ? request.answer.trim() : '';
        closed.push({
            questionId: question.questionId,
            question: question.question,
            ...(answer ? { answer, reason: 'answered-in-chat' as const } : { reason: 'no-longer-needed' as const }),
        });
    }
    const left = (pending ?? []).filter(question => !closedIds.has(question.questionId));
    return {
        remaining: left.length > 0 ? left : undefined,
        result: { status: 'closed', closed, notFound },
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
        'or it no longer matters, close it now with ask_user ' +
        '{ "close": [{ "questionId": "...", "answer": "<the user\'s answer>" }] } (omit answer when it no longer matters), then continue. ' +
        'An open question keeps this chat marked as waiting on the user. Leave it open only while it is still unanswered and still matters.',
        `</${OPEN_QUESTIONS_BLOCK_TAG}>`,
    ].join('\n');
}

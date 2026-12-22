/**
 * Functions that deliver `ask_user` answers as a wake. `ask_user` posts its
 * card and returns, so an answer (or one submitted after a restart tore down a
 * blocking resolver) is converted into a durable {@link PendingAskUserAnswer}
 * record (persisted on the process) and replayed to the resumed SDK session as
 * a synthesized user message.
 *
 * Keeping the record-builder and message-builder here (free of any store or
 * queue dependency) lets both the submit path and the startup re-enqueue path
 * rebuild the exact same synthesized message at execution time.
 */

import type { PendingAskUserAnswer, PendingAskUserQuestion } from '@plusplusoneplusplus/forge';
import type { AskUserAnswerInput } from './ask-user-tool';
import { callNativeToolSync } from './native-tool';

/**
 * User-visible error recorded on the process when a post-restart resume can't
 * proceed (session unresumable / provider rejects). Surfaced via AC-05.
 */
export const ASK_USER_RESUME_FAILED_MESSAGE =
    "We couldn't resume this conversation with your answer. Start a new turn to continue.";

/**
 * Build a durable {@link PendingAskUserAnswer} record from the persisted
 * questions and the submitted answers, validating that the submission matches
 * the pending batch (same count, same questionIds, no duplicates, consistent
 * skipped/deferred/answer semantics).
 *
 * Returns `null` when the submission does not validly answer the batch — the
 * caller treats `null` as "not found / already answered" (404). Batch semantics
 * share the live resolver's validator; durable formatting stays here.
 */
export function buildPendingAskUserAnswerRecord(
    pendingQuestions: PendingAskUserQuestion[],
    batchId: string,
    answers: AskUserAnswerInput[],
    submittedAt: string,
): PendingAskUserAnswer | null {
    return callNativeToolSync('askUser.answerRecord', { pending: pendingQuestions, batchId, answers, submittedAt });
}

/**
 * Whether a tool call is still waiting on any of these questions. Detached
 * questions outlived the turn that asked them, so nothing is blocked on them.
 */
export function hasLiveAskUser(pending: readonly PendingAskUserQuestion[] | undefined): boolean {
    return !!pending?.some(question => !question.detached);
}

/**
 * How many questions still wait on the user. A running turn's questions all
 * count; once it ends only posted (detached) questions are still open, and
 * any others are stale leftovers. Matches the native summary count.
 */
export function openAskUserCount(process: { status?: string; pendingAskUser?: readonly PendingAskUserQuestion[] }): number {
    const pending = Array.isArray(process.pendingAskUser) ? process.pendingAskUser : [];
    if (process.status === 'running' || process.status === 'cancelling') return pending.length;
    return pending.filter(question => question.detached).length;
}

/** Batch id of the oldest open question set (see openAskUserCount), if any. */
export function openAskUserBatchId(process: { status?: string; pendingAskUser?: readonly PendingAskUserQuestion[] }): string | undefined {
    const pending = Array.isArray(process.pendingAskUser) ? process.pendingAskUser : [];
    const live = process.status === 'running' || process.status === 'cancelling';
    return pending.find(question => live || question.detached)?.batchId;
}

/**
 * The questions to keep when a turn ends while they are still open: every
 * ask_user question, marked detached. A blocking approval prompt gates a tool
 * call of the ended turn, so it is dropped; a posted one stays.
 */
export function detachOpenAskUserQuestions(pending: readonly PendingAskUserQuestion[] | undefined): PendingAskUserQuestion[] {
    return (pending ?? [])
        .filter(question => question.detached || !(question as { approval?: unknown }).approval)
        .map(question => ({ ...question, detached: true }));
}

/**
 * Build the synthesized user message that delivers a durable answer record to
 * the resumed agent. Carries every question, its answer, and the
 * skipped/deferred semantics so the agent sees the same information a live
 * `ask_user` tool_result would have conveyed.
 *
 * Shape: a `<coc-ask-user-resume>` block with the instructions, a blank line,
 * then one numbered question/answer entry per question. Only the entries are
 * shown to the user.
 */
export function buildAskUserResumeMessage(record: PendingAskUserAnswer): string {
    return callNativeToolSync('askUser.resumeMessage', { record });
}

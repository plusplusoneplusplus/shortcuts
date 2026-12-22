/**
 * Pure functions that deliver `ask_user` answers as a wake. `ask_user` posts its
 * card and returns, so an answer (or one submitted after a restart tore down a
 * blocking resolver) is converted into a durable {@link PendingAskUserAnswer}
 * record (persisted on the process) and replayed to the resumed SDK session as
 * a synthesized user message.
 *
 * Keeping the record-builder and message-builder here (free of any store or
 * queue dependency) lets both the submit path and the startup re-enqueue path
 * rebuild the exact same synthesized message at execution time.
 */

import type {
    PendingAskUserAnswer,
    PendingAskUserAnswerEntry,
    PendingAskUserQuestion,
} from '@plusplusoneplusplus/forge';
import { isDraftEdited } from '@plusplusoneplusplus/coc-native';
import { ASK_USER_RESUME_BLOCK_TAG } from '@plusplusoneplusplus/coc-native';
import type { AskUserAnswerInput } from './ask-user-tool';
import { validateAskUserAnswers } from './ask-user-answer-validation';

/**
 * User-visible error recorded on the process when a post-restart resume can't
 * proceed (session unresumable / provider rejects). Surfaced via AC-05.
 */
export const ASK_USER_RESUME_FAILED_MESSAGE =
    "We couldn't resume this conversation with your answer. Start a new turn to continue.";

const NEEDS_CONTEXT_GUIDANCE =
    'the user needs more context before they can answer; provide the missing context and ask a revised version of that question again if the answer is still needed.';

/**
 * Coerce a submitted ask_user answer value into the durable record's
 * `string | string[] | null` shape. Booleans (yes-no / confirm questions) are
 * rendered as human-readable strings since the resume delivers prose, not a
 * typed tool_result.
 */
function coerceDurableAnswer(value: AskUserAnswerInput['answer']): string | string[] {
    if (typeof value === 'boolean') return value ? 'Yes' : 'No';
    if (Array.isArray(value)) return value.map(String);
    return String(value);
}

/**
 * The labels of the options a select answer chose, or undefined when every
 * chosen value is its own label (or the question has no options). The
 * resumed turn's bubble shows these instead of option ids.
 */
function chosenOptionLabels(question: PendingAskUserQuestion, answer: string | string[]): string | string[] | undefined {
    const options = question.options;
    if (!options?.length) return undefined;
    const labelOf = (value: string) => options.find(option => option.value === value)?.label ?? value;
    const labels = Array.isArray(answer) ? answer.map(labelOf) : labelOf(answer);
    const same = Array.isArray(answer) ? answer.every((value, i) => value === labels[i]) : labels === answer;
    return same ? undefined : labels;
}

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
    const batchQuestions = pendingQuestions.filter(q => q.batchId === batchId);
    const byId = new Map(batchQuestions.map(q => [q.questionId, q]));
    const validated = validateAskUserAnswers(new Map(batchQuestions.map(q => [q.questionId, {
        type: q.type,
        ...(q.type === 'sensitive-input' ? { sensitive: { sink: q.sink, domain: q.sinkArgs?.domain } } : {}),
    }])), answers);
    if (!validated.valid) return null;
    const entries: PendingAskUserAnswerEntry[] = [];

    for (const answer of validated.answers) {
        const question = byId.get(answer.questionId)!;
        const skipped = answer.kind === 'skipped' || answer.kind === 'unavailable';
        const deferred = answer.kind === 'deferred';
        const durableAnswer = answer.kind === 'receipt' ? JSON.stringify(answer.answer)
            : answer.kind === 'answered' ? coerceDurableAnswer(answer.answer) : null;
        const answerLabel = durableAnswer !== null && question.type !== 'sensitive-input'
            ? chosenOptionLabels(question, durableAnswer) : undefined;
        entries.push({
            questionId: answer.questionId,
            question: question.question,
            answer: durableAnswer,
            ...(answerLabel !== undefined ? { answerLabel } : {}),
            skipped,
            deferred,
            ...(question.type === 'textarea' && answer.kind === 'answered' && typeof answer.answer === 'string'
                ? { edited: isDraftEdited(answer.answer, question.defaultValue) } : {}),
            ...(deferred ? { reason: 'needs-context' as const } : {}),
            ...(answer.note ? { note: answer.note } : {}),
        });
    }

    return { batchId, answers: entries, submittedAt };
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

function formatEntryAnswer(answer: string | string[]): string {
    return Array.isArray(answer) ? answer.join('; ') : answer;
}

function formatEntry(entry: PendingAskUserAnswerEntry, index: number): string {
    const lead = `${index + 1}. Question: "${entry.question}"`;
    if (entry.skipped) {
        return `${lead}\n   Answer: (skipped, no answer given)`;
    }
    if (entry.deferred) {
        const note = entry.note ? `\n   Note: "${entry.note}"` : '';
        return `${lead}\n   Answer: (not answered yet, needs more context)${note}`;
    }
    return `${lead}\n   Answer: ${formatEntryAnswer(entry.answerLabel ?? entry.answer ?? '')}`;
}

/**
 * The server-written instructions for the resumed agent. They go in a leading
 * `<coc-ask-user-resume>` block, which titles, previews, search and the
 * transcript hide like the other injected blocks (see
 * `INJECTED_PROMPT_BLOCK_TAGS`), so the user's bubble shows only the questions
 * and answers that follow it.
 */
function buildResumeInstructions(record: PendingAskUserAnswer): string {
    const lines = [
        'The user answered questions you asked earlier with the ask_user tool. Their answers follow this block. ' +
        'Continue the work with these answers — do not call ask_user again for these same questions.',
    ];
    if (record.answers.some(entry => entry.deferred)) {
        lines.push(`For a question marked "not answered yet, needs more context": ${NEEDS_CONTEXT_GUIDANCE}`);
    }
    // The answers show option labels; the values the agent offered stay here, out of the user's bubble.
    record.answers.forEach((entry, index) => {
        if (entry.outcome) {
            lines.push(`Answer ${index + 1}: ${entry.outcome}`);
        } else if (entry.answerLabel !== undefined && entry.answer !== null) {
            lines.push(`Answer ${index + 1} shows the chosen option label; its option value is: ${formatEntryAnswer(entry.answer)}`);
        }
    });
    return lines.join('\n');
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
    const body = record.answers.map((entry, index) => formatEntry(entry, index)).join('\n');
    return (
        `<${ASK_USER_RESUME_BLOCK_TAG}>\n${buildResumeInstructions(record)}\n</${ASK_USER_RESUME_BLOCK_TAG}>\n\n` +
        body
    );
}

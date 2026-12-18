/**
 * Stands in for the process-level answer path in relay tests: it keeps the
 * posted ask_user batches open (as the process store would), accepts one whole
 * submission per batch, and resolves that batch's answers the way a resumed
 * turn would see them.
 */

import { isDraftEdited } from '@plusplusoneplusplus/coc-shared/coc';
import type { AskUserAnswerInput, AskUserSSEPayload } from '../../../../src/server/llm-tools/ask-user-tool';

export interface PostedAnswer {
    questionId: string;
    answer: unknown;
    skipped: boolean;
    edited?: boolean;
}

export function createPostedAnswers() {
    const open = new Map<string, AskUserSSEPayload[]>();
    const owners = new Map<string, string>();
    const waiters = new Map<string, (answers: PostedAnswer[]) => void>();
    const results = new Map<string, Promise<PostedAnswer[]>>();
    const resultFor = (batchId: string) => {
        if (!results.has(batchId)) results.set(batchId, new Promise(resolve => waiters.set(batchId, resolve)));
        return results.get(batchId)!;
    };
    return {
        /** Record a posted batch, as the executor persists it. */
        post(processId: string, payloads: AskUserSSEPayload[]): void {
            if (!payloads.length) return;
            open.set(payloads[0].batchId, payloads);
            owners.set(payloads[0].batchId, processId);
        },
        /** A process with its open questions, for `store.getProcess`; undefined when none are open. */
        process(processId: string) {
            const pendingAskUser = [...open.entries()].filter(([batchId]) => owners.get(batchId) === processId).flatMap(([, questions]) => questions);
            return pendingAskUser.length ? { id: processId, pendingAskUser } : undefined;
        },
        /** The dashboard answers a batch first. */
        answerElsewhere(batchId: string): void {
            open.delete(batchId);
        },
        async submit(_processId: string, batchId: string, answers: AskUserAnswerInput[]): Promise<boolean> {
            const questions = open.get(batchId);
            if (!questions) return false;
            open.delete(batchId);
            const result = answers.map((input): PostedAnswer => {
                const question = questions.find(q => q.questionId === input.questionId);
                const answered = !input.skipped && input.answer !== undefined;
                return {
                    questionId: input.questionId,
                    answer: answered ? input.answer : null,
                    skipped: !!input.skipped,
                    ...(question?.type === 'textarea' && answered && typeof input.answer === 'string'
                        ? { edited: isDraftEdited(input.answer, question.defaultValue) } : {}),
                };
            });
            resultFor(batchId);
            waiters.get(batchId)?.(result);
            return true;
        },
        resultFor,
        get openBatches() { return [...open.keys()]; },
    };
}

/** Validation of submitted `ask_user` answers, shared by held questions and the durable answer record. Native. */

import type { AskUserAnswerInput, AskUserAnswerValue, AskUserQuestionType } from './ask-user-tool';
import { callNativeToolSync } from './native-tool';

export type SensitiveInputSink = 'browser.cookies';
type SensitiveInputFailureReason = 'invalid-input' | 'import-failed';

export type SensitiveInputReceiptInput =
    | { ok: true; count: number }
    | { ok: false; reason: SensitiveInputFailureReason };

export type SensitiveInputReceipt =
    | { ok: true; sink: SensitiveInputSink; domain: string; count: number }
    | { ok: false; sink: SensitiveInputSink; domain: string; reason: SensitiveInputFailureReason };

/** Exact fields only: extra keys could carry a secret back to the model. */
export function parseSensitiveInputReceipt(receipt: unknown): SensitiveInputReceiptInput | null {
    return callNativeToolSync('askUser.parseReceipt', { receipt });
}

export interface AnswerQuestionDescriptor {
    questionId: string;
    type: AskUserQuestionType;
    /** `sensitive-input` only. */
    sink?: string;
    domain?: string;
}

type ValidatedAnswer = {
    questionId: string;
    note?: string;
    kind: 'answered' | 'receipt' | 'skipped' | 'deferred' | 'unavailable';
    answer?: AskUserAnswerValue | SensitiveInputReceipt;
};

/** Validate the entire batch before settling any held question. */
export function validateAskUserAnswers(
    questions: AnswerQuestionDescriptor[],
    answers: readonly AskUserAnswerInput[],
): { valid: true; answers: ValidatedAnswer[] } | { valid: false; reason: string } {
    return callNativeToolSync('askUser.validate', { questions, answers });
}

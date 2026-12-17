import { textareaAnswerError } from '@plusplusoneplusplus/coc-shared/coc';
import type { AskUserAnswerInput, AskUserAnswerValue, AskUserQuestionType } from './ask-user-tool';

export const SENSITIVE_INPUT_SINKS = ['browser.cookies'] as const;
export type SensitiveInputSink = typeof SENSITIVE_INPUT_SINKS[number];
export const SENSITIVE_INPUT_FAILURE_REASONS = ['invalid-input', 'import-failed'] as const;
export type SensitiveInputFailureReason = typeof SENSITIVE_INPUT_FAILURE_REASONS[number];

export type SensitiveInputReceiptInput =
    | { ok: true; count: number }
    | { ok: false; reason: SensitiveInputFailureReason };

export type SensitiveInputReceipt =
    | { ok: true; sink: SensitiveInputSink; domain: string; count: number }
    | { ok: false; sink: SensitiveInputSink; domain: string; reason: SensitiveInputFailureReason };

/** Exact fields only: extra keys could carry a secret back to the model. */
export function parseSensitiveInputReceipt(value: unknown): SensitiveInputReceiptInput | null {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (record.ok === true) {
        if (keys.length !== 2 || !keys.includes('count')) return null;
        const count = record.count;
        if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return null;
        return { ok: true, count };
    }
    if (record.ok === false) {
        if (keys.length !== 2 || !keys.includes('reason')) return null;
        const reason = record.reason;
        if (!(SENSITIVE_INPUT_FAILURE_REASONS as readonly unknown[]).includes(reason)) return null;
        return { ok: false, reason: reason as SensitiveInputFailureReason };
    }
    return null;
}

export function buildSensitiveInputReceipt(
    sink: SensitiveInputSink,
    domain: string,
    input: SensitiveInputReceiptInput,
): SensitiveInputReceipt {
    return input.ok
        ? { ok: true, sink, domain, count: input.count }
        : { ok: false, sink, domain, reason: input.reason };
}

export interface AnswerQuestionDescriptor {
    type: AskUserQuestionType;
    sensitive?: { sink?: string; domain?: string };
}

type ValidatedAnswer = { questionId: string; note?: string } & (
    | { kind: 'answered'; answer: AskUserAnswerValue }
    | { kind: 'receipt'; answer: SensitiveInputReceipt }
    | { kind: 'skipped' }
    | { kind: 'deferred' }
    | { kind: 'unavailable' }
);

/** Validate the entire batch before either settling promises or persisting answers. */
export function validateAskUserAnswers(
    questions: ReadonlyMap<string, AnswerQuestionDescriptor>,
    answers: readonly AskUserAnswerInput[],
): { valid: true; answers: ValidatedAnswer[] } | { valid: false; reason: string } {
    const invalid = (reason: string) => ({ valid: false as const, reason });
    if (answers.length === 0 || answers.length !== questions.size) return invalid('batch-size');
    const seen = new Set<string>();
    const validated: ValidatedAnswer[] = [];
    for (const answer of answers) {
        const question = questions.get(answer.questionId);
        if (!question || seen.has(answer.questionId)) return invalid('question-id');
        seen.add(answer.questionId);
        const skipped = answer.skipped === true;
        const deferred = answer.deferred === true || answer.reason === 'needs-context';
        const sensitive = question.type === 'sensitive-input';
        if (skipped && deferred) return invalid('skip-and-defer');
        if (answer.note !== undefined && typeof answer.note !== 'string') return invalid('note');
        if (answer.reason === 'unavailable' && (!skipped || !sensitive)) return invalid('unavailable');
        if (sensitive) {
            if (answer.answer !== undefined) return invalid('sensitive-answer');
            if ((skipped || deferred) && answer.receipt !== undefined) return invalid('unexpected-receipt');
        } else {
            if (answer.receipt !== undefined) return invalid('unexpected-receipt');
            if (!skipped && !deferred && answer.answer === undefined) return invalid('missing-answer');
            if (!skipped && !deferred && question.type === 'textarea' && textareaAnswerError(answer.answer)) {
                return invalid('textarea');
            }
        }
        const note = answer.note?.trim();
        const base = { questionId: answer.questionId, ...(note ? { note } : {}) };
        if (answer.reason === 'unavailable') {
            validated.push({ ...base, kind: 'unavailable' });
        } else if (skipped || deferred) {
            validated.push({ ...base, kind: skipped ? 'skipped' : 'deferred' });
        } else if (sensitive) {
            const receipt = parseSensitiveInputReceipt(answer.receipt);
            const sink = SENSITIVE_INPUT_SINKS.find(candidate => candidate === question.sensitive?.sink);
            const domain = question.sensitive?.domain;
            if (!receipt || !sink || !domain) return invalid('sensitive-receipt');
            validated.push({ ...base, kind: 'receipt', answer: buildSensitiveInputReceipt(sink, domain, receipt) });
        } else {
            validated.push({ ...base, kind: 'answered', answer: answer.answer! });
        }
    }
    return { valid: true, answers: validated };
}

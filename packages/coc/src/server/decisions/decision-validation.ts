import { checkDecisionRequest, type ValidatedDecisionRequest } from '@plusplusoneplusplus/coc-native';
import { DecisionBackendError } from './decision-backend';

export const DECISION_LIMITS = {
    maxBodyBytes: 256 * 1024,
    /** Rust enforces this one and the per-question limits. */
    maxQuestions: 64,
} as const;

/** Validate a parsed request body. Throws a `400` `DecisionBackendError` listing every problem found. */
export function validateDecisionRequest(body: unknown): ValidatedDecisionRequest {
    const checked = checkDecisionRequest(body);
    if ('request' in checked) return checked.request;
    throw new DecisionBackendError({
        code: 'DECISION_INVALID_REQUEST',
        status: 400,
        message: `Invalid decision request: ${checked.errors[0]}`,
        details: { errors: checked.errors },
    });
}

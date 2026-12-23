/**
 * Decision backend contract.
 *
 * A decision backend answers a batch of bounded Noul/Choice/Score questions
 * about caller-supplied state. It is deliberately separate from
 * `SDKServiceRegistry`, which holds conversational providers with sessions,
 * streaming, and tools.
 */

import type { ValidatedDecisionQuestion, ValidatedDecisionRequest } from '@plusplusoneplusplus/coc-native';
import type { DecisionBackendName, DecisionErrorCode, DecisionResponse } from '@plusplusoneplusplus/coc-shared/coc';

export type { ValidatedDecisionQuestion, ValidatedDecisionRequest };

export interface DecisionContext {
    workspaceId: string;
    workingDirectory: string;
    signal?: AbortSignal;
    /** Server-owned policy: false forbids a repair inference for malformed output. Defaults to true. */
    allowOutputRepair?: boolean;
}

export interface DecisionBackend {
    readonly name: DecisionBackendName;
    evaluate(request: ValidatedDecisionRequest, context: DecisionContext): Promise<DecisionResponse>;
}

export class DecisionBackendError extends Error {
    readonly code: DecisionErrorCode;
    readonly status: number;
    readonly details?: unknown;

    constructor(init: { code: DecisionErrorCode; status: number; message: string; details?: unknown }) {
        super(init.message);
        this.name = 'DecisionBackendError';
        this.code = init.code;
        this.status = init.status;
        this.details = init.details;
    }
}

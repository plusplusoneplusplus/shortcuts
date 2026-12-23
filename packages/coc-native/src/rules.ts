/** What the wrappers of coc's rule modules share: one JSON operation in, one answer or refusal out. */

/** A refused request, with the HTTP status and code it answers with. */
export class RuleError extends Error {
    constructor(readonly status: number, message: string, readonly code?: string, readonly fields?: string[]) {
        super(message);
        this.name = 'RuleError';
    }
}

interface Refusal { status: number; message: string; code: string | null; fields?: string[] }

/** Parses a rule's answer, throwing a {@link RuleError} when the rule refused. */
export function ruleAnswer<T>(text: string): T {
    const answer = JSON.parse(text) as { error?: Refusal } | null;
    if (answer?.error) {
        const { status, message, code, fields } = answer.error;
        throw new RuleError(status, message, code ?? undefined, fields);
    }
    return answer as T;
}

import { describe, expect, it } from 'vitest';
import { DecisionBackendError } from '../../../src/server/decisions/decision-backend';
import {
    DECISION_LIMITS,
    validateDecisionRequest,
} from '../../../src/server/decisions/decision-validation';

const mixedBody = {
    state: { ticket: 'Login fails on Safari', severity: 'high' },
    questions: {
        isBug: { type: 'noul', instructions: 'Is this a bug report?', criteria: { true: 'Describes broken behavior', false: 'Feature request' } },
        area: { type: 'choice', instructions: 'Which area?', criteria: { auth: 'Login/session', ui: null, billing: 'Payments' } },
        urgency: { type: 'score', instructions: 'How urgent?', criteria: ['Low', 'Medium', 'High'] },
    },
};

function expectInvalid(body: unknown, fragment: string): void {
    let caught: unknown;
    try {
        validateDecisionRequest(body);
    } catch (error) {
        caught = error;
    }
    expect(caught).toBeInstanceOf(DecisionBackendError);
    const error = caught as DecisionBackendError;
    expect(error.status).toBe(400);
    expect(error.code).toBe('DECISION_INVALID_REQUEST');
    expect((error.details as { errors: string[] }).errors.join('\n')).toContain(fragment);
}

function options(count: number): Record<string, string> {
    return Object.fromEntries(Array.from({ length: count }, (_, i) => [`opt${i}`, `Option ${i}`]));
}

describe('validateDecisionRequest', () => {
    it('accepts each question type and mixed questions, preserving request order', () => {
        const request = validateDecisionRequest(mixedBody);
        expect(request.backend).toBe('copilot');
        expect(request.questions.map(q => [q.id, q.type])).toEqual([['isBug', 'noul'], ['area', 'choice'], ['urgency', 'score']]);
        const choice = request.questions[1];
        expect(choice.type === 'choice' && choice.options).toEqual(['auth', 'ui', 'billing']);
    });

    it('rejects unknown backends, fields, and question types', () => {
        expectInvalid({ ...mixedBody, backend: 'openai' }, 'backend must be one of');
        expectInvalid({ ...mixedBody, model: 'gpt-4' }, "unknown field 'model'");
        expectInvalid({ state: 's', questions: { q: { type: 'rank', instructions: 'x' } } }, "type must be one of");
    });

    it('rejects non-JSON-serializable state and descriptions', () => {
        const cyclic: Record<string, unknown> = {};
        cyclic.self = cyclic;
        expectInvalid({ state: cyclic, questions: mixedBody.questions }, 'circular reference');
        expectInvalid({ state: { n: Number.NaN }, questions: mixedBody.questions }, 'finite number');
        expectInvalid({ state: { d: new Date() }, questions: mixedBody.questions }, 'plain JSON object');
        expectInvalid({ state: 's', questions: { q: { type: 'noul', instructions: 'x', criteria: { true: () => 1 } } } }, 'not JSON-serializable');
    });

    it('rejects dangerous keys in question ids, options, and state', () => {
        expectInvalid(JSON.parse('{"state":"s","questions":{"__proto__":{"type":"noul","instructions":"x"}}}'), "'__proto__' is forbidden");
        expectInvalid({ state: 's', questions: { constructor: { type: 'noul', instructions: 'x' } } }, "'constructor' is forbidden");
        expectInvalid({ state: 's', questions: { q: { type: 'choice', instructions: 'x', criteria: { prototype: 'a', b: 'b' } } } }, "'prototype' is forbidden");
        expectInvalid(JSON.parse('{"state":{"nested":{"__proto__":{"admin":true}}},"questions":{"q":{"type":"noul","instructions":"x"}}}'), "forbidden key '__proto__'");
    });

    it('enforces question, option, level, and id limits', () => {
        const tooMany = Object.fromEntries(Array.from({ length: DECISION_LIMITS.maxQuestions + 1 }, (_, i) => [`q${i}`, { type: 'noul', instructions: 'x' }]));
        expectInvalid({ state: 's', questions: tooMany }, `must not exceed ${DECISION_LIMITS.maxQuestions}`);
        const atLimit = Object.fromEntries(Array.from({ length: DECISION_LIMITS.maxQuestions }, (_, i) => [`q${i}`, { type: 'noul', instructions: 'x' }]));
        expect(validateDecisionRequest({ state: 's', questions: atLimit }).questions).toHaveLength(DECISION_LIMITS.maxQuestions);

        expectInvalid({ state: 's', questions: { q: { type: 'choice', instructions: 'x', criteria: options(1) } } }, 'must have 2-64 options');
        expectInvalid({ state: 's', questions: { q: { type: 'choice', instructions: 'x', criteria: options(65) } } }, 'must have 2-64 options');
        expect(validateDecisionRequest({ state: 's', questions: { q: { type: 'choice', instructions: 'x', criteria: options(64) } } }).questions).toHaveLength(1);

        expectInvalid({ state: 's', questions: { q: { type: 'score', instructions: 'x', criteria: ['only'] } } }, 'must have 2-10 levels');
        expectInvalid({ state: 's', questions: { q: { type: 'score', instructions: 'x', criteria: Array.from({ length: 11 }, (_, i) => `L${i}`) } } }, 'must have 2-10 levels');
        expectInvalid({ state: 's', questions: { q: { type: 'score', instructions: 'x', criteria: 'low,high' } } }, 'must be an array');

        expectInvalid({ state: 's', questions: { ['x'.repeat(101)]: { type: 'noul', instructions: 'x' } } }, 'exceeds 100 characters');
        expect(validateDecisionRequest({ state: 's', questions: { ['x'.repeat(100)]: { type: 'noul', instructions: 'x' } } }).questions).toHaveLength(1);
    });
});

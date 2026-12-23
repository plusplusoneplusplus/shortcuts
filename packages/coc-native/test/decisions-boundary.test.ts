/** The decision rules answer through the addon what the TypeScript they replaced did. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
    buildDecisionPrompt, buildDecisionRepairPrompt, checkDecisionRequest, decisionExpectedShape, parseDecisionOutput, parseWorktreeRequest,
    type ValidatedDecisionRequest,
} from '../src';

interface Op { op: string; body?: unknown; request: ValidatedDecisionRequest; text: string; invalid: string; errors: string[] }
const golden = JSON.parse(fs.readFileSync(path.join(__dirname, '../rust/core/tests/fixtures/decisions/golden.json'), 'utf8')) as {
    cases: Array<{ op: Op; value: { notJson?: true } }>;
    worktree: Array<{ request: unknown; answer: object }>;
};

/** Numbers come from logarithms, so the last bits may differ. */
function rounded(value: unknown): unknown {
    return JSON.parse(JSON.stringify(value, (_, item: unknown) => (typeof item === 'number' ? Number(item.toPrecision(10)) : item)));
}

const run: Record<string, (op: Op) => unknown> = {
    validate: op => checkDecisionRequest(op.body),
    prompt: op => buildDecisionPrompt(op.request),
    repairPrompt: op => buildDecisionRepairPrompt(op.request, op.invalid, op.errors),
    expectedShape: op => decisionExpectedShape(op.request),
    parseOutput: op => {
        const parsed = parseDecisionOutput(op.text, op.request);
        return parsed.ok ? { answers: parsed.answers } : { errors: parsed.errors };
    },
};

describe('decision rules', () => {
    it.each(Object.keys(run))('%s matches every recorded case', name => {
        const cases = golden.cases.filter(({ op }) => op.op === name);
        expect(cases.length).toBeGreaterThan(10);
        for (const { op, value } of cases) {
            const answer = run[name](op);
            if (value.notJson) expect((answer as { errors: string[] }).errors[0]).toMatch(/^output is not valid JSON: ./);
            else expect(rounded(answer)).toEqual(rounded(value));
        }
    });

    it('refuses what JSON cannot carry', () => {
        const cyclic: Record<string, unknown> = {};
        cyclic.self = cyclic;
        for (const [state, problem] of [[cyclic, 'circular'], [{ n: NaN }, 'finite'], [new Date(), 'plain JSON'], [{ n: 1n }, 'bigint']] as const) {
            expect(checkDecisionRequest({ state, questions: {} })).toEqual({ errors: [expect.stringContaining(problem)] });
        }
    });

    it('reads worktree requests as before', () => {
        for (const { request, answer } of golden.worktree) expect(parseWorktreeRequest(request)).toEqual(answer);
    });
});

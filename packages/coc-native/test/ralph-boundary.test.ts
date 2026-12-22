/**
 * N-API boundary tests for the Ralph loop logic.
 *
 * `rust/core/tests/ralph.rs` pins the Rust core against the TypeScript it
 * replaced. This replays the same golden through the wrapper, so the
 * crossing (key order, keys set to `undefined`, `adapterContext` identity,
 * this engine's `JSON.parse` messages, the default clock) is checked as
 * callers see it.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    buildFinalCheckPrompt,
    buildRalphIterationPrompt,
    buildRalphSubmitPrompt,
    buildRalphSynthesisPrompt,
    decideRalphFinalCheckActions,
    decideRalphIterationActions,
    formatHumanInputSection,
    formatProgressSection,
    loadNativeRalph,
    parseProgressSections,
    parseRalphSubmitResult,
    RALPH_SYNTHESIS_HINT_MAX_LENGTH,
} from '../src/ralph';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: { cases: Array<{ fn: string; input: any; output: string; divergence?: string }> } = JSON.parse(
    readFileSync(join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'ralph', 'golden.json'), 'utf8'),
);

const UNDEF = { $undefined: true };
const render = (value: unknown) => JSON.stringify(value, (_k, v) => (v === undefined ? UNDEF : v));

/** The exported functions, called the way the pre-port TypeScript was. */
const exported: Record<string, (input: any) => unknown> = {
    formatProgressSection: input => formatProgressSection(input),
    parseProgressSections: input => parseProgressSections(input.md),
    formatHumanInputSection: input => formatHumanInputSection(input.input, input.request),
    buildRalphIterationPrompt: input => buildRalphIterationPrompt(input),
    buildFinalCheckPrompt: input => buildFinalCheckPrompt(input),
    buildRalphSubmitPrompt: input => buildRalphSubmitPrompt(input),
    parseRalphSubmitResult: input => parseRalphSubmitResult(input.text),
    decideRalphIterationActions: input => decideRalphIterationActions(input),
    decideRalphFinalCheckActions: input => decideRalphFinalCheckActions(input),
    buildRalphSynthesisPrompt: input => buildRalphSynthesisPrompt(input),
};

afterEach(() => {
    vi.useRealTimers();
});

describe('Ralph capability', () => {
    it('replays the golden through the wrapper, keys in order', () => {
        const cases = golden.cases.filter(c => c.fn in exported && !c.divergence);
        expect(cases.length).toBeGreaterThan(180);
        for (const c of cases) {
            expect(render(exported[c.fn](structuredClone(c.input))), `${c.fn} ${JSON.stringify(c.input).slice(0, 200)}`).toBe(c.output);
        }
    });

    it('drops the half of a surrogate pair a hint cut would leave', () => {
        const hint = 'h'.repeat(RALPH_SYNTHESIS_HINT_MAX_LENGTH - 1) + '😀 tail';
        expect(buildRalphSynthesisPrompt({ extraGuidance: hint }).endsWith(`\n${'h'.repeat(RALPH_SYNTHESIS_HINT_MAX_LENGTH - 1)}…`)).toBe(true);
    });

    it('keeps the hint cap in step with the native one', () => {
        expect(loadNativeRalph().ralphSynthesisHintMaxLength()).toBe(RALPH_SYNTHESIS_HINT_MAX_LENGTH);
    });

    it('passes adapterContext through by identity on every action', () => {
        const adapterContext = { scheduleId: 's1', marker: Symbol('kept') };
        const iteration = decideRalphIterationActions({
            responseText: 'RALPH_PROGRESS:\nDid it\nRALPH_COMPLETE',
            taskId: 't',
            processId: 'p',
            adapterContext,
        });
        expect(iteration.actions.length).toBeGreaterThan(1);
        for (const action of iteration.actions) expect(action.adapterContext).toBe(adapterContext);

        const finalCheck = decideRalphFinalCheckActions({
            responseText: 'no marker',
            taskId: 't',
            processId: 'p',
            checkIndex: 1,
            loopIndex: 1,
            sourceIteration: 1,
            maxGapFixLoops: 1,
            adapterContext,
        });
        for (const action of finalCheck.actions) expect(action.adapterContext).toBe(adapterContext);
    });

    it('keeps keys set to undefined, so spreading a patch clears them', () => {
        const decision = decideRalphFinalCheckActions({
            responseText: 'no marker',
            taskId: 't',
            processId: 'p',
            checkIndex: 1,
            loopIndex: 1,
            sourceIteration: 1,
            maxGapFixLoops: 1,
            nowIso: '2026-01-01T00:00:00.000Z',
        });
        const repair = decision.actions.find(a => a.type === 'requestFinalCheckRepair');
        expect(repair && 'pendingRecord' in repair && Object.keys(repair.pendingRecord)).toContain('completedAt');
        expect({ completedAt: 'old', ...(repair as any).pendingRecord }.completedAt).toBeUndefined();
    });

    it('stamps the decision with the current time when no clock is given', () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(Date.UTC(2026, 11, 22, 9));
        const decision = decideRalphFinalCheckActions({
            responseText: 'no marker',
            taskId: 't',
            processId: 'p',
            checkIndex: 1,
            loopIndex: 1,
            sourceIteration: 1,
            maxGapFixLoops: 1,
        });
        expect(decision.progressSection).toContain('## Final Check 1 - RESULT FORMAT REPAIR REQUESTED - 2026-12-22T09:00:00.000Z');
    });

    it('reports malformed agent JSON with this engine\'s JSON.parse message', () => {
        const raw = '{"status": "submitted",}';
        let expected = '';
        try {
            JSON.parse(raw);
        } catch (err) {
            expected = (err as Error).message;
        }
        expect(parseRalphSubmitResult(`RALPH_SUBMIT_RESULT ${raw}`)).toEqual({ status: 'unparseable', error: `Malformed JSON: ${expected}` });
    });
});

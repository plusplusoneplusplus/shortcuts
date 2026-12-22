/**
 * N-API boundary tests for coc's PR trigger decisions.
 *
 * `rust/core/tests/triggers.rs` pins the Rust core against the TypeScript it
 * replaced. This replays the same golden through the wrapper, so the
 * crossing (optional fields, `null` step conclusions, NaN/Infinity limits,
 * record key order of the next monitor event, the log/rerun request loop)
 * is checked as callers see it. The next event is compared as JSON text,
 * so its key order is pinned too; the rest of an outcome is compared deeply.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
    buildCiInfraSection,
    buildConflictGaveUpNotice,
    buildConflictHeadsUp,
    buildInfraRerunNote,
    classifyCiInfraFailure,
    collectFailingRuns,
    evaluateCiFailure,
    failedBeforeCheckout,
    jobFailureExcerpt,
    matchInfraSignature,
    parseGithubActionsRun,
    perJobLineBudget,
    truncateToLastLines,
    withCiInfraSection,
    type CiFailureMonitorState,
} from '../src/triggers';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(
    readFileSync(join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'triggers', 'golden.json'), 'utf8'),
);

/** JSON round trip: drops `undefined` fields the way the golden's writer did. */
const json = (value: unknown): unknown => (value === undefined ? null : JSON.parse(JSON.stringify(value)));
const opt = <T>(value: T | null): T | undefined => (value === null ? undefined : value);

describe('CI infrastructure classifier', () => {
    it.each(golden.classifier.map((c: any, i: number) => [i, c]))('case %i', (_i, c: any) => {
        expect(classifyCiInfraFailure(c.evidence) ?? null).toBe(c.classify);
        expect(matchInfraSignature(c.evidence.log) ?? null).toBe(c.match);
        expect(failedBeforeCheckout(c.evidence.steps)).toBe(c.beforeCheckout);
    });
});

describe('failure log helpers', () => {
    it('parses GitHub Actions run URLs', () => {
        for (const c of golden.parse) expect(json(parseGithubActionsRun(opt(c.url))), c.url).toEqual(c.run);
    });
    it('collects the failing runs in order', () => {
        for (const c of golden.collect) {
            const checks = c.urls.map((url: string | null) => (url === null ? {} : { detailsUrl: url }));
            expect(json(collectFailingRuns(checks))).toEqual(c.runs);
        }
    });
    it('keeps the last lines', () => {
        for (const c of golden.truncate) {
            const result = c.max === null ? truncateToLastLines(c.text) : truncateToLastLines(c.text, Number(c.max));
            expect(result, `${JSON.stringify(c.text)} / ${c.max}`).toBe(c.result);
        }
    });
    it('cuts a job log to its failure', () => {
        for (const c of golden.excerpt) expect(jobFailureExcerpt(c.log, Number(c.max)), `${JSON.stringify(c.log)} / ${c.max}`).toBe(c.result);
    });
    it('splits the line budget', () => {
        for (const c of golden.budget) {
            expect(String(perJobLineBudget(Number(c.jobs), Number(c.maxLines), Number(c.maxJobLines)))).toBe(c.result);
        }
    });
});

describe('prompt texts', () => {
    it.each(golden.prompts.map((c: any, i: number) => [i, c.kind, c]))('case %i (%s)', (_i, kind, c: any) => {
        const a = c.args;
        const text = kind === 'gaveUp' ? buildConflictGaveUpNotice(a)
            : kind === 'headsUp' ? buildConflictHeadsUp(a)
                : kind === 'infraSection' ? buildCiInfraSection(a)
                    : kind === 'rerunNote' ? buildInfraRerunNote(a.jobs)
                        : withCiInfraSection(a.prompt, a.section);
        expect(text).toBe(c.text);
    });
});

describe('ci-failure evaluator', () => {
    it.each(golden.evaluator.map((c: any) => [c.name, c]))('%s', async (_name, c: any) => {
        const calls: { logs: string[][]; reruns: { run: unknown; answer: unknown }[] } = { logs: [], reruns: [] };
        let rerunIndex = 0;
        const result = await evaluateCiFailure({
            event: structuredClone(c.event) as CiFailureMonitorState,
            snapshot: structuredClone(c.snapshot),
            inFlight: c.inFlight,
            manualCi: c.manualCi,
            now: c.now,
            ...(c.logs.kind === 'none' ? {} : {
                fetchLogs: async failingChecks => {
                    calls.logs.push(failingChecks.map(check => check.id));
                    if (c.logs.kind === 'throws') throw new Error('boom');
                    if (c.logs.kind === 'undefined') return undefined;
                    return structuredClone(c.logs.value);
                },
            }),
            ...(c.rerun.kind === 'none' ? {} : {
                rerun: async run => {
                    const answer = c.rerun.answers[rerunIndex++ % c.rerun.answers.length];
                    calls.reruns.push({ run: json(run), answer });
                    if (answer === 'throws') throw new Error('nope');
                    return answer;
                },
            }),
        });
        expect(calls).toEqual(c.calls);
        expect(json(result)).toEqual(c.outcome);
        expect(JSON.stringify(result.event)).toBe(JSON.stringify(c.outcome.event));
    });
});

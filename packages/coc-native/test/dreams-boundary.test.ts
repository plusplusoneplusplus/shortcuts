/**
 * N-API boundary tests for coc's dreams.
 *
 * `rust/core/tests/dreams.rs` pins the Rust core against the TypeScript it
 * replaced. This replays the same golden through the wrapper, so the
 * crossing is checked as callers see it: store answers and errors
 * (`DreamCandidatePrefilterError` with its reasons), the stored lists' JSON
 * text (key order included), the prompts, the parsed answers, the
 * selection pieces and the idle check.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
    applyDreamCriticResponse,
    buildDreamAnalysisPrompt,
    buildDreamConversation,
    buildDreamCriticPrompt,
    buildDreamDedupFingerprint,
    checkDreamIdleReadiness,
    DreamCandidatePrefilterError,
    DreamStore,
    normalizeDreamAnalysisCandidates,
    parseDreamCriticResponse,
    planDreamSelection,
    prefilterDreamCandidate,
    resolveDreamLimits,
    screenDreamEntry,
    type DreamSelectionSkip,
} from '../src/dreams';
import { NativeDatabase } from '../src/sqlite';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(
    readFileSync(join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'dreams', 'golden.json'), 'utf8'),
);

/** JSON round trip: drops `undefined` fields the way the golden's writer did. */
const json = (value: unknown): unknown => (value === undefined ? null : JSON.parse(JSON.stringify(value)));

/** Compared as JSON text, so key order counts. */
const text = (value: unknown): string => JSON.stringify(json(value));

describe('dream candidates', () => {
    it('prefilters like the TypeScript did', () => {
        for (const testCase of golden.prefilter) {
            expect(text(prefilterDreamCandidate(testCase.input)), JSON.stringify(testCase.input)).toBe(text(testCase.result));
        }
    });

    it('fingerprints like the TypeScript did', () => {
        for (const testCase of golden.fingerprints) {
            expect(buildDreamDedupFingerprint(testCase.input)).toBe(testCase.fingerprint);
        }
    });
});

describe('DreamStore', () => {
    for (const scenario of golden.store) {
        it(`replays "${scenario.name}"`, async () => {
            const db = new NativeDatabase(':memory:');
            try {
                const store = new DreamStore({ db });
                const rows = db.prepare("SELECT workspace_id, id, json FROM documents WHERE collection = 'dreams' ORDER BY workspace_id, id");
                for (const [index, step] of scenario.steps.entries()) {
                    const what = `${scenario.name} #${index} ${step.op}`;
                    if (step.op === 'seed') {
                        db.prepare("INSERT OR REPLACE INTO documents (collection, workspace_id, id, json, updated_at) VALUES ('dreams', ?, ?, ?, 0)")
                            .run(step.workspaceId, step.id, step.json);
                        continue;
                    }
                    store.setClockForTesting(step.nowMs, step.suffixes);
                    let result: unknown;
                    let error: any;
                    try {
                        result = await (store as any)[step.op](...step.args);
                    } catch (e) {
                        error = e;
                    }
                    if (step.error) {
                        expect(error?.message, what).toBe(step.error.message);
                        if (step.error.reasons) {
                            expect(error, what).toBeInstanceOf(DreamCandidatePrefilterError);
                            expect(error.reasons, what).toEqual(step.error.reasons);
                        } else {
                            expect(error, what).not.toBeInstanceOf(DreamCandidatePrefilterError);
                        }
                    } else {
                        expect(error, what).toBeUndefined();
                        expect(text(result), what).toBe(text(step.result));
                    }
                    const actualRows = (rows.all() as any[]).map(row => [row.workspace_id, row.id, row.json]);
                    const expectedRows = step.rows.map((row: any) => [row.workspace_id, row.id, row.json]);
                    expect(actualRows, `${what} rows`).toEqual(expectedRows);
                }
            } finally {
                db.close();
            }
        });
    }

    it('reports run changes to the hook and swallows its errors', async () => {
        const db = new NativeDatabase(':memory:');
        try {
            const seen: string[] = [];
            const store = new DreamStore({
                db,
                onRunChanged: run => {
                    seen.push(run.status);
                    throw new Error('hook failed');
                },
            });
            const run = await store.createRun({ workspaceId: 'ws', trigger: 'manual' });
            await store.completeRun('ws', run.id, { sourceRanges: [] });
            await expect(store.failRun('ws', run.id, { error: 'late' })).rejects.toThrow(/only running dream runs/);
            expect(seen).toEqual(['running', 'completed']);
            expect(run.id).toMatch(/^dream-run-\d+-[0-9a-z]{6}$/);
            expect(Date.parse(run.startedAt)).not.toBeNaN();
        } finally {
            db.close();
        }
    });
});

describe('dream prompts and answers', () => {
    it('builds the prompts the TypeScript built', () => {
        for (const testCase of golden.analysisPrompts) {
            expect(buildDreamAnalysisPrompt(testCase.input)).toBe(testCase.prompt);
        }
        for (const testCase of golden.criticPrompts) {
            expect(buildDreamCriticPrompt(testCase.input)).toBe(testCase.prompt);
        }
    });

    it('parses the analyzer and critic answers the TypeScript parsed', () => {
        for (const testCase of golden.normalize) {
            if (testCase.error) {
                expect(() => normalizeDreamAnalysisCandidates(testCase.raw, testCase.options)).toThrow(testCase.error);
            } else {
                expect(text(normalizeDreamAnalysisCandidates(testCase.raw, testCase.options))).toBe(text(testCase.result));
            }
        }
        for (const testCase of golden.critic) {
            if (testCase.error) {
                expect(() => parseDreamCriticResponse(testCase.raw)).toThrow(testCase.error);
            } else {
                expect(text(parseDreamCriticResponse(testCase.raw))).toBe(text(testCase.decisions));
            }
        }
    });

    it('applies the critic answer as the analyzer run did', () => {
        for (const testCase of golden.analyze) {
            if (testCase.requests.length < 2 || testCase.error) continue;
            const candidates = normalizeDreamAnalysisCandidates(testCase.responses[0], {
                workspaceId: testCase.options.workspaceId.trim(),
                ...(testCase.options.runId ? { runId: testCase.options.runId } : {}),
                allowedSourceRanges: testCase.options.selection.conversations.flatMap((c: any) => c.sourceRanges),
                confidenceThreshold: testCase.options.confidenceThreshold,
                maxCandidates: testCase.options.maxCandidates,
            }).candidates;
            const critic = applyDreamCriticResponse(candidates, testCase.responses[1]);
            expect(text(critic.accepted), testCase.name).toBe(text(testCase.result.candidates));
        }
    });
});

describe('dream selection', () => {
    for (const testCase of golden.selection.filter((c: any) => c.mode !== 'processes')) {
        it(`selects like the TypeScript did: ${testCase.name}`, () => {
            const run = () => {
                const plan = planDreamSelection(testCase.options);
                const skipped: Record<DreamSelectionSkip, number> = {
                    wrongWorkspace: 0, nonCompleted: 0, archived: 0, missingProcess: 0, noVisibleTurns: 0, fullyCovered: 0,
                };
                const conversations: unknown[] = [];
                for (const { entry, turns } of testCase.processes) {
                    const screened = screenDreamEntry(plan.workspaceId, entry);
                    if (screened) { skipped[screened] += 1; continue; }
                    if (!turns) { skipped.missingProcess += 1; continue; }
                    const outcome = buildDreamConversation(plan.workspaceId, entry, turns, plan.coveredRanges.get(entry.id) ?? []);
                    if ('skip' in outcome) { skipped[outcome.skip] += 1; continue; }
                    conversations.push(outcome.conversation);
                    if (conversations.length >= plan.limit) break;
                }
                return { workspaceId: plan.workspaceId, conversations, scannedProcessCount: testCase.processes.length, skipped };
            };
            if (testCase.error) {
                expect(run).toThrow(testCase.error);
            } else {
                expect(text(run())).toBe(text(testCase.result));
            }
        });
    }
});

describe('dream idle check and limits', () => {
    it('decides idleness like the TypeScript did', () => {
        for (const testCase of golden.idle) {
            if (!testCase.latest) continue;
            const latest = testCase.latest;
            const result = checkDreamIdleReadiness({
                workspaceId: 'ws-1',
                ...(testCase.options.minIdleMs !== undefined ? { minIdleMs: testCase.options.minIdleMs } : {}),
                ...(testCase.defaultMinIdleMs !== null ? { defaultMinIdleMs: testCase.defaultMinIdleMs } : {}),
                nowMs: testCase.nowMs,
                tasks: testCase.tasks.map((task: any) => ({ status: task.status, repoId: task.repoId, payloadWorkspaceId: task.payload?.workspaceId })),
                runningChats: testCase.running.map((chat: any) => ({ processId: chat.id, turns: chat.turns })),
                latestActivityAt: latest.activityAt ?? latest.lastEventAt ?? latest.endTime ?? latest.startTime,
            });
            expect(text(result), testCase.name).toBe(text(testCase.result));
        }
    });

    it('resolves the run and scheduler limits', () => {
        expect(resolveDreamLimits({})).toEqual({ conversationLimit: 20, idleCheckIntervalMs: 300_000 });
        expect(resolveDreamLimits({ conversationLimit: 0.2, idleCheckIntervalMs: 5 })).toEqual({ conversationLimit: 1, idleCheckIntervalMs: 1000 });
        expect(resolveDreamLimits({ conversationLimit: Number.NaN, defaultConversationLimit: 9, idleCheckIntervalMs: Infinity }))
            .toEqual({ conversationLimit: 9, idleCheckIntervalMs: 300_000 });
    });
});

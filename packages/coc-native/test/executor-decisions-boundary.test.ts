/**
 * N-API boundary tests for the executors' decisions.
 *
 * `rust/core/tests/executor_decisions.rs` pins the Rust core against the
 * TypeScript it replaced (coc `server/executors/{conversation-handoff,
 * prompt-builder,skill-config-resolver}.ts`). This replays the same golden
 * through the `executor-decisions` wrapper, so the turn slimming and the
 * JSON shapes are checked too. coc's `skill-config-golden.test.ts` replays
 * the skill-config scenarios end to end.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { describe, expect, it } from 'vitest';

import * as decisions from '../src/executor-decisions';
import * as policies from '../src/executor-policies';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'executor_decisions', 'golden.json'), 'utf8'),
);

describe('conversation handoff', () => {
    it('renders what the TypeScript rendered', () => {
        for (const c of golden.handoff) {
            const input = { ...c.input };
            // Full turns cross: the wrapper slims them.
            expect(decisions.buildConversationHandoff(input) ?? null).toBe(c.out);
        }
    });

    it('answers the old budgets, estimates and marker checks', () => {
        for (const c of golden.handoffBudgets) {
            expect(decisions.resolveHandoffTokenBudget(c.contextWindow ?? undefined, c.extended)).toBe(c.out);
            if (c.extended) expect(decisions.resolveExtendedHandoffTokenBudget(c.contextWindow ?? undefined)).toBe(c.out);
        }
        expect(decisions.resolveHandoffTokenBudget(Number.NaN)).toBe(golden.handoffConstants.UNKNOWN_WINDOW_HANDOFF_TOKENS);
        expect(decisions.resolveHandoffTokenBudget(Number.POSITIVE_INFINITY, true)).toBe(golden.handoffConstants.EXTENDED_UNKNOWN_WINDOW_HANDOFF_TOKENS);
        for (const c of golden.handoffEstimates) expect(decisions.estimateHandoffTokens(c.text)).toBe(c.out);
        for (const c of golden.handoffOmitted) expect(decisions.conversationHandoffOmittedHistory(c.text ?? undefined)).toBe(c.out);
        expect({ ...decisions.CONVERSATION_HANDOFF_CONSTANTS }).toEqual(golden.handoffConstants);
    });

    it('reads images as their count and ignores the rest of a turn', () => {
        const out = decisions.buildConversationHandoff({
            turns: [
                { role: 'user', content: 'look', turnIndex: 0, images: [{ data: 'x'.repeat(10_000) }, {}], timeline: [{ big: true }] } as any,
                { role: 'assistant', content: 'ok', turnIndex: 1, provider: 'codex' },
            ],
            cutoffTurnIndex: 2,
            targetProvider: 'claude',
        });
        expect(out).toContain(`[User]: look\n${decisions.CONVERSATION_HANDOFF_CONSTANTS.IMAGE_MARKER}\n${decisions.CONVERSATION_HANDOFF_CONSTANTS.IMAGE_MARKER}\n[Assistant (codex)]: ok`);
    });
});

describe('tool preferences', () => {
    it('keeps the tools and guidance the TypeScript kept', () => {
        for (const c of golden.toolPreferences) {
            const addons = c.addons.map(([names, suffix]: [string[], string]) => ({ tools: names.map(name => ({ name, extra: 1 })), suffix }));
            const res = decisions.applyLlmToolPreferences(addons, c.disabled ?? undefined);
            expect(res.tools.map(tool => tool.name)).toEqual(c.tools);
            expect(res.toolGuidance).toBe(c.toolGuidance);
            // The caller's tool objects come back.
            for (const tool of res.tools) expect(addons.some((a: any) => a.tools.includes(tool))).toBe(true);
        }
    });

    it('throws the old ask_user conflict', () => {
        for (const c of golden.askUserConflict) {
            const run = () => decisions.assertNoAskUserConflict({
                tools: c.tools?.map((name: string) => ({ name })),
                onUserInputRequest: c.native ? () => undefined : undefined,
            });
            if (c.error) expect(run).toThrow(c.error);
            else expect(run).not.toThrow();
        }
    });

    it('keeps the web search guidance', () => {
        expect(decisions.webSearchGuidanceSuffix()).toBe(golden.webSearchSuffix);
    });
});

describe('skill sources', () => {
    it('reads and checks the global disabled list', () => {
        expect(decisions.globalDisabledSkillsFromPreferences({ globalDisabledSkills: ['a', 'b'] }, true)).toEqual(['a', 'b']);
        expect(decisions.globalDisabledSkillsFromPreferences({ globalDisabledSkills: ['a', 3] }, false)).toEqual(['a', 3]);
        expect(decisions.globalDisabledSkillsFromPreferences(null, false)).toEqual([]);
        expect(decisions.globalDisabledSkillsFromPreferences({}, true)).toEqual([]);
        for (const bad of [null, [], 7, 'x', { globalDisabledSkills: 'a' }, { globalDisabledSkills: ['a', 1] }]) {
            expect(() => decisions.globalDisabledSkillsFromPreferences(bad, true)).toThrow('Invalid global disabled skill configuration.');
        }
    });

    it('merges names once each, first occurrence first', () => {
        expect(decisions.mergeSkillNames(['c', 'b'], ['b', 'a', 'b'])).toEqual(['c', 'b', 'a']);
        expect(decisions.mergeSkillNames(undefined, [])).toEqual([]);
    });

    it('builds the unified layers', () => {
        expect(decisions.unifiedSkillLayers(['p'], ['x', '', 'x', 'p'], ['g'], false)).toEqual({
            pluginDirs: ['x', 'p'],
            globalDirs: [],
            unifiedDirs: ['p', 'x'],
        });
    });
});

// ----------------------------------------------------------------------------
// turn-golden.json: coc's pre-port chat-turn-context-builder,
// process-lifecycle-runner and title-generator TypeScript.
// ----------------------------------------------------------------------------

const turnGolden: any = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'executor_decisions', 'turn-golden.json'), 'utf8'),
);

describe('chat turn context', () => {
    it('serves the old guidance texts', () => {
        expect({ ...decisions.TURN_CONTEXT_GUIDANCE }).toEqual(turnGolden.guidance);
    });

    it('assembles the tool guidance and prompt prefix the TypeScript did', () => {
        for (const c of turnGolden.toolGuidance) {
            const input = { ...c.input, canvasExtensions: c.input.canvasExtensions ?? undefined };
            expect(decisions.buildTurnContextText(input)).toEqual(c.out);
        }
    });

    it('answers the browser command and note', () => {
        for (const c of turnGolden.browserRequested) expect(decisions.browserModeRequested(c.query ?? undefined)).toBe(c.out);
        for (const c of turnGolden.browserPrompt) expect(decisions.browserModePrompt(c.guidance ?? undefined)).toBe(c.out);
    });

    it('decides when the thread list goes out in full', () => {
        for (const c of turnGolden.digest) {
            const state = c.state === '__undefined__' ? undefined : c.state;
            expect(decisions.projectThreadsDigestIsFull({
                state, sessionCarriesHistory: c.sessionCarriesHistory, turns: c.turns, compaction: c.compaction ?? undefined,
            })).toBe(c.out);
        }
    });
});

describe('process lifecycle', () => {
    it('finds the plan file and checks plan paths', () => {
        for (const c of turnGolden.planFile) expect(decisions.scanTurnsForPlanFile(c.turns) ?? null).toBe(c.out);
        for (const c of turnGolden.planFilePath) expect(decisions.asPlanFilePath(c.value) ?? null).toBe(c.out);
        expect(decisions.asPlanFilePath(undefined) ?? null).toBe(turnGolden.planFilePathUndefined);
    });

    it('settles statuses and token fields as the TypeScript did', () => {
        for (const c of turnGolden.settled) {
            expect(decisions.settledTurnStatus(c.outcome, c.status ?? undefined, c.cancelRequested) ?? null).toBe(c.out);
        }
        for (const status of ['completed', 'failed', 'cancelled', 'running', 'cancelling']) {
            expect(decisions.isTerminalProcessStatus(status)).toBe(turnGolden.terminalStatuses.includes(status));
        }
        expect(decisions.isTerminalProcessStatus(undefined)).toBe(false);
        for (const c of turnGolden.tokenUpdates) {
            const out = decisions.finishedTurnTokenUpdates(c.current, c.tokenUsage);
            expect(JSON.parse(JSON.stringify(out))).toEqual(c.out);
        }
    });

    it('keeps the old key order and undefined slots of the cumulative usage', () => {
        const out = decisions.finishedTurnTokenUpdates({ cumulativeTokenUsage: { inputTokens: 1 } }, {
            inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, totalTokens: 10, turnCount: 1,
        }) as any;
        expect(Object.keys(out.cumulativeTokenUsage)).toEqual([
            'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalTokens', 'turnCount',
            'cost', 'actualUsdCost', 'duration', 'tokenLimit', 'currentTokens', 'systemTokens', 'toolDefinitionsTokens', 'conversationTokens',
        ]);
        expect(out.cumulativeTokenUsage.cost).toBeUndefined();
        const prev = { inputTokens: 9 };
        expect(decisions.finishedTurnTokenUpdates({ cumulativeTokenUsage: prev }, undefined).cumulativeTokenUsage).toBe(prev);
    });

    it('puts dream ids on the metadata and words follow-up failures', () => {
        for (const c of turnGolden.dream) {
            expect(decisions.updateDreamMetadataFromResult(c.metadata, c.result ?? undefined) ?? null).toEqual(c.out);
        }
        for (const c of turnGolden.followUpFailure) {
            expect(decisions.followUpFailureError(c.process ?? undefined)?.message ?? null).toBe(c.out);
        }
    });
});

describe('title policy', () => {
    it('names the provider and model the TypeScript did', () => {
        for (const c of turnGolden.titlePolicy) {
            const { provider, ...policy } = policies.titleGenerationPolicy(c.provider);
            expect(provider).toBe(c.titleProvider);
            expect(policy).toEqual(c.out);
        }
        expect(() => policies.titleGenerationPolicy('other')).toThrow();
        for (const c of turnGolden.titleModelMismatch) {
            expect(policies.titleModelMismatch(c.effectiveModel ?? undefined, c.expected) ?? null).toBe(c.out);
        }
    });
});

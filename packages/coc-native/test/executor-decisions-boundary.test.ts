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

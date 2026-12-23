#!/usr/bin/env node
// Records what the pre-port TypeScript of coc `server/executors/
// {conversation-handoff,prompt-builder,skill-config-resolver}.ts` did, as
// golden.json. Bundle each pre-port file first, into a directory where
// `@plusplusoneplusplus/*` resolves (e.g. `packages/coc/.golden-tmp`):
//   esbuild packages/coc/src/server/executors/<file>.ts --bundle \
//     --platform=node --format=cjs --external:@plusplusoneplusplus/* \
//     --external:zod --external:better-sqlite3 --outfile=<dir>/<file>.js
//   node generate-golden.cjs <dir>
//
// Sections:
// - handoff: `buildConversationHandoff` inputs and the rendered block, plus
//   the budget, token estimate and omitted-history checks.
// - toolPreferences: `applyLlmToolPreferences` on tool names per addon.
// - askUserConflict / webSearchSuffix: the ask_user conflict check and the
//   `tavily_web_search` guidance suffix.
// - skillConfig: `resolveSkillConfig` temp-folder scenarios (preferences
//   file, workspace and forwarded disabled skills, unified layers); paths are
//   written relative to `<root>` and the bundled skills folder is `<bundled>`.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const dist = process.argv[2];
if (!dist) throw new Error('usage: generate-golden.cjs <dir with the pre-port bundles>');

const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-executor-decisions-home-')));
process.env.HOME = home;
process.env.USERPROFILE = home;

const load = name => require(path.resolve(dist, `${name}.js`));
const handoff = load('conversation-handoff');
const prompts = load('prompt-builder');
const skills = load('skill-config-resolver');
const forge = require(require.resolve('@plusplusoneplusplus/forge', { paths: [path.resolve(dist)] }));

const clean = value => JSON.parse(JSON.stringify(value ?? null));
const out = {};

// ----------------------------------------------------------------------------
// Conversation handoff
// ----------------------------------------------------------------------------
const t = (turnIndex, role, content, extra = {}) => ({ role, content, turnIndex, timestamp: '2026-01-01T00:00:00.000Z', timeline: [], ...extra });
const convo = (pairs, size = 40, start = 0) => {
    const turns = [];
    for (let i = 0; i < pairs; i++) {
        turns.push(t(start + i * 2, 'user', `u${i} `.padEnd(size, 'x')));
        turns.push(t(start + i * 2 + 1, 'assistant', `a${i} `.padEnd(size, 'y')));
    }
    return turns;
};
const big = n => 'z'.repeat(n);
const HANDOFF = [
    { turns: [], targetProvider: 'claude' },
    { targetProvider: 'claude' },
    { turns: [t(0, 'user', 'only the current message')], targetProvider: 'codex' },
    { turns: [t(0, 'user', 'hello'), t(1, 'assistant', 'hi there', { provider: 'copilot' })], targetProvider: 'claude' },
    { turns: [t(0, 'user', 'hello'), t(1, 'assistant', 'hi there', { provider: 'copilot' }), t(2, 'user', 'next')], targetProvider: 'claude' },
    { turns: [t(0, 'user', 'hello'), t(1, 'assistant', 'hi there'), t(2, 'user', 'next')], cutoffTurnIndex: 2, targetProvider: 'codex' },
    { turns: [t(0, 'user', 'hello'), t(1, 'assistant', 'hi there'), t(2, 'user', 'next')], cutoffTurnIndex: 3, targetProvider: 'codex' },
    { turns: [t(0, 'user', 'hello'), t(1, 'assistant', 'hi')], cutoffTurnIndex: 0, targetProvider: 'codex' },
    { turns: [t(2, 'user', 'c'), t(0, 'user', 'a'), t(1, 'assistant', 'b')], cutoffTurnIndex: 3, targetProvider: 'copilot' },
    { turns: [t(0, 'user', 'look', { images: ['a.png', 'b.png'] }), t(1, 'assistant', 'nice', { images: [] }), t(2, 'user', 'x', { images: ['c.png'] })], cutoffTurnIndex: 3, targetProvider: 'claude' },
    { turns: [t(0, 'user', 'a', { deletedAt: '2026-01-02' }), t(1, 'assistant', 'b'), t(2, 'user', '/compact', { displayOnly: true }), t(3, 'assistant', 'streaming', { streaming: true }), t(4, 'assistant', 'stopped', { interrupted: true }), t(5, 'user', '   '), t(6, 'assistant', 42), t(7, 'user', 'real')], cutoffTurnIndex: 8, targetProvider: 'claude' },
    { turns: [t(0, 'user', 'a'), t(1, 'assistant', 'b'), t(2, 'user', 'c'), t(3, 'assistant', 'd', { streaming: true })], targetProvider: 'claude' },
    { turns: [t(0, 'user', 'a'), t(1, 'assistant', 'b'), t(2, 'user', 'c'), t(3, 'user', 'notice', { displayOnly: true })], targetProvider: 'claude' },
    { turns: [t(0, 'user', 'a'), t(1, 'assistant', 'b'), t(2, 'user', 'c', { deletedAt: 1 })], targetProvider: 'claude' },
    { turns: [t(0, 'user', 'a', { displayOnly: true })], targetProvider: 'claude' },
    { turns: [t(0, 'user', 'old'), t(1, 'assistant', 'done', { compactionSummary: '  SUMMARY ONE  ' }), t(2, 'user', 'new'), t(3, 'assistant', 'ok', { compactionSummary: 'SUMMARY TWO' })], cutoffTurnIndex: 4, targetProvider: 'claude' },
    { turns: [t(0, 'user', 'old'), t(1, 'assistant', 'done', { compactionSummary: 'S1' }), t(2, 'user', 'new'), t(3, 'assistant', 'ok', { compactionSummary: 'S2' })], cutoffTurnIndex: 3, targetProvider: 'claude' },
    { turns: [t(0, 'user', 'old'), t(1, 'assistant', 'done', { compactionSummary: 'S1', deletedAt: 'x' })], cutoffTurnIndex: 2, targetProvider: 'claude' },
    { turns: [t(0, 'user', 'x', { displayOnly: true, compactionSummary: 'ONLY SUMMARY' })], cutoffTurnIndex: 1, targetProvider: 'codex' },
    { turns: [t(0, 'user', 'x', { compactionSummary: '   ' })], cutoffTurnIndex: 0, targetProvider: 'codex' },
    { turns: [t(0, 'user', 'x', { compactionSummary: big(500) }), t(1, 'assistant', 'y')], cutoffTurnIndex: 2, targetProvider: 'codex', contextWindow: 400 },
    { turns: convo(10, 40), cutoffTurnIndex: 20, targetProvider: 'claude', contextWindow: 200 },
    { turns: convo(10, 40), cutoffTurnIndex: 20, targetProvider: 'claude', contextWindow: 120 },
    { turns: convo(10, 40), cutoffTurnIndex: 20, targetProvider: 'claude', contextWindow: 4 },
    { turns: convo(10, 40), cutoffTurnIndex: 20, targetProvider: 'claude', contextWindow: 1 },
    { turns: convo(10, 40), cutoffTurnIndex: 19, targetProvider: 'claude', contextWindow: 200 },
    { turns: convo(30, 400), cutoffTurnIndex: 60, targetProvider: 'codex', contextWindow: 10000 },
    { turns: convo(30, 400), cutoffTurnIndex: 60, targetProvider: 'codex', contextWindow: 10000, extendedBudget: true },
    { turns: [t(0, 'user', 'goal'), t(1, 'assistant', big(2000)), t(2, 'user', 'small'), t(3, 'assistant', 'small')], cutoffTurnIndex: 4, targetProvider: 'claude', contextWindow: 400 },
    { turns: [t(0, 'user', 'goal'), t(1, 'assistant', 'a'), t(2, 'user', big(3000)), t(3, 'assistant', big(3000))], cutoffTurnIndex: 4, targetProvider: 'claude', contextWindow: 2000 },
    { turns: [t(0, 'assistant', 'greeting'), t(1, 'assistant', 'more'), t(2, 'assistant', 'last')], cutoffTurnIndex: 3, targetProvider: 'claude' },
    { turns: [t(0, 'user', big(400)), t(1, 'assistant', 'a'), t(2, 'user', 'b'), t(3, 'assistant', 'c'), t(4, 'user', 'd'), t(5, 'assistant', 'e')], cutoffTurnIndex: 6, targetProvider: 'claude', contextWindow: 100 },
    { turns: [t(0, 'user', 'unicodé ✓ — ' + 'é'.repeat(300)), t(1, 'assistant', 'ok')], cutoffTurnIndex: 2, targetProvider: 'claude', contextWindow: 200 },
    { turns: [t(0, 'user', 'q'), t(1, 'assistant', big(100))], cutoffTurnIndex: 2, targetProvider: 'claude', contextWindow: 0 },
    { turns: [t(0, 'user', 'q'), t(1, 'assistant', big(100))], cutoffTurnIndex: 2, targetProvider: 'claude', contextWindow: -5 },
    { turns: [t(0, 'user', 'q'), t(1, 'assistant', 'r')], cutoffTurnIndex: 2, targetProvider: 'claude', contextWindow: 1000, extendedBudget: false },
    { turns: [t(0, 'user', 'q'), t(1, 'assistant', 'r')], cutoffTurnIndex: 2.5, targetProvider: 'claude' },
    { turns: [t(0, 'user', 'q', { provider: '' }), t(1, 'assistant', 'r', { provider: '' })], cutoffTurnIndex: 2, targetProvider: 'claude' },
];
out.handoff = HANDOFF.map(input => ({ input: clean(input), out: handoff.buildConversationHandoff(input) ?? null }));
out.handoffBudgets = [
    [undefined, false], [0, false], [-1, false], [1, false], [3, false], [4, false], [40000, false], [80000, false], [80001, false],
    [1000000, false], [123457, false], [undefined, true], [0, true], [1, true], [3, true], [400000, true], [1000001, true],
].map(([contextWindow, extended]) => ({
    contextWindow: contextWindow ?? null,
    extended,
    out: handoff.resolveHandoffTokenBudget(contextWindow, extended),
}));
out.handoffEstimates = ['', 'a', 'abcd', 'abcde', '✓✓✓', 'é'.repeat(9), '😀😀'].map(text => ({ text, out: handoff.estimateHandoffTokens(text) }));
out.handoffOmitted = [
    undefined, '', 'nothing', '[… 1 earlier turn omitted during provider handoff …]', 'x [… 12 earlier turns omitted during provider handoff …] y',
    '[… 2 earlier turn omitted during provider handoff …]', '[… one earlier turns omitted during provider handoff …]', '[... 3 earlier turns omitted during provider handoff ...]',
].map(text => ({ text: text ?? null, out: handoff.conversationHandoffOmittedHistory(text) }));
out.handoffConstants = {
    MAX_HANDOFF_TOKENS: handoff.MAX_HANDOFF_TOKENS,
    HANDOFF_CONTEXT_WINDOW_FRACTION: handoff.HANDOFF_CONTEXT_WINDOW_FRACTION,
    UNKNOWN_WINDOW_HANDOFF_TOKENS: handoff.UNKNOWN_WINDOW_HANDOFF_TOKENS,
    EXTENDED_HANDOFF_CONTEXT_WINDOW_FRACTION: handoff.EXTENDED_HANDOFF_CONTEXT_WINDOW_FRACTION,
    EXTENDED_UNKNOWN_WINDOW_HANDOFF_TOKENS: handoff.EXTENDED_UNKNOWN_WINDOW_HANDOFF_TOKENS,
    IMAGE_MARKER: handoff.IMAGE_MARKER,
    TRUNCATION_MARKER: handoff.TRUNCATION_MARKER,
};

// ----------------------------------------------------------------------------
// Prompt builder
// ----------------------------------------------------------------------------
const PREFS = [
    { addons: [[['suggest_follow_ups'], ' A'], [['tavily_web_search'], ' B'], [['memory'], ' C']], disabled: ['tavily_web_search'] },
    { addons: [[['suggest_follow_ups'], ' A'], [['tavily_web_search'], ' B']], disabled: undefined },
    { addons: [[['suggest_follow_ups'], ' A'], [['tavily_web_search'], ' B']], disabled: [] },
    { addons: [[['search_conversations', 'get_conversation'], ' X']], disabled: ['get_conversation'] },
    { addons: [[['search_conversations', 'get_conversation'], ' X']], disabled: ['search_conversations', 'get_conversation'] },
    { addons: [], disabled: ['tavily_web_search'] },
    { addons: [[[], 'EMPTY'], [['memory'], ' M']], disabled: [] },
    { addons: [[['send_message', 'list_workspaces', 'cancel_thread'], ''], [['ask_user'], ''], [['canvas_write', 'read_canvas'], '']], disabled: undefined },
    { addons: [[['unknown_custom_tool'], ' U'], [['mcp__x__y'], ' Q']], disabled: ['mcp__x__y'] },
    { addons: [[['memory'], ' M1'], [['memory'], ' M2']], disabled: ['memory'] },
    { addons: [[['tavily_web_search'], prompts.buildTavilyWebSearchAddon(home).suffix], [['suggest_follow_ups'], '']], disabled: [] },
    { addons: [[['a', 'b', 'a'], ' dup']], disabled: ['b'] },
];
out.toolPreferences = PREFS.map(({ addons, disabled }) => {
    const res = prompts.applyLlmToolPreferences(addons.map(([names, suffix]) => ({ tools: names.map(name => ({ name })), suffix })), disabled);
    return { addons, disabled: disabled ?? null, tools: res.tools.map(tool => tool.name), toolGuidance: res.toolGuidance };
});
const CONFLICT = [
    { tools: undefined, native: false }, { tools: undefined, native: true }, { tools: [], native: true },
    { tools: ['ask_user'], native: false }, { tools: ['ask_user'], native: true }, { tools: ['bash', 'ask_user'], native: true },
    { tools: ['bash', 'ASK_USER'], native: true },
];
out.askUserConflict = CONFLICT.map(({ tools, native }) => {
    let error = null;
    try {
        prompts.assertNoAskUserConflict({ tools: tools?.map(name => ({ name })), onUserInputRequest: native ? () => undefined : undefined });
    } catch (e) { error = e.message; }
    return { tools: tools ?? null, native, error };
});
out.webSearchSuffix = prompts.buildTavilyWebSearchAddon(home).suffix;

// ----------------------------------------------------------------------------
// Skill config scenarios
// ----------------------------------------------------------------------------
async function skillScenarios() {
    const bundled = forge.getBundledSkillsPath();
    const results = [];
    const PREFS_FILES = [
        undefined,
        { globalDisabledSkills: ['go-deep', 'impl'] },
        { globalDisabledSkills: [] },
        { globalDisabledSkills: ['impl', 'impl', 'draft'] },
        { globalDisabledSkills: 'impl' },
        { globalDisabledSkills: ['impl', 3] },
        { other: true },
        [],
        null,
        7,
        '"text"',
        'not json',
    ];
    const SCENARIOS = [];
    for (const prefs of PREFS_FILES) {
        for (const strict of [false, true]) {
            SCENARIOS.push({ prefs, strict, wsDisabled: ['impl', 'review'] });
        }
    }
    SCENARIOS.push({ prefs: { globalDisabledSkills: ['a'] }, strict: false, wsDisabled: [], forwarded: ['b', 'a', 'b'] });
    SCENARIOS.push({ prefs: { globalDisabledSkills: ['a'] }, strict: true, wsDisabled: ['c', 'b'], forwarded: ['b', 'a'] });
    SCENARIOS.push({ prefs: undefined, strict: false, wsDisabled: undefined, forwarded: [] });
    SCENARIOS.push({ prefs: undefined, strict: false, unified: { plugins: ['p1', '', 'p1', 'p2'], globalEnabled: false } });
    SCENARIOS.push({ prefs: undefined, strict: false, unified: { plugins: [], globalEnabled: false } });
    SCENARIOS.push({ prefs: undefined, strict: false, unified: { plugins: ['repo'], globalEnabled: false } });
    SCENARIOS.push({ prefs: { globalDisabledSkills: ['x'] }, strict: false, unified: { plugins: ['p1'], globalEnabled: false }, includeShadowed: true });
    SCENARIOS.push({ prefs: undefined, strict: false, unified: { plugins: ['p1'] } });

    for (const [i, s] of SCENARIOS.entries()) {
        const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-executor-decisions-skills-')));
        const dataDir = path.join(root, 'data');
        const repo = path.join(root, 'repo');
        fs.mkdirSync(path.join(repo, '.github', 'skills'), { recursive: true });
        fs.mkdirSync(path.join(dataDir, 'skills'), { recursive: true });
        for (const p of ['p1', 'p2']) fs.mkdirSync(path.join(root, p), { recursive: true });
        if (s.prefs !== undefined) {
            fs.writeFileSync(path.join(dataDir, 'preferences.json'), typeof s.prefs === 'string' ? s.prefs : JSON.stringify(s.prefs));
        }
        const workspaces = [{ id: 'ws1', name: 'ws1', rootPath: repo, ...(s.wsDisabled ? { disabledSkills: s.wsDisabled } : {}) }];
        const store = { getWorkspaces: async () => workspaces };
        const options = {
            autoDetectDefaultFolders: false,
            strict: s.strict,
            ...(s.forwarded ? { forwardedGlobal: { skillDirectory: path.join(dataDir, 'skills'), disabledSkills: s.forwarded } } : {}),
            ...(s.unified ? {
                unifiedSkills: true,
                pluginSkillDirectories: s.unified.plugins.map(p => p === '' ? '' : p === 'repo' ? path.join(repo, '.github', 'skills') : path.join(root, p)),
                ...(s.unified.globalEnabled === undefined ? {} : { globalEnabled: s.unified.globalEnabled }),
                ...(s.includeShadowed ? { includeShadowed: true } : {}),
            } : {}),
        };
        let result;
        let error = null;
        try {
            result = await skills.resolveSkillConfig(store, dataDir, 'ws1', repo, options);
        } catch (e) { error = e.message; }
        const rel = p => {
            if (p === bundled) return '<bundled>';
            const r = path.relative(root, p);
            return r.startsWith('..') ? p : '<root>/' + r.split(path.sep).join('/');
        };
        let staged = false;
        const dirs = result?.skillDirectories?.map(d => {
            if (d.startsWith(path.join(dataDir, 'skills-effective'))) { staged = true; return '<staged>'; }
            return rel(d);
        });
        results.push({
            name: `scenario ${i}`,
            scenario: clean({ ...s, prefs: s.prefs === undefined ? '<none>' : s.prefs }),
            error,
            skillDirectories: result ? (dirs ?? null) : null,
            staged,
            disabledSkills: result ? (result.disabledSkills ?? null) : null,
            hasShadowed: result ? 'shadowed' in result : false,
        });
        fs.rmSync(root, { recursive: true, force: true });
    }
    return results;
}

skillScenarios().then(scenarios => {
    out.skillConfig = scenarios;
    fs.writeFileSync(path.join(__dirname, 'golden.json'), JSON.stringify(out, null, 2) + '\n');
    fs.rmSync(home, { recursive: true, force: true });
    console.log(`handoff ${out.handoff.length}, toolPreferences ${out.toolPreferences.length}, skillConfig ${scenarios.length}`);
});

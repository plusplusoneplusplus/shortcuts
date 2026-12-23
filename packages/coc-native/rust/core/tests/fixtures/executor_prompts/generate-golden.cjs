#!/usr/bin/env node
// Records what the pre-port TypeScript chat executor prompt helpers (coc
// `server/executors/{prompt-tags,reply-text,continuation-mode,
// conversation-context-invalidation,chat-mode-directive,system-message-builder,
// chat-turn-system-message,prompt-builder}.ts`) did, as golden.json. Bundle
// each pre-port file first, into a directory where `@plusplusoneplusplus/*`
// resolves (e.g. `packages/coc/.golden-tmp`):
//   esbuild packages/coc/src/server/executors/<file>.ts --bundle \
//     --platform=node --format=cjs --external:@plusplusoneplusplus/* \
//     --external:zod --outfile=<dir>/<file>.js
//   node generate-golden.cjs <dir>
//
// Each case is `{ op, args, out?, wire? }`: `args` as the TypeScript took
// them (`{"$date": iso}` is a `Date`, `<root>` the seeded temp root of
// `files`), `out` the answer as JSON (absent for `undefined`). `wire` is the
// argument array the wrapper sends to the native call when it differs from
// `args` (slimmed turns, timestamps as epoch milliseconds). Paths in answers
// read `<root>` with forward slashes. System message cases carry `calls`
// (the fluent builder calls) and `ops` (the recorded native steps).
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const dist = process.argv[2];
if (!dist) throw new Error('usage: generate-golden.cjs <dir with the pre-port bundles>');
const load = name => require(path.resolve(dist, `${name}.js`));
const tags = load('prompt-tags');
const reply = load('reply-text');
const continuation = load('continuation-mode');
const invalidation = load('conversation-context-invalidation');
const mode = load('chat-mode-directive');
const sysmsg = load('system-message-builder');
const chatTurn = load('chat-turn-system-message');
const prompts = load('prompt-builder');

const FILES = [
    { path: ['repo', '.github', 'coc', 'instructions.md'], text: '  Shared repo rules.  \n' },
    { path: ['repo', '.github', 'coc', 'instructions-ask.md'], text: 'Ask-only rules.' },
    { path: ['repo', '.github', 'coc', 'instructions-autopilot.md'], text: '\nAutopilot rules.\n' },
    { path: ['plans', 'feature', 'CONTEXT.md'], text: 'context' },
    { path: ['plans', 'feature', 'plan.md'], text: 'plan' },
    { path: ['plans', 'bare', 'plan.md'], text: 'plan' },
    { path: ['skills-a', 'alpha', 'SKILL.md'], text: 'a' },
    { path: ['skills-b', 'alpha', 'SKILL.md'], text: 'a2' },
    { path: ['skills-b', 'beta', 'SKILL.md'], text: 'b' },
    { path: ['skills-b', 'gamma', 'README.md'], text: 'not a skill' },
];

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'exec-prompts-golden-')));
for (const file of FILES) {
    const p = path.join(root, ...file.path);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, file.text);
}

/** TS-form args: `<root>` substituted and `$date` objects made `Date`s. */
function toTs(value) {
    if (typeof value === 'string') return value.split('<root>').join(root);
    if (Array.isArray(value)) return value.map(toTs);
    if (value && typeof value === 'object') {
        if ('$date' in value) return new Date(value.$date);
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toTs(v)]));
    }
    return value;
}
function scrub(value) {
    if (typeof value === 'string') return value.split(root).join('<root>').replace(/\\/g, '/');
    if (Array.isArray(value)) return value.map(scrub);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v)]));
    return value;
}
const json = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

// Turn slimming the wrapper does before crossing.
function wireTimestamp(t) {
    if (t && typeof t === 'object' && '$date' in t) {
        const ms = new Date(t.$date).getTime();
        return Number.isNaN(ms) ? null : ms;
    }
    return String(t);
}
function wireTurn(turn) {
    if (!turn || typeof turn !== 'object') return null;
    return {
        role: turn.role,
        displayOnly: turn.displayOnly,
        timestamp: wireTimestamp(turn.timestamp),
        chatModeContext: turn.chatModeContext,
        timeline: (turn.timeline ?? []).filter(item => item?.type === 'compaction')
            .map(item => ({ type: item.type, compaction: item.compaction ? { phase: item.compaction.phase } : undefined })),
    };
}
const wireTurns = turns => (Array.isArray(turns) ? turns.map(wireTurn) : turns);

const cases = [];
function record(op, fn, args, wire) {
    let out;
    try {
        out = fn(...toTs(args));
    } catch (e) {
        throw new Error(`${op} ${JSON.stringify(args)} threw ${e.message}`);
    }
    const entry = { op, args };
    if (wire) entry.wire = wire;
    const rendered = json(scrub(out));
    if (rendered !== undefined) entry.out = rendered;
    cases.push(entry);
}

// ── prompt tags ────────────────────────────────────────────────────────────
for (const [tag, body] of [['citing_rule', 'Body'], ['x', ''], ['web_search_tool', 'multi\nline\n']]) {
    record('tagBlock', tags.tagBlock, [tag, body]);
    record('tagGuidanceSuffix', tags.tagGuidanceSuffix, [tag, body]);
}

// ── reply text ─────────────────────────────────────────────────────────────
const tc = (extra) => ({ name: 'task_complete', status: 'completed', ...extra });
const callSets = [
    undefined,
    [],
    [tc({ result: '  Done.  ' })],
    [tc({ result: '   ', args: { summary: ' From args ' } })],
    [tc({ args: { summary: 42 } })],
    [tc({ result: 'Older' }), { name: 'bash', status: 'completed', result: 'x' }],
    [tc({ result: 'First' }), tc({ result: 'Second' })],
    [tc({ result: 'Top' }), tc({ result: 'Nested', parentToolCallId: 'p1' })],
    [tc({ result: 'Failed', error: 'boom' })],
    [tc({ result: 'Running', status: 'running' })],
    [tc({ result: { text: 'obj' }, args: { summary: 'S' } })],
    [tc({ args: null })],
    [tc({ args: 'text' })],
    [{ name: 'bash', status: 'completed', result: 'only bash' }],
];
for (const calls of callSets) {
    record('getTaskCompleteSummary', reply.getTaskCompleteSummary, [calls]);
    for (const response of [undefined, '', 'Model text']) {
        record('resolveReplyText', reply.resolveReplyText, [response, calls]);
    }
}

// ── continuation mode ──────────────────────────────────────────────────────
const bindings = [
    { provider: 'copilot', sessionId: 'sess-1' },
    { provider: 'copilot' },
    { provider: 'claude', sessionId: '' },
    { provider: 'codex', sessionId: 'codex-1' },
];
for (const binding of bindings) {
    for (const requestedProvider of [undefined, 'copilot', 'claude', 'codex']) {
        for (const strict of [undefined, 'strict-1', '']) {
            const input = { binding };
            if (requestedProvider !== undefined) input.requestedProvider = requestedProvider;
            if (strict !== undefined) input.strictResumeSessionId = strict;
            record('resolveContinuationMode', continuation.resolveContinuationMode, [input]);
        }
    }
}
record('resolveContinuationMode', continuation.resolveContinuationMode, [{ binding: { provider: 'copilot', sessionId: 's' }, strictResumeSessionId: null }]);
record('resolveContinuationMode', continuation.resolveContinuationMode, [{ binding: { provider: 'copilot', sessionId: 's' }, requestedProvider: null }]);

// ── compaction ─────────────────────────────────────────────────────────────
const T0 = '2025-03-01T10:00:00.000Z';
const T1 = '2025-03-01T11:00:00.000Z';
const user = (extra = {}) => ({ role: 'user', content: 'hi', timestamp: { $date: T0 }, turnIndex: 0, ...extra });
const asst = (extra = {}) => ({ role: 'assistant', content: 'ok', timestamp: { $date: T0 }, turnIndex: 1, ...extra });
const compactItem = phase => ({ type: 'compaction', id: 'c', timestamp: T0, compaction: { phase } });
const turnSets = [
    [user(), asst()],
    [user(), asst({ displayOnly: true })],
    [user(), asst({ timeline: [compactItem('started')] })],
    [user(), asst({ timeline: [{ type: 'content', id: 'x' }, compactItem('completed')] })],
    [user({ timeline: [compactItem('completed')] }), user()],
    [user(), { role: 'user', displayOnly: true }],
];
for (const turn of [undefined, user(), asst({ timeline: [compactItem('completed')] }), asst({ timeline: [compactItem('failed')] }), asst({ timeline: null })]) {
    record('hasProviderCompaction', invalidation.hasProviderCompaction, [turn], [wireTurn(turn)]);
}
const compactions = [
    undefined,
    { state: 'running', startedAt: T1 },
    { state: 'completed', completedAt: T1 },
    { state: 'completed', completedAt: '2025-03-01T09:00:00.000Z' },
    { state: 'completed', completedAt: T0 },
    { state: 'completed', completedAt: 'not a date' },
    { state: 'completed' },
];
for (const turns of turnSets) {
    for (const index of [0, 1, -1, -2, 5]) {
        record('hasCompactionSince', invalidation.hasCompactionSince, [turns, index, { $date: T0 }, undefined], [wireTurns(turns), index, wireTimestamp({ $date: T0 }), undefined]);
    }
}
for (const compaction of compactions) {
    for (const timestamp of [{ $date: T0 }, T0, '2025-03-01T12:00:00Z', 'garbage', { $date: 'invalid' }, undefined]) {
        const turns = [user()];
        record('hasCompactionSince', invalidation.hasCompactionSince, [turns, 0, timestamp, compaction],
            [wireTurns(turns), 0, wireTimestamp(timestamp), compaction ?? null]);
    }
}

// ── chat mode directive ────────────────────────────────────────────────────
const plan = { tasksRoot: 'C:\\data\\repos\\ws\\notes\\Plans', existingFolders: ['zeta', 'Alpha', 'beta/sub', 'émoji'] };
const plan2 = { tasksRoot: '/data/notes/Plans', existingFolders: [] };
const modes = [undefined, 'ask', 'autopilot', 'ralph', 'plan', 'sentinel', 'bogus'];
for (const m of modes) {
    for (const prev of [undefined, 'ask', 'autopilot', 'plan']) {
        for (const modeInstructions of [undefined, '', '  Mode rules.  ']) {
            for (const planSaveContext of [undefined, plan]) {
                const input = { mode: m, previousMode: prev, modeInstructions, planSaveContext };
                record('buildChatModeDirective', mode.buildChatModeDirective, [input]);
            }
        }
        record('buildChatModeDisplayBlock', mode.buildChatModeDisplayBlock, [{ mode: m, previousMode: prev }]);
    }
}
record('buildChatModeDirective', mode.buildChatModeDirective, [{ mode: 'ask', planSaveContext: plan2 }]);
for (const [prompt, directive] of [['Hello', undefined], ['Hello', ''], ['Hello', '<coc-chat-mode>\nX\n</coc-chat-mode>'], ['', 'D']]) {
    record('prependChatModeDirective', mode.prependChatModeDirective, [prompt, directive]);
}

const askDirective = mode.buildChatModeDirective({ mode: 'ask' });
const askPlanDirective = mode.buildChatModeDirective({ mode: 'ask', planSaveContext: plan });
const askPlan2Directive = mode.buildChatModeDirective({ mode: 'ask', planSaveContext: plan2 });
const askInstrDirective = mode.buildChatModeDirective({ mode: 'ask', modeInstructions: 'Mode rules.', planSaveContext: plan });
const switchDirective = mode.buildChatModeDirective({ mode: 'autopilot', previousMode: 'ask' });
const switchInstrDirective = mode.buildChatModeDirective({ mode: 'autopilot', previousMode: 'ask', modeInstructions: 'Auto rules.' });
const autoInstrDirective = mode.buildChatModeDirective({ mode: 'autopilot', modeInstructions: 'Auto rules.' });
const markers = [
    '', askDirective, askPlanDirective, askPlan2Directive, askInstrDirective, switchDirective, switchInstrDirective, autoInstrDirective,
    '<coc-chat-mode>\n<coc-read-only-mode>\nunclosed\n</coc-chat-mode>',
    '<coc-read-only-mode>rules</coc-read-only-mode>\n\n\nextra',
    'plain instructions only',
    `${mode.MODE_SWITCHED_TO_AUTOPILOT_NOTE}\n\n`,
    '<coc-read-only-mode>a\n\nIf the user asks you to save a plan:\n</coc-read-only-mode>tail</coc-read-only-mode>',
];
for (const marker of markers) record('parseChatModeMarker', mode.parseChatModeMarker, [marker]);

const injected = (directive, extra = {}) => user({ chatModeContext: directive, ...extra });
const histories = [
    undefined,
    [],
    [user(), asst()],
    [injected(askDirective), asst()],
    [injected(askPlanDirective), asst()],
    [injected(askInstrDirective), asst()],
    [injected(switchDirective), asst()],
    [injected(askDirective), asst({ displayOnly: true })],
    [injected(askDirective), asst({ timeline: [compactItem('completed')] })],
    [injected(askDirective), asst(), injected(switchInstrDirective), asst()],
    [injected('<coc-chat-mode>\n<coc-read-only-mode>\nbroken\n</coc-chat-mode>'), asst()],
];
const checks = [];
for (const m of ['ask', 'autopilot']) {
    for (const prev of [undefined, 'ask', 'autopilot']) {
        for (const turns of histories) {
            for (const canResumeSession of [true, false]) {
                checks.push({ mode: m, previousMode: prev, turns, canResumeSession, compaction: undefined });
            }
            checks.push({ mode: m, previousMode: prev, turns, canResumeSession: true, checkInstructionDrift: true, modeInstructions: 'Mode rules.' });
            checks.push({ mode: m, previousMode: prev, turns, canResumeSession: true, checkInstructionDrift: true, modeInstructions: '  ' });
            checks.push({ mode: m, previousMode: prev, turns, canResumeSession: true, checkPlanContextDrift: true, planSaveContext: plan });
            checks.push({ mode: m, previousMode: prev, turns, canResumeSession: true, checkPlanContextDrift: true, planSaveContext: plan2 });
            checks.push({ mode: m, previousMode: prev, turns, canResumeSession: true, checkPlanContextDrift: true });
            checks.push({ mode: m, previousMode: prev, turns, canResumeSession: true, checkPlanContextDrift: true, checkInstructionDrift: true, planSaveContext: plan, modeInstructions: 'Mode rules.' });
        }
    }
}
for (const compaction of compactions) {
    checks.push({ mode: 'ask', turns: [injected(askDirective), asst()], canResumeSession: true, compaction });
}
for (const check of checks) {
    const wire = { ...check, turns: wireTurns(check.turns) };
    record('shouldInjectChatModeDirective', mode.shouldInjectChatModeDirective, [check], [json(wire)]);
}

const processes = [
    undefined,
    {},
    { sdkSessionId: 's1', conversationTurns: [injected(askDirective), asst()] },
    { sdkSessionId: 's1', conversationTurns: [injected(askDirective), asst()], metadata: { compaction: { state: 'completed', completedAt: T1 } } },
    { conversationTurns: [injected(askDirective), asst()] },
    { sdkSessionId: 's1', conversationTurns: [user(), asst()] },
    { sdkSessionId: 's1', conversationTurns: [user(), asst()], metadata: { orchestrator: true } },
    { sdkSessionId: 's1', conversationTurns: [user(), asst()], metadata: { orchestrator: 'yes' } },
];
for (const m of ['ask', 'autopilot']) {
    for (const prev of [undefined, 'ask', 'autopilot']) {
        for (const proc of processes) {
            const input = { mode: m, previousMode: prev, process: proc };
            const wireProc = proc && {
                conversationTurns: wireTurns(proc.conversationTurns),
                metadata: proc.metadata && { compaction: proc.metadata.compaction, orchestrator: proc.metadata.orchestrator === true },
                sdkSessionId: !!proc.sdkSessionId,
            };
            record('buildFollowUpChatModeDisplayBlock', mode.buildFollowUpChatModeDisplayBlock, [input],
                [json({ mode: m, previousMode: prev, process: wireProc })]);
        }
    }
}

const chatTask = (payload, extra = {}) => ({ type: 'chat', payload: { kind: 'chat', prompt: 'Hi', ...payload }, ...extra });
const firstTurnTasks = [
    undefined,
    {},
    { type: 'chat' },
    { type: 'run-script', payload: { kind: 'run-script' } },
    { type: 'chat', payload: { kind: 'run-script' } },
    chatTask({}),
    chatTask({ mode: 'autopilot' }),
    chatTask({ mode: 'ralph' }),
    chatTask({ mode: 'plan' }),
    chatTask({ mode: 'bogus' }),
    chatTask({ mode: 'ask', context: { orchestrator: true } }),
    chatTask({ mode: 'autopilot', context: { orchestrator: true } }),
    chatTask({ context: { orchestrator: true } }),
    chatTask({ mode: 'autopilot', context: { taskGeneration: { x: 1 } } }),
    chatTask({ mode: 'autopilot', context: { resolveComments: { x: 1 } } }),
    chatTask({ mode: 'autopilot', context: { resolveDiffCommentsMulti: { x: 1 } } }),
    chatTask({ mode: 'autopilot', tools: ['resolve-comments'] }),
    chatTask({ mode: 'autopilot', tools: ['other'] }),
    chatTask({ mode: 'autopilot', context: { commitChat: { commitHash: 'abc' } } }),
    chatTask({ mode: 'autopilot', context: { noteChat: { notePath: 'n.md' } } }),
    chatTask({ mode: 'autopilot', context: { noteChat: null } }),
];
for (const task of firstTurnTasks) record('resolveFirstTurnDirectiveMode', mode.resolveFirstTurnDirectiveMode, [task]);

// ── system message ─────────────────────────────────────────────────────────
const sysCases = [];
function recordSystem(calls) {
    return (async () => {
        let builder = sysmsg.systemMessageBuilder();
        for (const [method, ...args] of calls) builder = builder[method](...toTs(args));
        const out = await builder.build();
        sysCases.push({ calls, ops: calls.map(callToOp), out: json(scrub(out)) });
    })();
}
function callToOp([method, ...args]) {
    switch (method) {
        case 'append': return { op: 'append', block: args[0] };
        case 'appendGlobalSystemPrompt': return { op: 'globalPrompt', prompt: args[0] };
        case 'appendToolGuidance': return { op: 'toolGuidance', block: args[0] };
        case 'withRepoInstructions': return { op: 'repoInstructions', workingDir: args[0], mode: args[1] };
        case 'withBaseRepoInstructions': return { op: 'baseRepoInstructions', workingDir: args[0] };
        case 'appendNoteFile': return { op: 'noteFile', notePath: args[0] };
        default: throw new Error(method);
    }
}
const chatTurnCases = [];
async function recordChatTurn(input) {
    const out = await chatTurn.buildChatTurnSystemMessage(toTs(input));
    chatTurnCases.push({ input, out: json(scrub(out)) });
}

async function main() {
    const R = '<root>/repo';
    for (const calls of [
        [],
        [['append', undefined], ['append', ''], ['append', 'Block A']],
        [['appendGlobalSystemPrompt', '  Global rules  ']],
        [['appendGlobalSystemPrompt', '   '], ['appendGlobalSystemPrompt', undefined]],
        [['appendToolGuidance', '\n\n<web_search_tool>\nx\n</web_search_tool>'], ['appendToolGuidance', '  \n '], ['appendToolGuidance', '']],
        [['withBaseRepoInstructions', R]],
        [['withBaseRepoInstructions', undefined], ['withBaseRepoInstructions', '<root>/missing']],
        [['withRepoInstructions', R, 'ask']],
        [['withRepoInstructions', R, 'autopilot']],
        [['withRepoInstructions', R, 'ralph']],
        [['withRepoInstructions', R, 'plan']],
        [['withRepoInstructions', R, undefined], ['withRepoInstructions', undefined, 'ask']],
        [['appendNoteFile', '<root>/notes/a.md'], ['appendNoteFile', '']],
        [['append', 'Task prompt'], ['appendGlobalSystemPrompt', 'G'], ['withBaseRepoInstructions', R], ['append', 'Src'], ['appendToolGuidance', 'tools'], ['appendNoteFile', 'n.md']],
    ]) {
        await recordSystem(calls);
    }
    for (const provider of ['copilot', 'claude', 'codex', 'freehand', undefined]) {
        for (const flags of [{}, { askUserAvailable: true }, { decisionToolsAvailable: true }, { askUserAvailable: true, decisionToolsAvailable: true }]) {
            await recordChatTurn({ workingDirectory: R, provider, toolGuidance: '\n\n<x>\nguide\n</x>', ...flags });
        }
    }
    await recordChatTurn({ workingDirectory: undefined, provider: 'copilot', toolGuidance: '', globalSystemPrompt: ' G ', notePath: 'notes/n.md' });
    await recordChatTurn({ workingDirectory: '<root>/missing', provider: 'codex', toolGuidance: '  ', notePath: '' });

    for (const p of ['global', '', '  ', undefined, '\uFEFF x \u00A0']) {
        record('buildGlobalSystemPromptBlock', sysmsg.buildGlobalSystemPromptBlock, [p]);
    }
    for (const provider of ['copilot', 'claude', 'codex', 'freehand', undefined]) {
        for (const available of [undefined, false, true]) {
            record('buildCodexAskUserDiscoveryBlock', chatTurn.buildCodexAskUserDiscoveryBlock, [provider, available]);
            record('buildCodexDecisionToolsDiscoveryBlock', chatTurn.buildCodexDecisionToolsDiscoveryBlock, [provider, available]);
        }
        record('buildSourceLocationMarkdownLinkSystemMessage', p => prompts.buildSourceLocationMarkdownLinkSystemMessage(p)?.content, [provider]);
    }

    // ── prompt text ────────────────────────────────────────────────────────
    for (const planFile of [undefined, '', '<root>/plans/feature/plan.md', '<root>/plans/bare/plan.md', '<root>/plans/missing/plan.md']) {
        record('findContextFileSuffix', prompts.findContextFileSuffix, [planFile]);
    }
    const tasks = [
        { type: 'run-script', payload: { kind: 'run-script', script: 'npm test' } },
        { type: 'run-script', payload: { kind: 'run-script' } },
        { type: 'dream-run', payload: { kind: 'dream-run', trigger: 'idle', workspaceId: 'ws-1' } },
        { type: 'dream-run', payload: { kind: 'dream-run', trigger: 'manual', workspaceId: 'ws-1' } },
        { type: 'dream-run', payload: { kind: 'dream-run' } },
        { type: 'chat', payload: { kind: 'chat', prompt: 'Plain' } },
        { type: 'chat', displayName: 'Display', payload: { kind: 'chat', prompt: '' } },
        { type: 'chat', payload: { kind: 'chat' } },
        { type: 'chat', payload: { kind: 'chat', prompt: 'Gen', context: { taskGeneration: { a: 1 }, commitChat: { commitHash: 'x' } } } },
        { type: 'chat', payload: { kind: 'chat', prompt: 'Res', context: { resolveComments: { a: 1 } } } },
        { type: 'chat', payload: { kind: 'chat', prompt: 'Why?', context: { commitChat: { commitHash: 'abc123', commitMessage: 'Fix bug' } } } },
        { type: 'chat', payload: { kind: 'chat', prompt: 'Why?', context: { commitChat: { commitHash: 'abc123' } } } },
        { type: 'chat', payload: { kind: 'chat', prompt: 'PR?', context: { pullRequestChat: { prId: 'id-9', prNumber: 42, prTitle: 'Title' } } } },
        { type: 'chat', payload: { kind: 'chat', prompt: 'PR?', context: { pullRequestChat: { prId: 'id-9', prNumber: null } } } },
        { type: 'chat', payload: { kind: 'chat', prompt: 'PR?', context: { pullRequestChat: { prId: 'id-9', prNumber: 0, prTitle: '' } } } },
        { type: 'chat', payload: { kind: 'chat', prompt: 'Follow', context: { files: ['<root>/prompts/a.prompt.md'] } } },
        { type: 'chat', payload: { kind: 'chat', prompt: 'Follow', context: { files: ['<root>/prompts/a.prompt.md', '<root>/plans/feature/plan.md'] } } },
        { type: 'chat', payload: { kind: 'chat', prompt: 'Typed', context: { files: ['', '<root>/plans/bare/plan.md'], blocks: [{ content: 'Block one' }, { content: '  ' }, {}] } } },
        { type: 'chat', payload: { kind: 'chat', prompt: 'Typed', context: { files: ['', '<root>/plans/feature/plan.md'], blocks: [] } } },
        { type: 'chat', payload: { kind: 'chat', prompt: 'Typed', context: { files: [] } } },
        { type: 'chat', payload: { kind: 'chat', prompt: 'Typed', context: { files: ['f.md'], blocks: [{ content: '  ctx  ' }] } } },
        { type: 'other', displayName: 'Named', payload: { kind: 'other' } },
        { type: 'other', payload: { kind: 'other' } },
    ];
    for (const task of tasks) record('extractPrompt', prompts.extractPrompt, [task]);

    const A = '<root>/skills-a';
    const B = '<root>/skills-b';
    for (const [selected, dirs, disabled] of [
        [undefined, [A], undefined],
        [[], [A], undefined],
        [['alpha'], [], undefined],
        [['alpha'], undefined, undefined],
        [['alpha', 'beta', 'gamma', 'missing'], [A, B], undefined],
        [['alpha', 'beta'], [B, A], undefined],
        [['alpha', 'alpha', ' ', '', 'beta'], [A, B], ['beta']],
        [['alpha', 'beta'], [A, B], ['alpha', 7]],
        [[3, 'beta'], [B], undefined],
    ]) {
        record('resolveSelectedSkillReferences', prompts.resolveSelectedSkillReferences, [selected, dirs, disabled]);
    }
    const refs = [{ name: 'alpha', skillFilePath: '/skills/alpha/SKILL.md' }, { name: 'beta', skillFilePath: '/skills/beta/SKILL.md' }];
    for (const [selected, references] of [
        [undefined, undefined],
        [[], refs],
        [['  ', ''], refs],
        [['alpha'], undefined],
        [['alpha', 'beta', 'alpha'], refs],
        [['alpha'], []],
        [[' alpha ', 5], refs],
    ]) {
        record('prependSelectedSkillsDirective', prompts.prependSelectedSkillsDirective, ['Do the thing', selected, references]);
    }

    const out = {
        files: FILES,
        constants: {
            CHAT_MODE_DIRECTIVE_TAG: mode.CHAT_MODE_DIRECTIVE_TAG,
            READ_ONLY_TAG: mode.READ_ONLY_TAG,
            PLAN_SAVE_GUIDANCE_INTRO: mode.PLAN_SAVE_GUIDANCE_INTRO,
            MODE_SWITCHED_TO_AUTOPILOT_NOTE: mode.MODE_SWITCHED_TO_AUTOPILOT_NOTE,
            DEFAULT_AGENT_INSTRUCTIONS: sysmsg.DEFAULT_AGENT_INSTRUCTIONS,
            GLOBAL_SYSTEM_PROMPT_TAG: sysmsg.GLOBAL_SYSTEM_PROMPT_TAG,
            SOURCE_LOCATION_MARKDOWN_LINK_SYSTEM_MESSAGE: prompts.SOURCE_LOCATION_MARKDOWN_LINK_SYSTEM_MESSAGE,
        },
        cases,
        systemMessage: sysCases,
        chatTurnSystemMessage: chatTurnCases,
    };
    // One entry per line keeps diffs readable.
    const lines = Object.entries(out).map(([key, value]) => Array.isArray(value)
        ? `${JSON.stringify(key)}: [\n${value.map(v => JSON.stringify(v)).join(',\n')}\n]`
        : `${JSON.stringify(key)}: ${JSON.stringify(value)}`);
    fs.writeFileSync(path.join(__dirname, 'golden.json'), `{\n${lines.join(',\n')}\n}\n`);
    fs.rmSync(root, { recursive: true, force: true });
    console.log(`${cases.length} cases, ${sysCases.length} system messages, ${chatTurnCases.length} chat turns`);
}
main().catch(e => { console.error(e); process.exit(1); });

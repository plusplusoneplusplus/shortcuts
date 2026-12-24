#!/usr/bin/env node
// Records what the pre-port TypeScript of coc `server/executors/
// {chat-turn-context-builder,process-lifecycle-runner,title-generator}.ts`
// did, as turn-golden.json. The pure parts were declarations and inline
// expressions inside IO-heavy files, so this reads the pre-port sources as
// text, cuts out each declaration or expression by its anchors (failing when
// an anchor is missing), strips the types with esbuild and runs them:
//   mkdir <dir> && for f in chat-turn-context-builder process-lifecycle-runner title-generator; do
//     git show <pre-port commit>:packages/coc/src/server/executors/$f.ts > <dir>/$f.ts; done
//   node generate-turn-golden.cjs <dir>
// (run from the repo root so esbuild and @plusplusoneplusplus/coc-native
// resolve; the coc-native build must be the pre-port one, for
// `hasCompactionSince`).
//
// Sections:
// - guidance: the project thread guidance constants. OPEN_PAGE_GUIDANCE and
//   ADD_DIFF_COMMENT_GUIDANCE were added later, from chat-tool-builder.ts and
//   commit-chat-executor.ts; APP_PREVIEW_GUIDANCE was written here.
// - toolGuidance: the turn's tool guidance and prompt prefix assembly.
// - canvasCatalog / browserRequested / browserPrompt: the canvas extension
//   catalog, the `/browser` command check and the browser mode note.
// - digest: whether an orchestrator's thread list goes out in full.
// - planFile / planFilePath: `scanTurnsForPlanFile` and `asPlanFilePath`.
// - tokenUpdates: the session and cumulative token fields of a finished turn.
// - settled: the status a finished or failed turn settles in.
// - dream / followUpFailure: the dream run ids taken from a result and the
//   error of a failed or stopped follow-up.
// - titlePolicy / titleModelMismatch: the title model per provider and the
//   error for a title from another model.
'use strict';
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const dir = process.argv[2];
if (!dir) throw new Error('usage: generate-turn-golden.cjs <dir with the pre-port sources>');
const read = name => fs.readFileSync(path.join(dir, `${name}.ts`), 'utf8');
const ctxSrc = read('chat-turn-context-builder');
const runSrc = read('process-lifecycle-runner');
const titleSrc = read('title-generator');
const native = require('@plusplusoneplusplus/coc-native');

function cut(src, start, end, { includeEnd = true } = {}) {
    const i = src.indexOf(start);
    if (i < 0) throw new Error(`anchor not found: ${start}`);
    const j = src.indexOf(end, i + start.length);
    if (j < 0) throw new Error(`end anchor not found: ${end}`);
    return src.slice(i, includeEnd ? j + end.length : j);
}
/** A top-level declaration: from its first line to the first line that closes it. */
function decl(src, head) {
    const i = src.indexOf(head);
    if (i < 0) throw new Error(`declaration not found: ${head}`);
    const rest = src.slice(i);
    const close = head.startsWith('export const') || head.startsWith('const') ? /;\n/ : /\n}\n/;
    const m = close.exec(rest);
    return rest.slice(0, m.index + m[0].length);
}
function run(tsBody, names) {
    const { code } = esbuild.transformSync(`${tsBody}\nreturn { ${names.join(', ')} };`.replace(/^(\s*)export /gm, '$1'), { loader: 'ts', format: 'cjs' });
    return new Function('hasCompactionSince', code)(native.hasCompactionSince);
}
const clean = value => JSON.parse(JSON.stringify(value ?? null));
const out = {};

// ----------------------------------------------------------------------------
// chat-turn-context-builder.ts
// ----------------------------------------------------------------------------
const GUIDANCE_NAMES = [
    'PROJECT_ARTIFACT_GUIDANCE', 'UI_SCREENSHOT_GUIDANCE', 'THREAD_BLOCKED_GUIDANCE', 'THREAD_REPLY_GUIDANCE',
    'THREAD_SLICES_GUIDANCE', 'THREAD_CLEANUP_GUIDANCE', 'THREAD_OWN_TASK_GUIDANCE', 'THREAD_TESTS_GUIDANCE',
];
const guidance = run(GUIDANCE_NAMES.map(name => decl(ctxSrc, `export const ${name} =`)).join('\n'), GUIDANCE_NAMES);
out.guidance = guidance;

// The return statement's toolGuidance and browserPrompt expressions.
const toolGuidanceExpr = cut(ctxSrc, 'toolGuidance: toolBundle.toolGuidance', ',\n        excludedTools,', { includeEnd: false })
    .replace(/^toolGuidance: /, '');
const browserPromptExpr = cut(ctxSrc, 'browserPrompt: [projectThreadsDigest, browserPrompt]', ".join('\\n\\n')")
    .replace(/^browserPrompt: /, '');
const assemble = run(`
    ${GUIDANCE_NAMES.map(name => decl(ctxSrc, `export const ${name} =`)).join('\n')}
    function assembleTurn(input) {
        const { toolBundle, canvasCatalog, orchestrator, projectChat, projectThread, ORCHESTRATOR_GUIDANCE,
            SET_THREAD_RESOLVED_TOOL_NAME, THREAD_RESOLVE_GUIDANCE, projectThreadsDigest, browserPrompt } = input;
        return { toolGuidance: ${toolGuidanceExpr}, browserPrompt: ${browserPromptExpr} };
    }`, ['assembleTurn']).assembleTurn;
const canvasLines = cut(ctxSrc, 'const line = (value: string)', ".join('\\n');");
const canvas = run(`function canvasCatalogOf(extensions) { let canvasCatalog = ''; if (extensions.length) { ${canvasLines} } return canvasCatalog; }`, ['canvasCatalogOf']).canvasCatalogOf;

const TOOL_SETS = [[], ['write_artifact'], ['set_thread_resolved'], ['write_artifact', 'set_thread_resolved', 'browser'], ['other']];
const CANVAS = [undefined, [], [{ extensionKey: 'ext-a' }], [{ extensionKey: '  ext\tb\n ', description: 'Line one\n\n  line   two ' }, { extensionKey: 'c', description: '' }, { extensionKey: 'd', description: '\u00a0x\u3000y\ufeff' }]];
out.toolGuidance = [];
for (const orchestrator of [false, true]) {
    for (const projectChat of [false, true]) {
        for (const projectThread of [false, true]) {
            if (projectThread && (!projectChat || orchestrator)) continue;
            for (const tools of TOOL_SETS) {
                for (const [ci, extensions] of CANVAS.entries()) {
                    if (ci > 1 && tools.length !== 1) continue;
                    for (const [digest, browser] of [['', ''], ['DIGEST', ''], ['', 'BROWSER'], ['DIGEST', 'BROWSER']]) {
                        if ((digest || browser) && (ci !== 0 || tools.length > 1)) continue;
                        const input = {
                            baseGuidance: tools.length ? `base for ${tools.join('+')}` : '',
                            canvasExtensions: extensions,
                            orchestrator, projectChat, projectThread, toolNames: tools,
                            orchestratorGuidance: 'ORCH GUIDANCE', threadResolveToolName: 'set_thread_resolved',
                            threadResolveGuidance: 'RESOLVE GUIDANCE', projectThreadsDigest: digest, browserPrompt: browser,
                        };
                        const res = assemble({
                            toolBundle: { toolGuidance: input.baseGuidance, tools: tools.map(name => ({ name })) },
                            canvasCatalog: extensions ? canvas(extensions) : '',
                            orchestrator, projectChat, projectThread: projectThread ? {} : undefined,
                            ORCHESTRATOR_GUIDANCE: input.orchestratorGuidance,
                            SET_THREAD_RESOLVED_TOOL_NAME: input.threadResolveToolName,
                            THREAD_RESOLVE_GUIDANCE: input.threadResolveGuidance,
                            projectThreadsDigest: digest, browserPrompt: browser,
                        });
                        out.toolGuidance.push({ input: clean(input), out: res });
                    }
                }
            }
        }
    }
}
out.canvasCatalog = CANVAS.filter(Boolean).concat([[{ extensionKey: '', description: '  ' }], [{ extensionKey: 'x y\u2028z', description: 'a\u2029b' }]])
    .map(extensions => ({ extensions, out: canvas(extensions) }));

const browserRegex = /\/\(\?:\^\|\\s\)\\\/browser\(\?=\\s\|\$\)\/i/;
if (!browserRegex.test(ctxSrc)) throw new Error('browser regex not found');
const browserTest = run(`const re = ${browserRegex.exec(ctxSrc)[0]}; function requested(query) { return re.test(query ?? ''); }`, ['requested']).requested;
out.browserRequested = [
    undefined, '', '/browser', '/BROWSER', '/Browser now', 'open /browser', 'open\t/browser\n', 'x/browser', '/browsers', '/browser.',
    '  /browser  ', 'a\u00a0/browser', '/browser\u3000', 'say /browser!', '\n/browser', 'BROWSER', '//browser', '/brOwSer\r',
].map(query => ({ query: query ?? null, out: browserTest(query) }));
const browserPromptText = cut(ctxSrc, '`Browser mode is active.', '`');
const browserPromptOf = run(`function promptOf(guidance) { return ${browserPromptText.replace('input.browserRuntime?.getGuidance?.()', 'guidance')}; }`, ['promptOf']).promptOf;
out.browserPrompt = [undefined, 'Chrome on the desktop.', ''].map(guidance => ({ guidance: guidance ?? null, out: browserPromptOf(guidance) }));

const fullExpr = cut(ctxSrc, 'const full = ', ';\n').replace(/^const full = /, '').replace(/;\n$/, '');
const digestFull = run(`${decl(ctxSrc, 'function readDigestState(')}
    function isFull(state, sessionCarriesHistory, turns, compaction) {
        const process = { metadata: { compaction } };
        const previous = readDigestState(state);
        return ${fullExpr};
    }`, ['isFull']).isFull;
const at = '2026-03-01T10:00:00.000Z';
const compactTurn = { role: 'assistant', timeline: [{ type: 'compaction', compaction: { phase: 'completed' } }] };
const plain = role => ({ role, timeline: [] });
const DIGEST = [
    [undefined, true, [], undefined],
    [null, true, [], undefined],
    ['text', true, [], undefined],
    [{ entries: [], fullAt: at, fullTurnCount: 0 }, true, [], undefined],
    [{ entries: [], fullAt: at, fullTurnCount: 0 }, false, [], undefined],
    [{ entries: {}, fullAt: at, fullTurnCount: 0 }, true, [], undefined],
    [{ entries: [], fullAt: 5, fullTurnCount: 0 }, true, [], undefined],
    [{ entries: [], fullAt: at, fullTurnCount: '0' }, true, [], undefined],
    [{ entries: [], fullAt: at }, true, [], undefined],
    [{ entries: [{ id: 'a' }], fullAt: at, fullTurnCount: 2 }, true, [plain('user'), plain('assistant')], undefined],
    [{ entries: [], fullAt: at, fullTurnCount: 3 }, true, [plain('user'), plain('assistant')], undefined],
    [{ entries: [], fullAt: at, fullTurnCount: 2 }, true, [plain('user'), plain('assistant'), plain('user'), compactTurn], undefined],
    [{ entries: [], fullAt: at, fullTurnCount: 2 }, true, [plain('user'), compactTurn, plain('user'), plain('assistant')], undefined],
    [{ entries: [], fullAt: at, fullTurnCount: 1 }, true, [plain('user'), compactTurn, plain('user')], undefined],
    [{ entries: [], fullAt: at, fullTurnCount: 2 }, true, [plain('user'), plain('assistant'), { role: 'assistant', displayOnly: true, timeline: [] }], undefined],
    [{ entries: [], fullAt: at, fullTurnCount: 2 }, true, [plain('user'), plain('assistant'), { role: 'user', displayOnly: true, timeline: [] }], undefined],
    [{ entries: [], fullAt: at, fullTurnCount: 2 }, true, [plain('user'), plain('assistant')], { state: 'completed', completedAt: '2026-03-01T11:00:00.000Z' }],
    [{ entries: [], fullAt: at, fullTurnCount: 2 }, true, [plain('user'), plain('assistant')], { state: 'completed', completedAt: '2026-03-01T09:00:00.000Z' }],
    [{ entries: [], fullAt: at, fullTurnCount: 2 }, true, [plain('user'), plain('assistant')], { state: 'running', completedAt: '2026-03-01T11:00:00.000Z' }],
    [{ entries: [], fullAt: 'not a date', fullTurnCount: 2 }, true, [plain('user'), plain('assistant')], { state: 'completed', completedAt: '2026-03-01T11:00:00.000Z' }],
    [{ entries: [], fullAt: at, fullTurnCount: 0 }, true, [compactTurn], undefined],
    [{ entries: [], fullAt: at, fullTurnCount: 2.5 }, true, [plain('user'), plain('assistant'), plain('user')], undefined],
];
out.digest = DIGEST.map(([state, sessionCarriesHistory, turns, compaction]) => ({
    state: state === undefined ? '__undefined__' : state, sessionCarriesHistory, turns, compaction: compaction ?? null,
    out: digestFull(state, sessionCarriesHistory, turns, compaction),
}));

// ----------------------------------------------------------------------------
// process-lifecycle-runner.ts
// ----------------------------------------------------------------------------
const lifecycle = run([
    decl(runSrc, 'const TERMINAL_STATUSES ='),
    decl(runSrc, 'const CREATE_TOOL_NAMES ='),
    decl(runSrc, 'function getToolCallName('),
    decl(runSrc, 'function extractApplyPatchResultPaths('),
    decl(runSrc, 'export function scanTurnsForPlanFile('),
    decl(runSrc, 'export function asPlanFilePath('),
    decl(runSrc, 'function updateDreamMetadataFromResult('),
].join('\n'), ['TERMINAL_STATUSES', 'scanTurnsForPlanFile', 'asPlanFilePath', 'updateDreamMetadataFromResult']);

const tc = (toolName, args, result, extra = {}) => ({ type: 'tool-complete', toolCall: { name: toolName, args, result, ...extra } });
const turn = (...timeline) => ({ role: 'assistant', content: '', timeline });
const PLAN_TURNS = [
    [],
    [{ role: 'user', content: 'x' }],
    [turn(tc('create', { path: '/r/a.plan.md' }))],
    [turn(tc('write_file', { filePath: '/r/b.plan.md' }))],
    [turn(tc('create_file', { path: '', filePath: '/r/c.plan.md' }))],
    [turn(tc('edit', { path: '/r/d.plan.md' }))],
    [turn({ type: 'tool-start', toolCall: { name: 'create', args: { path: '/r/e.plan.md' } } })],
    [turn({ type: 'tool-complete' })],
    [turn(tc('create', { path: '/r/notes.md' }), tc('create', { path: '/r/f.plan.md' }), tc('create', { path: '/r/g.plan.md' }))],
    [turn(tc('create', { path: '/r/a.PLAN.md' }))],
    [turn(tc('create', undefined))],
    [turn(tc('create', null))],
    [turn(tc('create', { path: 42 }))],
    [turn(tc('create', { path: ['/r/arr.plan.md'] }))],
    [turn(tc('create', { path: { x: 1 } }))],
    [turn(tc('create', 'string args'))],
    [turn(tc('other', { path: '/r/h.plan.md' }, undefined, { toolName: 'create' }))],
    [turn(tc('create', { path: '/r/i.plan.md' }, undefined, { toolName: 'view' }))],
    [turn(tc('create', { path: '/r/j.plan.md' }, undefined, { toolName: '' }))],
    [turn(tc('apply_patch', { diff: '*** Begin Patch\n*** Add File: /r/k.plan.md\n+hi\n*** End Patch' }))],
    [turn(tc('apply_patch', { diff: '*** Add File:   /r/l.plan.md   \r\n' }))],
    [turn(tc('apply_patch', { diff: '*** Update File: /r/m.plan.md' }))],
    [turn(tc('apply_patch', {}, 'Added 2 file(s): /r/n.txt, /r/o.plan.md'))],
    [turn(tc('apply_patch', {}, 'Success. Added 1 file(s): /r/p.plan.md\nmore'))],
    [turn(tc('apply_patch', {}, 'Added x file(s): /r/q.plan.md'))],
    [turn(tc('apply_patch', {}, 'Added 1 file(s): \nadd: /r/r.plan.md'))],
    [turn(tc('apply_patch', {}, 'add:   /r/s.plan.md  \nadd:\nadd:   \nadd:/r/t.md'))],
    [turn(tc('apply_patch', {}, 'Add: /r/u.plan.md\n add: /r/v.plan.md'))],
    [turn(tc('apply_patch', { diff: '*** Add File: /r/w.plan.md' }, 'Added 1 file(s): /r/x.plan.md'))],
    [turn(tc('apply_patch', { diff: 42 }, 42))],
    [turn(tc('apply_patch', { path: '/r/y.plan.md' }))],
    [turn(tc('apply_patch', {}, 'Added 1 file(s): a.md\u2028add: /r/z.plan.md\radd: /r/zz.plan.md'))],
    [turn(tc('apply_patch', {}, 'Added 3 file(s): , ,/r/aa.plan.md'))],
    [turn(tc('apply_patch', {}, 'Added 1 file(s): /r/bb.md'), tc('create', { path: '/r/cc.plan.md' })), turn(tc('create', { path: '/r/dd.plan.md' }))],
    [{ role: 'user', timeline: [tc('create', { path: '/r/user.plan.md' })] }],
    [turn(tc('create', { path: '/r/\u00e9t\u00e9 \u{1F600}.plan.md' }))],
];
out.planFile = PLAN_TURNS.map(turns => ({ turns, out: lifecycle.scanTurnsForPlanFile(turns) ?? null }));
out.planFilePath = [
    '/home/user/feature.plan.md', 'C:\\Users\\dev\\fix.plan.md', 'D:/projects/plan.md', 'git pull --rebase', 'my-prompt.md',
    './relative/plan.md', '', '/', 'c:\\x', 'C:', 'C:x', '1:/x', '\\\\server\\share', ' /lead', 'é:/x', null, 42, true, ['/a'],
].map(value => ({ value, out: lifecycle.asPlanFilePath(value) ?? null }));
out.planFilePathUndefined = lifecycle.asPlanFilePath(undefined) ?? null;

// The token fields of the success path's `additionalUpdates`.
const tokenBlock = cut(runSrc, 'const tokenLimit = tokenUsage?.tokenLimit ?? current.tokenLimit;', '} : prevCumulative;');
const tokenSpread = cut(runSrc, '...(tokenLimit !== undefined ? { tokenLimit } : {}),', '...(cumulativeTokenUsage ? { cumulativeTokenUsage } : {}),');
const tokenUpdates = run(`function tokenUpdates(current, tokenUsage) { ${tokenBlock} return { ${tokenSpread} }; }`, ['tokenUpdates']).tokenUpdates;
const usage = (n, extra = {}) => ({ inputTokens: n, outputTokens: n + 1, cacheReadTokens: n + 2, cacheWriteTokens: n + 3, totalTokens: n * 4, turnCount: 1, ...extra });
const TOKENS = [
    [{}, undefined],
    [{ tokenLimit: 1000, currentTokens: 10, systemTokens: 1, toolDefinitionsTokens: 2, conversationTokens: 3 }, undefined],
    [{ cumulativeTokenUsage: usage(5) }, undefined],
    [{}, usage(10)],
    [{ tokenLimit: 1000, currentTokens: 10 }, usage(10, { tokenLimit: 2000, currentTokens: 20, systemTokens: 0, toolDefinitionsTokens: 7, conversationTokens: 13 })],
    [{ cumulativeTokenUsage: usage(5, { cost: 0.1, actualUsdCost: 0.2, duration: 100, tokenLimit: 9, currentTokens: 8 }) }, usage(10)],
    [{ cumulativeTokenUsage: usage(5, { cost: 0.1, actualUsdCost: 0.2, duration: 100 }) }, usage(10, { cost: 0.2, actualUsdCost: 0.1, duration: 50.5 })],
    [{ cumulativeTokenUsage: usage(5) }, usage(10, { cost: 0, actualUsdCost: 0, duration: 0, tokenLimit: 0 })],
    [{ cumulativeTokenUsage: { inputTokens: 1 } }, usage(3, { systemTokens: 4, conversationTokens: 5 })],
    [{ tokenLimit: null, currentTokens: null, cumulativeTokenUsage: null }, undefined],
    [{ tokenLimit: null }, usage(1, { tokenLimit: null, currentTokens: null })],
    [{ cumulativeTokenUsage: usage(1, { cost: null, tokenLimit: null }) }, usage(2, { cost: 1.5 })],
    [{ cumulativeTokenUsage: usage(1e15, { cost: 0.1 }) }, usage(1e15, { cost: 0.2 })],
];
out.tokenUpdates = TOKENS.map(([current, tokenUsage]) => ({ current, tokenUsage: tokenUsage ?? null, out: clean(tokenUpdates(current, tokenUsage)) }));

// The status a turn settles in: the success path's `additionalUpdates`
// (terminal: no change; a stop requested: cancelled; else completed) and the
// failure path (terminal: no change; a stop requested: cancelled; else failed).
const successGuard = cut(runSrc, 'if (TERMINAL_STATUSES.has(current.status)) return {};', '\n');
const successCancelled = cut(runSrc, "const wasCancelled = opts.cancelledTasks.has(task.id) || current.status === 'cancelling';", '\n');
const failureGuard = cut(runSrc, "if (!TERMINAL_STATUSES.has(currentProcess?.status ?? '')) {", '\n');
const failureCancelled = cut(runSrc, "const wasCancelled = opts.cancelledTasks.has(task.id) || currentProcess?.status === 'cancelling';", '\n');
const failureStatus = cut(runSrc, "const finalStatus = wasCancelled ? 'cancelled' : 'failed';", '\n');
const settled = run(`${decl(runSrc, 'const TERMINAL_STATUSES =')}
    function success(status, cancelled) {
        const current = { status }; const opts = { cancelledTasks: { has: () => cancelled } }; const task = {};
        ${successGuard.replace('return {};', 'return null;')}
        ${successCancelled}
        return wasCancelled ? 'cancelled' : 'completed';
    }
    function failure(status, cancelled) {
        const currentProcess = status === undefined ? undefined : { status }; const opts = { cancelledTasks: { has: () => cancelled } }; const task = {};
        ${failureGuard}
            ${failureCancelled}
            ${failureStatus}
            return finalStatus;
        }
        return null;
    }`, ['success', 'failure']);
out.settled = [];
for (const status of [undefined, 'queued', 'running', 'cancelling', 'completed', 'failed', 'cancelled', 'created', '']) {
    for (const cancelRequested of [false, true]) {
        out.settled.push({ outcome: 'success', status: status ?? null, cancelRequested, out: status === undefined ? null : settled.success(status, cancelRequested) });
        out.settled.push({ outcome: 'failure', status: status ?? null, cancelRequested, out: settled.failure(status, cancelRequested) });
    }
}
out.settled = out.settled.filter(c => !(c.outcome === 'success' && c.status === null));
out.terminalStatuses = [...lifecycle.TERMINAL_STATUSES];

const DREAM = [
    [{}, {}],
    [{ dream: { workspaceId: 'w' } }, undefined],
    [{ dream: { workspaceId: 'w' } }, { processes: { analyzerProcessId: 'a' } }],
    [{ dream: { workspaceId: 'w' } }, { processes: { criticProcessId: 'c' } }],
    [{ dream: { workspaceId: 'w', analyzerProcessId: 'old' } }, { processes: { analyzerProcessId: 'a', criticProcessId: 'c' } }],
    [{ dream: { workspaceId: 'w' } }, { processes: { analyzerProcessId: '', criticProcessId: 5 } }],
    [{ dream: { workspaceId: 'w' } }, { processes: [] }],
    [{ dream: { workspaceId: 'w' } }, { processes: null }],
    [{ dream: { workspaceId: 'w' } }, []],
    [{ dream: { workspaceId: 'w' } }, 'text'],
    [{ dream: [] }, { processes: { analyzerProcessId: 'a' } }],
    [{ dream: null }, { processes: { analyzerProcessId: 'a' } }],
    [{ dream: 'x' }, { processes: { analyzerProcessId: 'a' } }],
    [{ type: 'dream-run', dream: { trigger: 't' }, model: 'm' }, { success: true, processes: { analyzerProcessId: 'a', criticProcessId: 'c', other: 'x' } }],
];
out.dream = DREAM.map(([metadata, result]) => ({ metadata, result: result ?? null, out: clean(lifecycle.updateDreamMetadataFromResult(metadata, result)) }));

const followUpExpr = cut(runSrc, "followUpProcess?.status === 'failed' || followUpProcess?.status === 'cancelled'", ': undefined;');
const followUp = run(`function failureOf(followUpProcess) { const f = ${followUpExpr.replace(/;$/, '')}; return f ? f.message : undefined; }`, ['failureOf']).failureOf;
out.followUpFailure = [
    undefined, { status: 'completed' }, { status: 'failed' }, { status: 'failed', error: 'boom' }, { status: 'cancelled' },
    { status: 'cancelled', error: '' }, { status: 'cancelled', error: null }, { status: 'running', error: 'x' }, { status: 'cancelling' },
].map(proc => ({ process: proc ?? null, out: followUp(proc) ?? null }));

// ----------------------------------------------------------------------------
// title-generator.ts
// ----------------------------------------------------------------------------
const title = run(`${decl(titleSrc, 'export const TITLE_GENERATION_MODELS =').replace(/ as const satisfies[^;]*;/, ';')}
    function providerOf(provider) { return provider === 'freehand' ? 'copilot' : provider; }`, ['TITLE_GENERATION_MODELS', 'providerOf']);
if (!titleSrc.includes("return provider === 'freehand' ? 'copilot' : provider;")) throw new Error('title provider rule changed');
out.titlePolicy = ['copilot', 'codex', 'claude', 'freehand'].map(provider => ({ provider, titleProvider: title.providerOf(provider), out: title.TITLE_GENERATION_MODELS[title.providerOf(provider)] }));
const mismatch = cut(titleSrc, '`AI title generation used unexpected model', '`');
const mismatchOf = run(`function mismatchOf(result, policy) { return result.effectiveModel && result.effectiveModel !== policy.model ? ${mismatch} : undefined; }`, ['mismatchOf']).mismatchOf;
out.titleModelMismatch = [
    [undefined, 'haiku'], ['', 'haiku'], ['haiku', 'haiku'], ['sonnet', 'haiku'], ['gpt-6-luna', 'gpt-6-luna'], ['gpt-5', 'gpt-6-luna'],
].map(([effectiveModel, expected]) => ({ effectiveModel: effectiveModel ?? null, expected, out: mismatchOf({ effectiveModel }, { model: expected }) ?? null }));

fs.writeFileSync(path.join(__dirname, 'turn-golden.json'), `${JSON.stringify(out, null, 2)}\n`);
console.log('wrote turn-golden.json');

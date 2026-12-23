#!/usr/bin/env node
// Records what the pre-port TypeScript Ralph run steps (coc `server/ralph/`
// orchestrate-{iteration,final-check,submit}.ts, enqueue-{iteration,
// final-check,submit}.ts and record-iteration.ts) did, as golden.json.
//   NODE_PATH=<repo>/node_modules node generate-golden.cjs golden.json <compiled coc server dir>
//
// `runs`: every call a run made on its host, in order, the error it rejected
// with and the session files afterwards. `fail` names store methods made to
// throw. `tasks`, `submitTasks` and `submitPlans` are the task builders and
// the submit plan. The clock is fixed; a key set to `undefined` is written
// {"$undefined":true}.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const [, , outFile, server] = process.argv;
if (!server) throw new Error('usage: generate-golden.cjs <golden.json> <compiled coc server dir>');
const NOW = '2026-12-01T10:00:00.000Z';
const RealDate = Date;
global.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [NOW])); }
    static now() { return new RealDate(NOW).getTime(); }
};

const load = name => require(path.resolve(server, 'ralph', name));
const baseline = load('capture-baseline-sha.js');
const { orchestrateRalphIteration } = load('orchestrate-iteration.js');
const { orchestrateFinalCheck } = load('orchestrate-final-check.js');
const { orchestrateSubmitCompletion } = load('orchestrate-submit.js');
const iterationTasks = load('enqueue-iteration.js');
const submitTasks = load('enqueue-submit.js');
const native = require('@plusplusoneplusplus/coc-native');
const { setLogger } = require('@plusplusoneplusplus/coc-core');
const { RalphSessionStore } = native;

const UNDEF = { $undefined: true };
const plain = value => JSON.parse(JSON.stringify(value, function (_k, v) {
    return v === undefined && !Array.isArray(this) ? UNDEF : v;
}));

const WS = 'ws-1';
const SHA = 'a'.repeat(40);
const session = over => ({
    sessionId: 's', workspaceId: WS, originalGoal: 'Do the goal.', maxIterations: 5, currentIteration: 1,
    phase: 'executing', startedAt: '2026-12-01T09:00:00.000Z', iterations: [], ...over,
});
const completion = { reason: 'cap', processId: 'p-old', totalIterations: 4, completedAt: '2026-12-01T09:30:00.000Z' };
const progress = (n, signal, body) => `## Iteration ${n} — ${signal} — 2026-12-01T09:0${n}:00.000Z\n${body}\n`;

const next = 'Work.\n\nRALPH_PROGRESS:\nFiles: a.ts\nRemaining: write the tests\nRALPH_NEXT';
const done = 'Done.\n\nRALPH_PROGRESS:\nFiles: b.ts\nRemaining: none\nRALPH_COMPLETE';
const manual = 'RALPH_PROGRESS:\nFiles: a.ts\nDecisions: tests and build are complete.\n'
    + 'Remaining: manual verification only - user should run the product demo.\nRALPH_NEXT';
const ask = 'RALPH_PROGRESS:\nneed a choice\n\nRALPH_NEEDS_INPUT\n```json\n' + JSON.stringify({
    context: 'why',
    questions: [{ question: 'Which?', type: 'text', recommendation: 'A' }],
}) + '\n```';
const badAsk = 'RALPH_NEEDS_INPUT\n```json\n{"questions": [}\n```\nRALPH_NEXT';

const it = (name, responseText, over = {}) => ({
    name, kind: 'iteration', session: session(), enqueue: { id: 'task-new' }, ...over,
    input: {
        responseText, completedTaskId: 't1', processId: 'p1', workspaceId: WS, sessionId: 's',
        originalGoal: 'Do the goal.', currentIteration: 1, maxIterations: 5,
        ralphCtx: { phase: 'executing', sessionId: 's', currentIteration: 1, maxIterations: 5, originalGoal: 'Do the goal.' },
        workingDirectory: '/work', folderPath: '/folder', repoId: WS, existingTaskConfig: { model: 'm1' },
        ...over.input,
    },
});
const auto = {
    provider: 'claude',
    existingPayloadContext: {
        scheduleId: 'sch', autoProviderRouting: { requested: true, provider: 'claude' }, gone: undefined,
        taskGroup: { groupId: 's', itemKey: '1' }, ralph: { loopIndex: 2 },
    },
    existingTaskConfig: { model: 'opus', reasoningEffort: 'high', afterEffortTier: 'medium', timeoutMs: 5 },
};
const queueFull = { enqueue: { error: 'queue full' } };

const MARKER = 'RALPH_FINAL_CHECK_RESULT';
const block = (marker, body) => `${marker}\n\`\`\`json\n${JSON.stringify(body)}\n\`\`\``;
const gaps = goal => block(MARKER, {
    marker: MARKER, hasGaps: true, summary: 'One gap.',
    gaps: [{ id: 'GAP-01', title: 'Missing test', evidence: 'none', recommendedAction: 'Write it.' }],
    ...(goal ? { gapFixGoal: goal } : {}),
});
const clean = block(MARKER, { marker: MARKER, hasGaps: false, summary: 'All good.', gaps: [] });
const ended = over => session({
    phase: 'complete', terminalReason: 'RALPH_COMPLETE', currentIteration: 4,
    completedAt: '2026-12-01T09:50:00.000Z', ...over,
});
const check = over => ({
    checkIndex: 1, loopIndex: 1, sourceIteration: 4, startedAt: '2026-12-01T09:51:00.000Z', status: 'running', ...over,
});
const fc = (name, responseText, over = {}) => ({
    name, kind: 'finalCheck', session: ended({ finalChecks: [check()] }), enqueue: { id: 'task-gap' }, ...over,
    input: {
        workspaceId: WS, sessionId: 's', checkIndex: 1, loopIndex: 1, sourceIteration: 4, taskId: 't9',
        processId: 'p9', responseText, maxGapFixLoops: 3, workingDirectory: '/work', folderPath: '/folder',
        repoId: WS, provider: 'codex', existingTaskConfig: { model: 'm1' }, ...over.input,
    },
});
const sub = (name, responseText, over = {}) => ({
    name, kind: 'submit',
    session: ended({ submits: [{ submitIndex: 1, status: 'queued', taskId: 't5', startedAt: 'x' }] }), ...over,
    input: { workspaceId: WS, sessionId: 's', submitIndex: 1, taskId: 't5', processId: 'p5', responseText },
});
const submitted = body => block('RALPH_SUBMIT_RESULT', body);

const RUNS = [
    it('next', next, { headSha: SHA }),
    it('next, worktree session', next, { headSha: SHA, session: session({ worktree: { path: '/wt/s', status: 'active' } }) }),
    it('next, auto routing', next, { input: auto }),
    it('next, auto without a tier', next, { input: { ...auto, existingTaskConfig: { model: 'opus', afterEffortTier: 'huge' } } }),
    it('next, provider kept', next, {
        input: { provider: 'claude', existingTaskConfig: undefined, existingPayloadContext: { scheduleId: 'sch', attachments: [{ id: 1 }] } },
    }),
    it('next, human input dropped', next, {
        input: { ralphCtx: { humanInput: { iteration: 1 }, loopIndex: 3, extra: 'x', currentIteration: 1 } },
    }),
    it('next, no journal', next, { session: null, input: { noDataDir: true } }),
    it('next, no session id', next, { session: null, input: { sessionId: undefined, ralphCtx: undefined } }),
    it('next, no workspace', next, { session: null, input: { workspaceId: undefined } }),
    it('next, no record', next, { session: null }),
    it('next, no workspace and queue full', next, { session: null, ...queueFull, input: { workspaceId: undefined } }),
    it('next, queue full', next, queueFull),
    it('next, queue full, no journal', next, { ...queueFull, session: null, input: { noDataDir: true } }),
    it('next, queue full, outcome not saved', next, { ...queueFull, fail: { recordCompletion: 'outcome write failed' } }),
    it('next, queue full, publication throws', next, { ...queueFull, publishError: 'publication interrupted' }),
    it('next, agent wrote its section', next, { progress: progress(1, 'RALPH_NEXT', 'mine'), input: { iterationStartMs: 1 } }),
    it('next, agent wrote nothing', next, { progress: 'x\n', input: { iterationStartMs: 9e14 } }),
    it('next, cap raised in the journal', next, { session: session({ maxIterations: 9.7 }), input: { currentIteration: 5 } }),
    it('next, cap lowered in the journal', next, { session: session({ maxIterations: 2 }), input: { currentIteration: 2 } }),
    it('next, bad cap in the journal', next, { session: session({ maxIterations: 0 }), input: { currentIteration: 5 } }),
    it('next at the cap', next, { input: { currentIteration: 5 } }),
    it('next, manual work left', manual),
    it('next, progress unreadable', next, { fail: { readProgress: 'no progress' } }),
    it('next, journal append fails', next, { fail: { appendProgressSection: 'journal failed' } }),
    it('next, record write fails', next, { fail: { recordIterationOutcome: 'record failed' } }),
    it('complete', done),
    it('complete, auto routing', done, { input: { ...auto, ralphCtx: { loopIndex: 2 } } }),
    it('complete, later loop', done, {
        session: session({
            loops: [{ loopIndex: 1 }, { loopIndex: 4 }], finalChecks: [check({ sourceIteration: 9, status: 'completed' })],
        }),
    }),
    it('complete, already checked', done, { session: session({ finalChecks: [check({ sourceIteration: 1 })] }) }),
    it('complete twice', done, { repeat: 2 }),
    it('complete, no journal', done, { session: null, input: { noDataDir: true } }),
    it('complete, no session id', done, { session: null, input: { sessionId: undefined } }),
    it('complete, no record', done, { session: null, fail: { recordIterationOutcome: 'record failed' } }),
    it('complete, queue full', done, queueFull),
    it('complete, queue full, outcome not saved', done, { ...queueFull, fail: { recordCompletion: 'disk full' }, repeat: 2 }),
    it('complete, start record not saved', done, { fail: { upsertFinalCheckRecord: 'check failed' } }),
    it('complete, no progress body', 'RALPH_COMPLETE'),
    it('no signal', 'Some text.'),
    it('no signal, no session id', 'Some text.', { session: null, input: { sessionId: undefined } }),
    it('no signal, no workspace', 'Some text.', { session: null, input: { workspaceId: undefined } }),
    it('no signal, metadata fails', 'Some text.', { fail: { appendProgressSection: 'journal failed' } }),
    it('journal says complete', 'No token.', {
        progress: '# x\n' + progress(1, 'RALPH_COMPLETE', 'done'), input: { iterationStartMs: 1 },
    }),
    it('journal says next, pushed out of the window', 'No token.', {
        input: { iterationStartMs: 1 },
        progress: '# x\n' + progress(1, 'RALPH_NEXT', 'one') + progress(2, 'NONE', 'two')
            + progress(3, 'NONE', 'three') + progress(4, 'NONE', 'four'),
    }),
    it('question', ask),
    it('question, phase not marked', ask, { phaseError: 'no process' }),
    it('question, broadcast fails', ask, { awaitingError: 'socket gone' }),
    it('question, not saved', ask, { fail: { setPendingInput: 'disk full' } }),
    it('question, no journal', ask, { session: null, input: { noDataDir: true } }),
    it('question, malformed', badAsk),
    it('stored outcome', next, { session: session({ completion }) }),
    it('another workspace', next, { session: session({ workspaceId: 'other', completion }) }),

    fc('clean', clean),
    fc('clean, metadata fails', clean, {
        fail: { upsertFinalCheckRecord: 'check write failed', appendFinalCheckSection: 'append failed' },
    }),
    fc('clean, outcome not saved', clean, { fail: { recordCompletion: 'disk unavailable' } }),
    fc('clean, no session', clean, { session: null, fail: { upsertFinalCheckRecord: 'check write failed' } }),
    fc('clean, publication throws', clean, { publishError: 'crash before the subscriber' }),
    fc('gaps', gaps('Fix it.')),
    fc('gaps, own goal and cap', gaps(), { maxRalphIterations: 7 }),
    fc('gaps, auto routing', gaps('Fix it.'), {
        input: {
            extraContext: { scheduleId: 'sch', autoProviderRouting: { requested: true } },
            existingTaskConfig: auto.existingTaskConfig,
        },
    }),
    fc('gaps, second loop', gaps('Fix it.'), {
        session: ended({
            maxIterations: 12, loops: [{ loopIndex: 1, goal: 'g', startIteration: 1, startedAt: 'x' }],
            finalChecks: [check({ gapLoopStarted: true, status: 'completed' }), check({ checkIndex: 2 })],
        }),
        input: { checkIndex: 2, loopIndex: 2 },
    }),
    fc('gaps at the cap', gaps('Fix it.'), { input: { maxGapFixLoops: 0 } }),
    fc('gaps, loop not started', gaps('Fix it.'), { session: session({ finalChecks: [check()] }) }),
    fc('gaps, queue full', gaps('Fix it.'), queueFull),
    fc('no result, repaired', 'nope', { repair: true }),
    fc('no result, repair refused', 'nope', { repair: false }),
    fc('no result, repair throws', 'nope', { repair: { error: 'cannot repair' } }),
    fc('no result, no repair', 'nope'),
    fc('no result twice', 'nope', { repair: true, session: ended({ finalChecks: [check({ repairAttempted: true })] }) }),
    fc('no result, failure not saved', 'nope', {
        repair: false, fail: { upsertFinalCheckRecord: 'check write failed', appendFinalCheckSection: 'append failed' },
    }),
    fc('stored outcome', gaps('Fix it.'), { session: ended({ completion }) }),

    sub('submitted', submitted({ status: 'submitted', prUrl: 'https://x/1', prNumber: 1, commitShas: ['a', 'b'] })),
    sub('submitted, bare', submitted({ status: 'submitted' })),
    sub('failed', submitted({ status: 'failed', error: 'conflict', commitShas: ['a'] })),
    sub('failed, no reason', submitted({ status: 'failed' })),
    sub('no block', 'nothing'),
    sub('bad json', 'RALPH_SUBMIT_RESULT\n```json\n{"status": }\n```'),
    sub('not saved', submitted({ status: 'submitted' }), { fail: { upsertSubmitRecord: 'disk full' } }),
];

async function run(scenario) {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ralph-run-')));
    const repo = path.join(root, 'repos', WS);
    const dir = path.join(repo, 'ralph-sessions', 's');
    fs.mkdirSync(dir, { recursive: true });
    if (scenario.session) fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify(scenario.session, null, 2));
    if (scenario.progress) fs.writeFileSync(path.join(dir, 'progress.md'), scenario.progress);
    const { maxRalphIterations } = scenario;
    if (maxRalphIterations) fs.writeFileSync(path.join(repo, 'preferences.json'), JSON.stringify({ maxRalphIterations }));

    const calls = [];
    const call = (...entry) => calls.push(plain(entry));
    const fails = message => { if (message !== undefined) throw new Error(message); };
    const log = level => (_category, message) => call('log', level, message);
    setLogger({ debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') });
    baseline.gitHeadSha = async cwd => { call('headSha', cwd); return scenario.headSha; };
    native.registerRalphSessionChangeListener(root, record => call('changed', record.phase, record.completion?.reason ?? null));
    const originals = {};
    for (const [method, message] of Object.entries(scenario.fail ?? {})) {
        originals[method] = RalphSessionStore.prototype[method];
        RalphSessionStore.prototype[method] = async () => fails(message);
    }

    const {
        noDataDir, workingDirectory, folderPath, provider, repoId, existingPayloadContext, existingTaskConfig,
        extraContext, maxGapFixLoops, ...input
    } = scenario.input;
    const store = new RalphSessionStore({ dataDir: root });
    const common = {
        workingDirectory, folderPath, provider, repoId, existingTaskConfig,
        enqueueTask: task => { call('enqueue', task); fails(scenario.enqueue.error); return scenario.enqueue.id; },
        broadcastSessionComplete: event => { call('complete', event); fails(scenario.publishError); },
    };
    const runs = {
        iteration: () => orchestrateRalphIteration({ ...input, deps: {
            ...common, dataDir: noDataDir ? undefined : root, existingPayloadContext,
            broadcastAwaitingInput: event => { call('awaiting', event); fails(scenario.awaitingError); },
            processStore: { getProcess: async id => { call('markAwaiting', id); fails(scenario.phaseError); } },
        } }),
        finalCheck: () => orchestrateFinalCheck({ ...input, deps: {
            ...common, store, dataDir: root, maxGapFixLoops, extraContext,
            ...(scenario.repair === undefined ? {} : {
                requestRepairTurn: (_taskId, prompt) => { call('repair', prompt); fails(scenario.repair.error); return scenario.repair; },
            }),
        } }),
        submit: () => orchestrateSubmitCompletion({ ...input, deps: { store } }),
    };
    let error;
    for (let i = 0; i < (scenario.repeat ?? 1); i++) {
        try {
            await runs[scenario.kind]();
        } catch (err) {
            error = err.message;
        }
    }
    Object.assign(RalphSessionStore.prototype, originals);
    native.unregisterRalphSessionChangeListener(root);
    load('enqueue-final-check.js')._clearFinalCheckEnqueuedSet();

    const files = {};
    for (const name of fs.readdirSync(dir).sort()) files[name] = fs.readFileSync(path.join(dir, name), 'utf8');
    fs.rmSync(root, { recursive: true, force: true });
    const scrubbed = JSON.parse(JSON.stringify(calls).split(root).join('<root>'));
    return { ...plain(scenario), calls: scrubbed, ...(error === undefined ? {} : { error }), files };
}

const task = over => ({ workspaceId: WS, sessionId: 's', originalGoal: 'g', iteration: 2, maxIterations: 5, ...over });
const TASKS = [
    task(),
    task({ workspaceId: undefined }),
    task({ dataDir: '<root>', displayName: 'Own' }),
    task({
        provider: 'codex', model: 'm', reasoningEffort: 'low', effortTier: 'high', autoProviderRouting: true,
        workingDirectory: '/w', folderPath: '/f', continuationOfSessionId: 's',
    }),
    task({ humanInput: { iteration: 1, answeredAt: 'x', answers: [{ question: 'q', answer: 'a' }] } }),
    task({
        extraContext: {
            scheduleId: 'x', taskGroup: 1,
            ralph: { loopIndex: 2, finalCheck: {}, humanInput: 1, phase: 'grilling', custom: true, sessionId: 'no' },
        },
    }),
    task({ extraContext: { ralph: ['a'] } }),
];
const submitTask = over => ({
    workspaceId: WS, sessionId: 's', originalGoal: 'g', submitIndex: 2, progressPath: '/p.md', sessionStartedAt: 'a', ...over,
});
const SUBMIT_TASKS = [
    submitTask(),
    submitTask({
        baselineSha: 'b0', endSha: 'e0', excludeShas: ['x'], sessionCompletedAt: 'b', workingDirectory: '/w',
        folderPath: '/f',
    }),
];
const ran = (iteration, headSha) => ({ iteration, status: 'completed', ...(headSha ? { headSha } : {}) });
const RECORDS = [
    session(),
    session({ iterations: [ran(2, 'two'), ran(1, 'one'), { iteration: 3, status: 'running', headSha: 'three' }] }),
    session({
        iterations: [ran(1, 'one'), ran(1, 'again')],
        submits: [
            { submitIndex: 1, status: 'completed', commitShas: ['a', 'b', ''] },
            { submitIndex: 2, status: 'failed', commitShas: ['b', 'c'] },
            { submitIndex: 3, status: 'running' },
        ],
    }),
    session({ iterations: undefined, submits: [{ submitIndex: 1, status: 'queued' }] }),
];

(async () => {
    const runs = [];
    for (const scenario of RUNS) runs.push(await run(scenario));
    const golden = {
        now: NOW,
        runs,
        tasks: TASKS.map(input => plain({ input, task: iterationTasks.buildRalphIterationTask(input) })),
        submitTasks: SUBMIT_TASKS.map(input => plain({ input, task: submitTasks.buildSubmitTaskPayload(input) })),
        submitPlans: RECORDS.map(record => plain({ record, plan: {
            activeSubmit: submitTasks.findActiveSubmit(record),
            submitIndex: submitTasks.nextSubmitIndex(record),
            ...submitTasks.deriveSubmitCommitRange(record),
        } })),
    };
    fs.writeFileSync(outFile, JSON.stringify(golden, null, 1) + '\n');
})();

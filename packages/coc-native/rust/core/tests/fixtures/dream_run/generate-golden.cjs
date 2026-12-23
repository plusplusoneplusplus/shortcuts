// Generates golden.json from the TypeScript dream run this module replaced
// (packages/coc/src/server/{dreams/dream-runner,executors/dream-task-executor}.ts
// at commit 9231ba25):
//   build packages/coc there (and its deps),
//   NODE_PATH=<repo>/node_modules node generate-golden.cjs golden.json <that checkout>/packages/coc/dist/server
// Rust's tests/dream_run.rs and coc-native's test/dream-run-boundary.test.ts
// replay it. Each scenario runs tasks one after another against one store with
// a pinned clock and pinned id suffixes, and records what the run asked its
// host, its answer or error, and the stored lists.
const fs = require('fs');
const path = require('path');

const out = path.resolve(process.argv[2]);
const server = path.resolve(process.argv[3]);
const { DreamRunExecutor } = require(`${server}/dreams/dream-runner.js`);
const { DreamTaskExecutor } = require(`${server}/executors/dream-task-executor.js`);
const { DreamStore, NativeDatabase } = require('@plusplusoneplusplus/coc-native');

const W = 'ws-1';
const NOW = Date.parse('2026-06-11T00:00:00.000Z');
const json = value => (value === undefined ? null : JSON.parse(JSON.stringify(value)));

const entry = (id, overrides = {}) => ({
    id, workspaceId: W, status: 'completed', type: 'chat', startTime: '2026-06-10T00:00:00.000Z',
    endTime: '2026-06-10T00:05:00.000Z', promptPreview: `preview ${id}`, activityAt: '2026-06-10T00:05:00.000Z', ...overrides,
});
const turn = (turnIndex, overrides = {}) => ({
    role: turnIndex % 2 ? 'assistant' : 'user', content: `turn ${turnIndex}`, timestamp: '2026-06-10T00:01:00.000Z', turnIndex, ...overrides,
});
const candidate = (overrides = {}) => ({
    category: 'skill-or-prompt-improvement',
    sourceRanges: [{ processId: 'p-1', startTurnIndex: 0, endTurnIndex: 1 }],
    observedPattern: 'The user repeatedly restates code review constraints before asking for reviews.',
    whyItMatters: 'Repeated setup increases review friction and makes review behavior less consistent.',
    recommendation: 'Harden the code-review skill to include the recurring review constraints by default.',
    expectedImpact: 'Review requests become shorter while preserving high-signal review behavior.',
    confidence: 0.94,
    notAlreadyCoveredRationale: 'Existing review guidance does not encode this recurring setup pattern.',
    ...overrides,
});
const second = candidate({
    category: 'user-workflow-suggestion',
    observedPattern: 'Each release starts with the same five manual checks typed out one after another.',
    recommendation: 'Add one release checklist command that runs the five checks and prints a summary.',
});
const analyzer = (...candidates) => JSON.stringify({ candidates });
const critic = (...decisions) => JSON.stringify({ decisions });
const accept = (candidateIndex, extra = {}) => ({ candidateIndex, verdict: 'accept', rationale: `Evidence for ${candidateIndex} is repeated.`, ...extra });

const chats = [
    { entry: entry('p-1', { title: 'Reviews' }), turns: [turn(0), turn(1), turn(2, { streaming: true })] },
    { entry: entry('p-gone') },
    { entry: entry('p-running', { status: 'running' }), turns: [turn(0)] },
    { entry: entry('p-archived', { archived: true }), turns: [turn(0)] },
    { entry: entry('p-empty'), turns: [turn(0, { content: '  ' })] },
    { entry: entry('p-2'), turns: [turn(0), turn(1), turn(2, { deletedAt: '2026-06-10T02:00:00.000Z' }), turn(3)] },
];
const task = (payload = {}, rest = {}) => ({ id: 'task-1', type: 'dream-run', payload: { kind: 'dream-run', workspaceId: W, trigger: 'manual', ...payload }, config: {}, ...rest });

const scenarios = [
    {
        name: 'accepts, rejects and skips, then reads only new turns', chats,
        runs: [
            {
                task: task(
                    { provider: 'claude', reasoningEffort: 'high', timeoutMs: 1000, confidenceThreshold: 0.8, maxCandidates: 5, conversationLimit: 10 },
                    { config: { model: 'm-1' }, processId: 'queue_task-1' },
                ),
                steps: [
                    { processId: 'an-1', response: analyzer(candidate(), second, candidate({ confidence: 0.1 }), { category: 'nope' }) },
                    { processId: 'cr-1', response: critic(accept(0), { candidateIndex: 1, verdict: 'reject', rationale: 'Not actionable.' }) },
                ],
            },
            {
                task: task({ trigger: 'idle' }), addTurns: { 'p-1': [turn(3), turn(4)] },
                steps: [
                    { processId: 'an-2', response: analyzer(candidate({ sourceRanges: [{ processId: 'p-1', startTurnIndex: 3, endTurnIndex: 4 }], confidence: 0.99 }), { ...second, sourceRanges: [{ processId: 'p-1', startTurnIndex: 3, endTurnIndex: 3 }] }) },
                    { processId: 'cr-2', response: critic({ candidateIndex: 0, verdict: 'duplicate', rationale: 'Same as the first card.', dedupRationale: 'Card one covers it.' }, accept(1)) },
                ],
            },
            { task: task(), steps: [] },
        ],
    },
    { name: 'no chats', chats: [], runs: [{ task: task({ conversationLimit: 0 }), steps: [] }] },
    { name: 'the limit cuts the scan', chats, runs: [{ task: task({ conversationLimit: 1.5 }), steps: [{ processId: 'an-1', response: analyzer() }] }] },
    {
        name: 'the same candidate twice', chats,
        runs: [{ task: task(), steps: [{ processId: 'an-1', response: analyzer(candidate(), candidate()) }, { processId: 'cr-1', response: critic(accept(0), accept(1, { dedupRationale: 'New enough.' })) }] }],
    },
    { name: 'the analyzer answers prose', chats, runs: [{ task: task(), steps: [{ processId: 'an-1', response: 'I found nothing.' }] }] },
    { name: 'the analyzer step fails after it started', chats, runs: [{ task: task(), steps: [{ started: 'an-1', error: 'model unavailable' }] }] },
    { name: 'the analyzer step fails before it started', chats, runs: [{ task: task(), steps: [{ error: 'aborted' }] }] },
    {
        name: 'the critic step fails', chats,
        runs: [{ task: task(), steps: [{ started: 'an-early', processId: 'an-1', response: analyzer(candidate()) }, { started: 'cr-1', error: 'timed out' }] }],
    },
    {
        name: 'the critic answers prose', chats,
        runs: [{ task: task(), steps: [{ processId: 'an-1', response: analyzer(candidate()) }, { processId: 'cr-1', response: 'Fine.' }] }],
    },
    { name: 'the chats cannot be read', chats, readError: 'database is locked', runs: [{ task: task(), steps: [] }] },
    { name: 'the failure cannot be saved', chats, runs: [{ task: task(), steps: [{ started: 'an-1', error: 'model unavailable', wipe: true }] }] },
    { name: 'an unknown trigger', chats, runs: [{ task: task({ trigger: 'cron' }), steps: [] }] },
];

const toTurn = t => ({ ...t, timestamp: new Date(t.timestamp), ...(t.deletedAt ? { deletedAt: new Date(t.deletedAt) } : {}), timeline: [{ type: 'content' }] });

async function replay(scenario) {
    const db = new NativeDatabase(':memory:');
    let asked = [];
    const store = new DreamStore({ db, onRunChanged: run => asked.push({ changed: json(run) }) });
    const turns = new Map(scenario.chats.map(c => [c.entry.id, c.turns]));
    let steps = [];
    const executor = new DreamRunExecutor({
        store,
        processStore: {
            getProcessSummaries: async query => {
                asked.push({ chats: json(query) });
                if (scenario.readError) throw new Error(scenario.readError);
                return { entries: scenario.chats.map(c => c.entry), total: scenario.chats.length };
            },
            getConversationTurns: async id => { asked.push({ turns: id }); return turns.get(id)?.map(toTurn); },
        },
        runInternalStep: async ({ onProcessStarted, signal, ...request }) => {
            asked.push({ step: json(request) });
            const step = steps.shift();
            if (step.wipe) db.exec("DELETE FROM documents WHERE collection = 'dreams'");
            if (step.started) onProcessStarted(step.started);
            if (step.error) throw new Error(step.error);
            return { processId: step.processId, response: step.response };
        },
        resolveSystemPrompt: section => `system:${section}`,
        getDreamsEnabled: () => true,
        getWorkspaceDreamsEnabled: () => true,
    });
    const tasks = new DreamTaskExecutor({ getRunner: () => executor, cancelledTasks: new Set() });
    const runs = [];
    for (const [index, run] of scenario.runs.entries()) {
        asked = [];
        steps = [...run.steps];
        for (const [id, more] of Object.entries(run.addTurns ?? {})) turns.set(id, [...turns.get(id), ...more]);
        const nowMs = NOW + index * 60_000;
        const suffixes = ['a', 'b', 'c'].map(c => `${c.repeat(5)}${index}`);
        store.setClockForTesting(nowMs, suffixes);
        const outcome = await tasks.execute(run.task).then(result => ({ result: json(result) }), error => ({ error: error.message }));
        const rows = json(db.prepare("SELECT id, json FROM documents WHERE collection = 'dreams' ORDER BY id").all().map(({ id, json: text }) => ({ id, json: text })));
        runs.push({ ...json(run), nowMs, suffixes, asked, ...outcome, rows });
    }
    db.close();
    return { ...json(scenario), runs };
}

(async () => {
    const golden = [];
    for (const scenario of scenarios) golden.push(await replay(scenario));
    fs.writeFileSync(out, `${JSON.stringify(golden, null, 2)}\n`);
})().catch(error => { console.error(error); process.exit(1); });

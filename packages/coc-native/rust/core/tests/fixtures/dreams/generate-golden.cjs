// Generates golden.json from the TypeScript dream logic this module replaced
// (packages/coc/src/server/dreams/{dream-store,dream-analyzer,
// dream-source-selector,dream-runner}.ts before the Rust port, at commit
// 257d12d5ac):
//   build packages/coc there (and its deps),
//   node generate-golden.cjs golden.json <that checkout>/packages/coc/dist <coc-native dist dir>
// The coc-native dist only supplies NativeDatabase for the store scenarios.
// Rust's tests/dreams.rs, coc-native's test/dreams-boundary.test.ts and coc's
// test/server/dream-parity.test.ts replay it. The clock and Math.random are
// pinned per store operation; each operation records the time and the id
// suffixes it consumed, the answer or error, and the stored lists' JSON text.
const fs = require('fs');
const path = require('path');

const out = path.resolve(process.argv[2]);
const D = path.resolve(process.argv[3]);
const nativeDist = path.resolve(process.argv[4]);
const dreams = `${D}/server/dreams`;

// ---------------------------------------------------------------------------
// Pinned clock and randomness
// ---------------------------------------------------------------------------

const RealDate = Date;
let fakeNow = RealDate.parse('2026-06-10T00:00:00.000Z');
class FakeDate extends RealDate {
    constructor(...args) {
        if (args.length === 0) super(fakeNow);
        else super(...args);
    }
    static now() { return fakeNow; }
}
globalThis.Date = FakeDate;
let randomQueue = [];
Math.random = () => {
    if (randomQueue.length === 0) throw new Error('random queue exhausted');
    return randomQueue.shift();
};

const store = require(`${dreams}/dream-store.js`);
const analyzer = require(`${dreams}/dream-analyzer.js`);
const selector = require(`${dreams}/dream-source-selector.js`);
const runner = require(`${dreams}/dream-runner.js`);
const { NativeDatabase } = require(`${nativeDist}/index.js`);

const json = value => (value === undefined ? null : JSON.parse(JSON.stringify(value)));
const errorOf = error => ({
    message: error.message,
    ...(error.name === 'DreamCandidatePrefilterError' ? { reasons: error.reasons } : {}),
});

/** Deterministic PRNG (mulberry32). */
function rng(seed) {
    return () => {
        seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
const random = rng(20261222);

// ---------------------------------------------------------------------------
// Candidates and fingerprints
// ---------------------------------------------------------------------------

const range = (processId, start, end) => ({ processId, startTurnIndex: start, endTurnIndex: end });
const goodCandidate = (overrides = {}) => ({
    workspaceId: 'ws-1',
    category: 'skill-or-prompt-improvement',
    sourceRanges: [range('p-1', 0, 2)],
    observedPattern: 'User repeats the same review policy in every chat.',
    whyItMatters: 'Repeating the policy wastes time and is error prone.',
    recommendation: 'Create a review skill that carries the policy.',
    expectedImpact: 'Fewer repeated instructions and consistent reviews.',
    confidence: 0.9,
    notAlreadyCoveredRationale: 'No existing skill or card covers the policy.',
    ...overrides,
});
const omit = (obj, key) => { const copy = { ...obj }; delete copy[key]; return copy; };

const prefilterInputs = [
    goodCandidate(),
    goodCandidate({ runId: '  run-7  ', criticRationale: '  critic ok  ', dedupRationale: ' dedup ' }),
    goodCandidate({ runId: '   ', criticRationale: '   ', dedupRationale: '' }),
    goodCandidate({ criticRationale: null }),
    goodCandidate({ dedupRationale: 42 }),
    goodCandidate({ workspaceId: '  ws-trim  ' }),
    goodCandidate({ workspaceId: '   ' }),
    omit(goodCandidate(), 'workspaceId'),
    goodCandidate({ category: 'nope' }),
    goodCandidate({ category: 7 }),
    goodCandidate({ category: 'product-improvement' }),
    goodCandidate({ category: 'user-workflow-suggestion' }),
    goodCandidate({ sourceRanges: [] }),
    goodCandidate({ sourceRanges: 'p-1:0-2' }),
    goodCandidate({ sourceRanges: null }),
    omit(goodCandidate(), 'sourceRanges'),
    goodCandidate({ sourceRanges: [null, [], 'x', range('p-2', 1, 1)] }),
    goodCandidate({ sourceRanges: [range('  ', 0, 1)] }),
    goodCandidate({ sourceRanges: [range(' p-3 ', 0, 1)] }),
    goodCandidate({ sourceRanges: [range('p-1', -1, 2)] }),
    goodCandidate({ sourceRanges: [range('p-1', 1.5, 2)] }),
    goodCandidate({ sourceRanges: [range('p-1', 3, 2)] }),
    goodCandidate({ sourceRanges: [range('p-1', '0', 2)] }),
    goodCandidate({ sourceRanges: [{ processId: 5, startTurnIndex: 0 }] }),
    goodCandidate({ sourceRanges: [range('p-1', 0, 0), range('p-1', 2, 1e21)] }),
    goodCandidate({ observedPattern: 'short' }),
    goodCandidate({ observedPattern: '   1234567   ' }),
    goodCandidate({ observedPattern: '  12345678  ' }),
    goodCandidate({ whyItMatters: 12345678 }),
    goodCandidate({ recommendation: null }),
    omit(goodCandidate(), 'expectedImpact'),
    goodCandidate({ notAlreadyCoveredRationale: '' }),
    goodCandidate({ observedPattern: '😀😀😀😀' }),
    goodCandidate({ observedPattern: '😀😀😀' }),
    goodCandidate({ confidence: -0.1 }),
    goodCandidate({ confidence: 1.1 }),
    goodCandidate({ confidence: '0.9' }),
    goodCandidate({ confidence: null }),
    omit(goodCandidate(), 'confidence'),
    goodCandidate({ confidence: 0 }),
    goodCandidate({ confidence: 1 }),
    goodCandidate({ confidence: 0.30000000000000004 }),
    goodCandidate({ dedupFingerprint: '  My Custom\tFinger  Print ' }),
    goodCandidate({ dedupFingerprint: 'x'.repeat(200) }),
    goodCandidate({ dedupFingerprint: 'x'.repeat(201) }),
    goodCandidate({ dedupFingerprint: '😀'.repeat(100) }),
    goodCandidate({ dedupFingerprint: '😀'.repeat(101) }),
    goodCandidate({ dedupFingerprint: '' }),
    goodCandidate({ dedupFingerprint: '   ' }),
    goodCandidate({ dedupFingerprint: null }),
    goodCandidate({ dedupFingerprint: 12 }),
    goodCandidate({ dedupFingerprint: 'İSTANBUL\u00a0Σ' }),
    {},
    { workspaceId: 'ws', category: 'nope', sourceRanges: [], confidence: 2, dedupFingerprint: false },
];

const fingerprintInputs = [
    ['skill-or-prompt-improvement', 'Café résumé naïve', 'Use the ﬁle helper — always!'],
    ['product-improvement', 'ⅫⅫ   Roman', '¹²³ superscripts and ½'],
    ['user-workflow-suggestion', '  Hello,   World!! ', 'HELLO world'],
    ['product-improvement', 'Straße ΣΑΣ İstanbul', 'Ångström Ⓐ ＦＵＬＬ'],
    ['product-improvement', '日本語のテキスト', '😀 emoji only 😀'],
    ['product-improvement', '', ''],
    ['skill-or-prompt-improvement', 'tab\tnew\nline', 'under_score-dash.dot'],
];

const golden = {
    prefilter: prefilterInputs.map(input => {
        const result = store.prefilterDreamCandidate(input);
        return { input: json(input), result: json(result) };
    }),
    fingerprints: fingerprintInputs.map(([category, observedPattern, recommendation]) => ({
        input: { category, observedPattern, recommendation },
        fingerprint: store.buildDreamDedupFingerprint({ category, observedPattern, recommendation }),
    })),
};

// ---------------------------------------------------------------------------
// Store scenarios
// ---------------------------------------------------------------------------

async function runScenario(name, ops) {
    const db = new NativeDatabase(':memory:');
    const s = new store.DreamStore({ db });
    const select = db.prepare("SELECT workspace_id, id, json FROM documents WHERE collection = 'dreams' ORDER BY workspace_id, id");
    const steps = [];
    let tick = 0;
    for (const op of ops) {
        if (!op.sameTick) tick += 1;
        fakeNow = RealDate.parse('2026-06-10T00:00:00.000Z') + tick * 61_001;
        const randoms = op.randoms ?? (['createRun', 'createCandidate'].includes(op.op) ? [random()] : []);
        randomQueue = [...randoms];
        const suffixes = randoms.map(value => value.toString(36).slice(2, 8));
        if (op.op === 'seed') {
            db.prepare("INSERT OR REPLACE INTO documents (collection, workspace_id, id, json, updated_at) VALUES ('dreams', ?, ?, ?, 0)")
                .run(op.workspaceId, op.id, op.json);
            steps.push({ op: 'seed', workspaceId: op.workspaceId, id: op.id, json: op.json });
            continue;
        }
        const resolve = v => (typeof v === 'function' ? v(steps)
            : Array.isArray(v) ? v.map(resolve)
                : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolve(x)])) : v);
        const args = op.args.map(resolve);
        let result;
        let error;
        try {
            result = await s[op.op](...args);
        } catch (e) {
            error = errorOf(e);
        }
        if (randomQueue.length > 0) throw new Error(`${name}: ${op.op} left randoms unused`);
        steps.push({
            op: op.op,
            args: json(args),
            nowMs: fakeNow,
            suffixes,
            ...(error ? { error } : { result: json(result) }),
            rows: select.all().map(row => ({ workspace_id: row.workspace_id, id: row.id, json: row.json })),
        });
    }
    db.close();
    return { name, steps };
}

const resultAt = index => steps => steps[index].result.id;

const W = 'ws-1';
const store0 = [];
store0.push(['runs lifecycle', [
    { op: 'createRun', args: [{ workspaceId: '  ws-1 ', trigger: 'idle', provider: 'claude', model: ' m-1 ', reasoningEffort: 'high', timeoutMs: 1500.9 }] },
    { op: 'createRun', args: [{ workspaceId: W, trigger: 'manual' }] },
    { op: 'listRuns', args: [W] },
    { op: 'getRun', args: [W, resultAt(0)] },
    { op: 'getRun', args: [W, 'missing-run'] },
    { op: 'getRun', args: [W, 'bad id!'] },
    { op: 'completeRun', args: [W, resultAt(0), {
        sourceRanges: [range('p-b', 3, 4), range('p-a', 5, 6), range(' p-a ', 1, 2), range('p-b', 3, 4), range('P-a', 0, 0), range('p-a', 1, 1)],
        candidateCardIds: [' card-1 ', 'card-2', 'card-1'],
        analyzerProcessId: ' an-1 ',
        criticProcessId: 'cr-1',
    }] },
    { op: 'completeRun', args: [W, resultAt(0), { sourceRanges: [] }] },
    { op: 'failRun', args: [W, resultAt(1), { error: '  boom  ', sourceRanges: [range('p-c', 0, 0)], candidateCardIds: [] }] },
    { op: 'listCoveredSourceRanges', args: [W] },
    { op: 'listRuns', args: [W] },
    { op: 'listRuns', args: ['ws-empty'] },
]]);
store0.push(['run validation', [
    { op: 'createRun', args: [{ workspaceId: '   ', trigger: 'manual' }], randoms: [] },
    { op: 'createRun', args: [{ workspaceId: W, trigger: 'cron' }], randoms: [] },
    { op: 'createRun', args: [{ workspaceId: W, trigger: 'manual', provider: 'gpt' }], randoms: [] },
    { op: 'createRun', args: [{ workspaceId: W, trigger: 'manual', model: 5 }], randoms: [] },
    { op: 'createRun', args: [{ workspaceId: W, trigger: 'manual', model: '  ' }], randoms: [] },
    { op: 'createRun', args: [{ workspaceId: W, trigger: 'manual', reasoningEffort: 'max' }], randoms: [] },
    { op: 'createRun', args: [{ workspaceId: W, trigger: 'manual', timeoutMs: 0 }], randoms: [] },
    { op: 'createRun', args: [{ workspaceId: W, trigger: 'manual', timeoutMs: '5' }], randoms: [] },
    { op: 'completeRun', args: [W, 'bad id!', { sourceRanges: [] }] },
    { op: 'createRun', args: [{ workspaceId: W, trigger: 'manual', timeoutMs: 1 }] },
    { op: 'completeRun', args: [W, 'bad id!', { sourceRanges: [] }] },
    { op: 'completeRun', args: [W, 'nope', { sourceRanges: [] }] },
    { op: 'completeRun', args: [W, resultAt(9), {}] },
    { op: 'completeRun', args: [W, resultAt(9), { sourceRanges: [range('p', 2, 1), null] }] },
    { op: 'completeRun', args: [W, resultAt(9), { sourceRanges: [], candidateCardIds: 'x' }] },
    { op: 'completeRun', args: [W, resultAt(9), { sourceRanges: [], candidateCardIds: ['ok', ' '] }] },
    { op: 'completeRun', args: [W, resultAt(9), { sourceRanges: [], candidateCardIds: ['bad id'] }] },
    { op: 'completeRun', args: [W, resultAt(9), { sourceRanges: [], analyzerProcessId: 3 }] },
    { op: 'completeRun', args: [W, resultAt(9), { sourceRanges: [], criticProcessId: ' ' }] },
    { op: 'failRun', args: [W, resultAt(9), { error: '   ' }] },
    { op: 'failRun', args: [W, resultAt(9), { error: 'e', sourceRanges: 'x' }] },
    { op: 'failRun', args: [W, resultAt(9), { error: 'e', sourceRanges: null, analyzerProcessId: 'a' }] },
    { op: 'failRun', args: [W, resultAt(9), { error: 'again' }] },
]]);
store0.push(['id collisions', [
    { op: 'createRun', args: [{ workspaceId: W, trigger: 'manual' }], randoms: [0.123456789] },
    { op: 'createRun', args: [{ workspaceId: W, trigger: 'manual' }], randoms: [0.123456789, 0.987654321], sameTick: true },
    { op: 'createCandidate', args: [goodCandidate()], randoms: [0.5] },
    { op: 'createCandidate', args: [goodCandidate()], randoms: [0.5, 0.5, 0.25], sameTick: true },
]]);
store0.push(['cards lifecycle', [
    { op: 'createCandidate', args: [goodCandidate({ runId: 'run-1', criticRationale: 'critic', dedupRationale: 'dedup' })] },
    { op: 'createCandidate', args: [goodCandidate({ workspaceId: ' ws-1 ', dedupFingerprint: 'Shared Print' })] },
    { op: 'createCandidate', args: [goodCandidate({ dedupFingerprint: 'shared print' })] },
    { op: 'createCandidate', args: [goodCandidate({ dedupFingerprint: 'shared-print', sourceRanges: [range('p-9', 4, 4)] })] },
    { op: 'createCandidate', args: [goodCandidate({ confidence: 3 })], randoms: [] },
    { op: 'promoteCandidate', args: [W, resultAt(1), { criticRationale: 'looks right' }] },
    { op: 'promoteCandidate', args: [W, resultAt(2), { criticRationale: 'also' }] },
    { op: 'promoteCandidate', args: [W, resultAt(3), { dedupRationale: '' }] },
    { op: 'promoteCandidate', args: [W, resultAt(1), {}] },
    { op: 'promoteCandidate', args: [W, resultAt(0), { criticRationale: '', dedupRationale: 'why' }] },
    { op: 'promoteCandidate', args: [W, 'missing', {}] },
    { op: 'promoteCandidate', args: [W, 'bad id!', {}] },
    { op: 'promoteCandidate', args: ['ws-empty', 'bad id!', {}] },
    { op: 'listCards', args: [W] },
    { op: 'listCards', args: [W, { includeHidden: true }] },
    { op: 'listCards', args: [W, { statuses: 'superseded' }] },
    { op: 'listCards', args: [W, { statuses: ['visible', 'superseded', 'visible'] }] },
    { op: 'listCards', args: [W, { statuses: [] }] },
    { op: 'listCards', args: [W, { statuses: '' , includeHidden: true }] },
    { op: 'listCards', args: [W, { statuses: ['visible', 'bogus'] }] },
    { op: 'getCard', args: [W, resultAt(0)] },
    { op: 'getCard', args: [W, 'nope'] },
    { op: 'getCard', args: [W, 'bad id!'] },
    { op: 'findCardsByFingerprint', args: [W, '  SHARED   print '] },
    { op: 'findCardsByFingerprint', args: [W, ''] },
    { op: 'findCardsByFingerprint', args: [W, 'y'.repeat(201)] },
    { op: 'approveCard', args: [W, resultAt(1)] },
    { op: 'approveCard', args: [W, resultAt(1)] },
    { op: 'dismissCard', args: [W, resultAt(0), { dedupRationale: 'not useful' }] },
    { op: 'dismissCard', args: [W, 'nope', {}] },
    { op: 'convertCard', args: [W, resultAt(1), { artifactType: 'note', artifactId: '  note-1 ', artifactUrl: '  ' }] },
    { op: 'convertCard', args: [W, resultAt(1), { artifactType: 'note', artifactId: 'note-2' }] },
    { op: 'convertCard', args: [W, resultAt(0), { artifactType: 'memory', artifactId: '  ' }] },
    { op: 'markSuperseded', args: [W, resultAt(2), { supersededByCardId: resultAt(2), dedupRationale: 'x' }] },
    { op: 'markSuperseded', args: [W, resultAt(2), { dedupRationale: '   ' }] },
    { op: 'markSuperseded', args: [W, resultAt(1), { dedupRationale: 'too late' }] },
    { op: 'listCoveredSourceRanges', args: [W] },
]]);
store0.push(['convert and supersede', [
    { op: 'createCandidate', args: [goodCandidate()] },
    { op: 'createCandidate', args: [goodCandidate({ recommendation: 'Another recommendation entirely.' })] },
    { op: 'promoteCandidate', args: [W, resultAt(0), {}] },
    { op: 'convertCard', args: [W, resultAt(0), { artifactType: 'work-item', artifactId: 'wi-1', artifactUrl: ' https://example.invalid/wi-1 ', extra: true }] },
    { op: 'markSuperseded', args: [W, resultAt(1), { supersededByCardId: resultAt(0), dedupRationale: '  same idea  ' }] },
    { op: 'markSuperseded', args: [W, resultAt(1), { supersededByCardId: 'other', dedupRationale: 'again' }] },
    { op: 'listCards', args: [W, { includeHidden: true }] },
]]);
store0.push(['stored records keep key order', [
    { op: 'seed', workspaceId: W, id: 'cards', json: '[{"status":"visible","id":"legacy-1","extra":{"b":1,"a":[1.50,"x"]},"updatedAt":"2026-01-02T00:00:00.000Z","createdAt":"2026-01-01T00:00:00.000Z","dedupFingerprint":"fp","sourceRanges":[{"endTurnIndex":3,"startTurnIndex":1,"processId":"p-z"}]},{"id":"legacy-2","status":"candidate","dedupFingerprint":"fp","updatedAt":"2026-01-03T00:00:00.000Z","createdAt":"2026-01-01T00:00:00.000Z","sourceRanges":[]},{"id":"legacy-3","status":"candidate","updatedAt":"2026-01-03T00:00:00.000Z","createdAt":"2026-01-02T00:00:00.000Z","sourceRanges":[{"processId":"p-a","startTurnIndex":0,"endTurnIndex":0}]}]' },
    { op: 'seed', workspaceId: W, id: 'runs', json: '[{"status":"completed","id":"run-old","startedAt":"2026-01-01T00:00:00.000Z","sourceRanges":[{"processId":"p-a","startTurnIndex":0,"endTurnIndex":0},{"processId":"p-m","startTurnIndex":1e0,"endTurnIndex":2}]},{"id":"run-live","status":"running","startedAt":"2026-01-05T00:00:00.000Z","sourceRanges":[],"weird":null}]' },
    { op: 'listCards', args: [W, { includeHidden: true }] },
    { op: 'listCoveredSourceRanges', args: [W] },
    { op: 'promoteCandidate', args: [W, 'legacy-2', { criticRationale: 'c' }] },
    { op: 'promoteCandidate', args: [W, 'legacy-3', {}] },
    { op: 'approveCard', args: [W, 'legacy-1'] },
    { op: 'completeRun', args: [W, 'run-live', { sourceRanges: [range('p-q', 0, 1)], criticProcessId: 'c-1' }] },
    { op: 'listRuns', args: [W] },
    { op: 'seed', workspaceId: 'ws-null', id: 'cards', json: 'null' },
    { op: 'listCards', args: ['ws-null', { includeHidden: true }] },
]]);

// ---------------------------------------------------------------------------
// Analysis
// ---------------------------------------------------------------------------

const ts = iso => iso;
const selection = {
    workspaceId: W,
    conversations: [
        {
            processId: 'p-1', workspaceId: W, title: '  Title one ', promptPreview: 'preview one',
            startTime: ts('2026-06-10T00:00:00.000Z'), activityAt: '2026-06-10T00:05:00.000Z',
            sourceRanges: [range('p-1', 0, 1), range('p-1', 3, 3)],
            turns: [
                { turnIndex: 0, role: 'user', content: 'Please review with the strict policy.', timestamp: '2026-06-10T00:00:00.000Z' },
                { turnIndex: 1, role: 'assistant', content: 'x'.repeat(1990) + '😀'.repeat(10), timestamp: '2026-06-10T00:01:00.000Z' },
                { turnIndex: 3, role: 'user', content: 'y'.repeat(2000), timestamp: '2026-06-10T00:02:00.000Z' },
            ],
            uncoveredTurnCount: 3, visibleTurnCount: 4,
        },
        {
            processId: 'p-2', workspaceId: W, title: '   ', promptPreview: '', startTime: '2026-06-10T00:00:00.000Z',
            activityAt: '2026-06-10T00:06:00.000Z', sourceRanges: [range('p-2', 2, 2)],
            turns: [{ turnIndex: 2, role: 'user', content: 'Short', timestamp: '2026-06-10T00:03:00.000Z' }],
            uncoveredTurnCount: 1, visibleTurnCount: 1,
        },
        {
            processId: 'p-3', workspaceId: W, promptPreview: 'preview three', startTime: '2026-06-10T00:00:00.000Z',
            activityAt: '2026-06-10T00:07:00.000Z', sourceRanges: [range('p-3', 0, 0)],
            turns: [{ turnIndex: 0, role: 'user', content: 'Third', timestamp: '2026-06-10T00:04:00.000Z' }],
            uncoveredTurnCount: 1, visibleTurnCount: 1,
        },
    ],
    scannedProcessCount: 7,
    skipped: { wrongWorkspace: 1, nonCompleted: 2, archived: 0, missingProcess: 0, noVisibleTurns: 1, fullyCovered: 0 },
};
const allowed = selection.conversations.flatMap(c => c.sourceRanges);

const analysisPromptCases = [
    { workspaceId: W, runId: 'run-1', selection },
    { workspaceId: W, selection, policy: { confidenceThreshold: 0.7, maxCandidates: 3.9 } },
    { workspaceId: W, runId: '', selection, policy: { confidenceThreshold: 7, maxCandidates: -2 } },
    { workspaceId: W, selection, policy: { confidenceThreshold: -1, maxCandidates: 0.5 } },
    { workspaceId: W, selection, policy: { confidenceThreshold: Number.NaN, maxCandidates: Infinity } },
    { workspaceId: W, selection: { ...selection, conversations: [] } },
];

const existingCards = [
    {
        id: 'card-a', workspaceId: W, category: 'product-improvement', status: 'visible', sourceRanges: [],
        observedPattern: 'Pattern A', whyItMatters: 'Matters A', recommendation: 'Recommend A', expectedImpact: 'Impact A',
        confidence: 0.9, dedupFingerprint: 'fp-a', notAlreadyCoveredRationale: 'n', createdAt: 'c', updatedAt: 'u',
    },
    { id: 'card-b', status: '', observedPattern: '', whyItMatters: 'Matters B', recommendation: '', dedupFingerprint: '' },
];
const relatedRecords = [
    { kind: 'work-item', id: 'wi-1', status: 'open', title: 'Work item', summary: 'Summary of the work item' },
    { kind: 'skill-hardening-record', id: 'sh-1', summary: 'Hardened skill', recommendation: 'Keep it', dedupFingerprint: 'fp-x' },
];

const rawCandidate = (overrides = {}) => ({
    category: 'skill-or-prompt-improvement',
    sourceRanges: [range('p-1', 0, 1)],
    observedPattern: 'User repeats the same review policy.',
    whyItMatters: 'Repeating it wastes the user time.',
    recommendation: 'Add a reusable review skill.',
    expectedImpact: 'Consistent reviews with less typing.',
    confidence: 0.92,
    notAlreadyCoveredRationale: 'Nothing covers this yet.',
    ...overrides,
});
const analysisResponse = JSON.stringify({
    candidates: [
        rawCandidate(),
        'not an object',
        null,
        [1],
        rawCandidate({ confidence: 0.5 }),
        rawCandidate({ sourceRanges: [range('p-1', 0, 2)] }),
        rawCandidate({ sourceRanges: [range('p-9', 0, 0)] }),
        rawCandidate({ category: 'bogus', observedPattern: 'x' }),
        rawCandidate({ recommendation: 'Second distinct recommendation here.', sourceRanges: [range('p-1', 3, 3), range('p-2', 2, 2)], dedupFingerprint: ' Custom FP ' }),
        rawCandidate({ recommendation: 'Third one, over the limit maybe.', sourceRanges: [range('p-3', 0, 0)], extraField: 'dropped' }),
        rawCandidate({ recommendation: 'Fourth candidate for the limit.', confidence: 1 }),
    ],
});

const normalizeCases = [
    { raw: analysisResponse, options: { workspaceId: W, runId: 'run-1', allowedSourceRanges: allowed } },
    { raw: '```json\n' + analysisResponse + '\n```', options: { workspaceId: W, allowedSourceRanges: allowed, confidenceThreshold: 0.95, maxCandidates: 2 } },
    { raw: '```\n' + analysisResponse + '```  ', options: { workspaceId: W, allowedSourceRanges: allowed, maxCandidates: 1 } },
    { raw: '  ```json' + analysisResponse + '```', options: { workspaceId: W, allowedSourceRanges: allowed, confidenceThreshold: 0 } },
    { raw: 'not json at all ' + '😀'.repeat(120), options: { workspaceId: W, allowedSourceRanges: allowed } },
    { raw: '[1,2]', options: { workspaceId: W, allowedSourceRanges: allowed } },
    { raw: '"text"', options: { workspaceId: W, allowedSourceRanges: allowed } },
    { raw: '{"candidates":{}}', options: { workspaceId: W, allowedSourceRanges: allowed } },
    { raw: '{"candidates":[]}', options: { workspaceId: W, allowedSourceRanges: allowed } },
    { raw: '```json```', options: { workspaceId: W, allowedSourceRanges: allowed } },
    { raw: '```', options: { workspaceId: W, allowedSourceRanges: allowed } },
    { raw: '``` {"candidates":[]} ```', options: { workspaceId: W, allowedSourceRanges: [] } },
];

const criticCases = [
    '{"decisions":[{"candidateIndex":0,"verdict":"accept","rationale":"  good  "}]}',
    '{"decisions":[{"candidateIndex":0,"verdict":"duplicate","rationale":"dup","dedupRationale":" same ","duplicateOfCardId":" card-a "},{"candidateIndex":2,"verdict":"reject","rationale":"meh","dedupRationale":"   ","duplicateOfCardId":""}]}',
    '{"decisions":[]}',
    '{"decisions":"no"}',
    '{"decisions":[null]}',
    '{"decisions":[{"candidateIndex":-1,"verdict":"accept","rationale":"r"}]}',
    '{"decisions":[{"candidateIndex":1.5,"verdict":"accept","rationale":"r"}]}',
    '{"decisions":[{"candidateIndex":0,"verdict":"maybe","rationale":"r"}]}',
    '{"decisions":[{"candidateIndex":0,"verdict":"accept","rationale":"   "}]}',
    '{"decisions":[{"candidateIndex":0,"verdict":"duplicate","rationale":"r"}]}',
    'nope',
    '```json\n{"decisions":[{"candidateIndex":3,"verdict":"accept","rationale":"r"}]}\n```',
];

const normalizedForCritic = analyzer.normalizeDreamAnalysisCandidates(analysisResponse, { workspaceId: W, runId: 'run-1', allowedSourceRanges: allowed }).candidates;

golden.analysisPrompts = analysisPromptCases.map(input => ({ input: json(input), prompt: analyzer.buildDreamAnalysisPrompt(input) }));
golden.criticPrompts = [
    { candidates: normalizedForCritic, existingCards, relatedRecords },
    { candidates: normalizedForCritic.slice(0, 1) },
    { candidates: [], existingCards: [], relatedRecords: [] },
].map(input => ({ input: json(input), prompt: analyzer.buildDreamCriticPrompt(input) }));
golden.normalize = normalizeCases.map(({ raw, options }) => {
    try {
        return { raw, options: json(options), result: json(analyzer.normalizeDreamAnalysisCandidates(raw, options)) };
    } catch (e) {
        return { raw, options: json(options), error: e.message };
    }
});
golden.critic = criticCases.map(raw => {
    try {
        return { raw, decisions: json(analyzer.parseDreamCriticResponse(raw)) };
    } catch (e) {
        return { raw, error: e.message };
    }
});

// analyzeDreamConversations end to end with scripted step answers.
const analyzeCases = [
    {
        name: 'accept, reject, duplicate and omitted',
        options: { workspaceId: ` ${W} `, runId: 'run-1', selection, existingCards, relatedRecords, model: 'm', provider: 'claude', reasoningEffort: 'low', timeoutMs: 10, parentProcessId: 'parent-1' },
        responses: [analysisResponse, '{"decisions":[{"candidateIndex":0,"verdict":"accept","rationale":"good","dedupRationale":"d"},{"candidateIndex":8,"verdict":"duplicate","rationale":"dup","dedupRationale":"same","duplicateOfCardId":"card-a"},{"candidateIndex":0,"verdict":"accept","rationale":"later wins"},{"candidateIndex":9,"verdict":"reject","rationale":"weak"}]}'],
    },
    {
        name: 'no eligible conversations',
        options: { workspaceId: W, selection: { ...selection, conversations: [] } },
        responses: [],
    },
    {
        name: 'critic decides nothing',
        options: { workspaceId: W, selection, confidenceThreshold: 0.99 },
        responses: [analysisResponse, '{"decisions":[]}'],
    },
    {
        name: 'nothing survives the prefilter',
        options: { workspaceId: W, selection },
        responses: ['{"candidates":[{"category":"bogus"}]}'],
    },
    {
        name: 'bad critic answer',
        options: { workspaceId: W, selection, maxCandidates: 1 },
        responses: [analysisResponse, 'not json'],
    },
    {
        name: 'workspace mismatch',
        options: { workspaceId: 'other', selection },
        responses: [],
    },
    {
        name: 'empty workspace',
        options: { workspaceId: '  ', selection },
        responses: [],
    },
];
golden.analyze = [];

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------

const turn = (turnIndex, overrides = {}) => ({
    role: 'user', content: `turn ${turnIndex} content`, timestamp: '2026-06-10T01:00:00.000Z', turnIndex, ...overrides,
});
const entry = (id, overrides = {}) => ({
    id, workspaceId: W, status: 'completed', type: 'chat',
    startTime: '2026-06-10T00:00:00.000Z', endTime: '2026-06-10T00:01:00.000Z',
    promptPreview: `preview ${id}`, lastEventAt: '2026-06-10T00:01:00.000Z', activityAt: '2026-06-10T00:01:00.000Z',
    ...overrides,
});
const baseProcesses = [
    { entry: entry('p-running', { status: 'running' }), turns: [turn(0)] },
    { entry: entry('p-archived', { archived: true }), turns: [turn(0)] },
    { entry: entry('p-other', { workspaceId: 'ws-other' }), turns: [turn(0)] },
    { entry: entry('p-missing'), turns: null },
    { entry: entry('p-empty'), turns: [turn(0, { deletedAt: '2026-06-10T02:00:00.000Z' }), turn(1, { archived: true }), turn(2, { content: '   ' })] },
    { entry: entry('p-covered'), turns: [turn(0), turn(1, { role: 'assistant' })] },
    {
        entry: entry('p-good', { title: 'Good process', activityAt: undefined }),
        turns: [
            turn(6, { content: ' six ' }), turn(0), turn(1, { role: 'assistant', content: ' one ' }),
            turn(2, { streaming: true }), turn(3, { interrupted: true }), turn(4), turn(5), turn(9), turn(10, { role: 'assistant' }),
        ],
    },
    { entry: entry('p-plain', { title: '', endTime: undefined, activityAt: undefined, lastEventAt: undefined }), turns: [turn(2), turn(1)] },
    { entry: entry('p-late'), turns: [turn(0)] },
];
const selectionCases = [
    { name: 'summaries', mode: 'summaries', options: { workspaceId: ` ${W} `, coveredRanges: [range('p-covered', 0, 1), range(' p-good ', 0, 0), range('p-good', 4, 5)] }, processes: baseProcesses },
    { name: 'limit cuts the scan', mode: 'summaries', options: { workspaceId: W, limit: 1.7 }, processes: baseProcesses },
    { name: 'recent with process fallback', mode: 'recent', options: { workspaceId: W, limit: 500, coveredRanges: [] }, processes: baseProcesses },
    { name: 'all processes', mode: 'processes', options: { workspaceId: W, limit: -4 }, processes: baseProcesses.filter(p => p.turns) },
    { name: 'bad covered process', mode: 'summaries', options: { workspaceId: W, coveredRanges: [range('  ', 0, 0)] }, processes: [] },
    { name: 'bad covered start', mode: 'summaries', options: { workspaceId: W, coveredRanges: [range('p', -1, 0)] }, processes: [] },
    { name: 'bad covered end', mode: 'summaries', options: { workspaceId: W, coveredRanges: [range('p', 2, 1)] }, processes: [] },
    { name: 'empty workspace', mode: 'summaries', options: { workspaceId: '  ' }, processes: [] },
];

function toTurn(t) {
    return { ...t, timestamp: new Date(t.timestamp), ...(t.deletedAt ? { deletedAt: new Date(t.deletedAt) } : {}), timeline: [] };
}
function fakeSelectionStore(mode, processes, calls) {
    const turnsById = new Map(processes.map(p => [p.entry.id, p.turns]));
    const entries = processes.map(p => json(p.entry));
    if (mode === 'summaries') {
        return {
            getProcessSummaries: async query => { calls.push({ getProcessSummaries: json(query) }); return { entries, total: entries.length }; },
            getConversationTurns: async id => { calls.push({ getConversationTurns: id }); const t = turnsById.get(id); return t ? t.map(toTurn) : undefined; },
        };
    }
    if (mode === 'recent') {
        return {
            listRecentProcesses: async query => { calls.push({ listRecentProcesses: json(query) }); return entries; },
            getProcess: async (id, ws) => {
                calls.push({ getProcess: [id, ws] });
                const t = turnsById.get(id);
                return t ? { id, conversationTurns: t.map(toTurn) } : undefined;
            },
        };
    }
    return {
        getAllProcesses: async query => {
            calls.push({ getAllProcesses: json(query) });
            return processes.map(p => ({
                id: p.entry.id, type: p.entry.type, status: p.entry.status, promptPreview: p.entry.promptPreview,
                startTime: new Date(p.entry.startTime), ...(p.entry.endTime ? { endTime: new Date(p.entry.endTime) } : {}),
                ...(p.entry.lastEventAt ? { lastEventAt: new Date(p.entry.lastEventAt) } : {}),
                ...(p.entry.title ? { title: p.entry.title } : {}), ...(p.entry.archived ? { archived: true } : {}),
                metadata: { type: 'chat', workspaceId: p.entry.workspaceId },
                conversationTurns: p.turns.map(toTurn),
            }));
        },
    };
}

// ---------------------------------------------------------------------------
// Idle readiness
// ---------------------------------------------------------------------------

const task = (id, overrides = {}) => ({ id, repoId: W, type: 'chat', priority: 'normal', status: 'queued', createdAt: 0, payload: {}, config: {}, ...overrides });
const idleCases = [
    { name: 'idle', nowMs: RealDate.parse('2026-06-10T01:00:00.000Z'), options: {}, tasks: [task('t-done', { status: 'completed' })], latest: entry('p-1', { activityAt: '2026-06-10T00:00:00.000Z' }), running: [] },
    {
        name: 'busy', nowMs: RealDate.parse('2026-06-10T00:10:00.000Z'), options: { minIdleMs: 60_000.7 },
        tasks: [task('t-1'), task('t-2', { status: 'running' }), task('t-3', { repoId: 'other', payload: { workspaceId: W } }), task('t-4', { repoId: 'other' }), task('t-5', { repoId: 'other', payload: { workspaceId: 5 }, status: 'running' })],
        latest: entry('p-1', { activityAt: '2026-06-10T00:09:59.500Z' }),
        running: [
            { id: 'chat-1', turns: [turn(0), turn(1, { role: 'assistant', streaming: true })] },
            { id: 'chat-2', turns: [turn(0, { streaming: true })] },
            { id: 'chat-3', turns: [turn(0, { role: 'assistant', streaming: true })] },
        ],
    },
    { name: 'no activity', nowMs: 0, options: { minIdleMs: -5 }, tasks: [], latest: null, running: [] },
    { name: 'future activity', nowMs: RealDate.parse('2026-06-10T00:00:00.000Z'), options: { minIdleMs: Number.NaN }, defaultMinIdleMs: 1000, tasks: [], latest: entry('p-1', { activityAt: '2026-06-10T00:30:00.000Z' }), running: [] },
    { name: 'fallback chain', nowMs: RealDate.parse('2026-06-10T00:20:00.000Z'), options: {}, tasks: [], latest: entry('p-1', { activityAt: undefined, lastEventAt: undefined, endTime: '2026-06-10T00:19:00.000Z' }), running: [] },
    { name: 'unparsable activity', nowMs: 5, options: {}, tasks: [], latest: entry('p-1', { activityAt: 'not a date' }), running: [] },
];

async function main() {
    golden.store = [];
    for (const [name, ops] of store0) golden.store.push(await runScenario(name, ops));

    for (const c of analyzeCases) {
        const requests = [];
        const started = [];
        const responses = [...c.responses];
        let result;
        let error;
        try {
            result = await analyzer.analyzeDreamConversations({
                ...c.options,
                resolveSystemPrompt: section => `system:${section}`,
                runInternalStep: async request => {
                    requests.push(json({ ...request, onProcessStarted: undefined, signal: undefined }));
                    request.onProcessStarted(`${request.purpose}-proc`);
                    return { processId: `${request.purpose}-proc`, response: responses.shift() };
                },
                onInternalProcessStarted: (purpose, processId) => started.push([purpose, processId]),
            });
        } catch (e) {
            error = e.message;
        }
        golden.analyze.push({ name: c.name, options: json(c.options), responses: c.responses, requests, started, ...(error ? { error } : { result: json(result) }) });
    }

    golden.selection = [];
    for (const c of selectionCases) {
        const calls = [];
        let result;
        let error;
        try {
            result = await selector.selectEligibleDreamConversations({ ...c.options, store: fakeSelectionStore(c.mode, c.processes, calls) });
        } catch (e) {
            error = e.message;
        }
        golden.selection.push({ name: c.name, mode: c.mode, options: json(c.options), processes: json(c.processes), calls, ...(error ? { error } : { result: json(result) }) });
    }

    golden.idle = [];
    for (const c of idleCases) {
        const processStore = {
            getProcessSummaries: async query => {
                if (query.status === 'running') {
                    return { entries: c.running.map(r => entry(r.id, { status: 'running' })), total: c.running.length };
                }
                return { entries: c.latest ? [json(c.latest)] : [], total: c.latest ? 1 : 0 };
            },
            getConversationTurns: async id => c.running.find(r => r.id === id).turns.map(toTurn),
        };
        const executor = new runner.DreamRunExecutor({
            store: {}, processStore, runInternalStep: async () => { throw new Error('unused'); },
            resolveSystemPrompt: () => '', getDreamsEnabled: () => true, getWorkspaceDreamsEnabled: () => true,
            listWorkspaceTasks: () => c.tasks,
            ...(c.defaultMinIdleMs !== undefined ? { minIdleMs: c.defaultMinIdleMs } : {}),
            now: () => new Date(c.nowMs),
        });
        let result;
        let error;
        try {
            result = await executor.checkIdleReadiness(` ${W} `, c.options);
        } catch (e) {
            error = e.message;
        }
        golden.idle.push({
            name: c.name, nowMs: c.nowMs, options: json(c.options), defaultMinIdleMs: c.defaultMinIdleMs ?? null,
            tasks: json(c.tasks), latest: json(c.latest), running: json(c.running), ...(error ? { error } : { result: json(result) }),
        });
    }

    fs.writeFileSync(out, `${JSON.stringify(golden, null, 2)}\n`);
}

main().catch(error => {
    console.error(error);
    process.exit(1);
});

// Generates the trigger fetch goldens from the TypeScript this module
// replaced (packages/coc/src/server/triggers/{ci-log-fetcher,pr-settled-wake,
// pr-status-fetcher}.ts before the Rust port, at commit 21142c72fb):
//   bundle them with esbuild (`--bundle --platform=node --format=cjs
//   --packages=external`, an entry re-exporting createCiLogFetcher,
//   createCiInfraRerunner, wakeOwnerOnPrSettled and pr-status-fetcher's
//   `toSnapshot`, exported for the run), then
//   NODE_PATH=<repo>/node_modules node generate-golden.cjs golden.json <bundle.cjs>
// golden.json is replayed by tests/trigger_fetch.rs (a mock transport) and
// coc-native's test/trigger-fetch-boundary.test.ts (a mock `fetch`).
'use strict';
const fs = require('fs');
const path = require('path');

const out = path.resolve(process.argv[2]);
const pre = require(path.resolve(process.argv[3]));
const { setLogger } = require('@plusplusoneplusplus/coc-core');
setLogger({ debug() {}, info() {}, warn() {}, error() {} });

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
const pick = list => list[Math.floor(random() * list.length)];
const chance = p => random() < p;
const int = (lo, hi) => lo + Math.floor(random() * (hi - lo + 1));

// ---------------------------------------------------------------------------
// Mock transport: `responses[url]` is `{ status, body }` or `{ error }`;
// anything else is a 404 "Not Found".
// ---------------------------------------------------------------------------

function mockFetch(responses, calls) {
    return async (url, init = {}) => {
        calls.push({ method: init.method ?? 'GET', url, headers: { ...(init.headers ?? {}) } });
        const entry = responses[url] ?? { status: 404, body: 'Not Found' };
        if (entry.error) throw new Error(entry.error);
        return {
            ok: entry.status >= 200 && entry.status < 300,
            status: entry.status,
            headers: { get: () => null },
            text: async () => entry.body,
            json: async () => JSON.parse(entry.body),
        };
    };
}

function tokenResolver(tokens) {
    return async (remoteUrl) => {
        const token = tokens[remoteUrl];
        if (token === 'THROW') throw new Error('token store unavailable');
        return token ?? undefined;
    };
}

// ---------------------------------------------------------------------------
// CI failure logs
// ---------------------------------------------------------------------------

const REPOS = [
    { host: 'github.com', owner: 'o', repo: 'r' },
    { host: 'github.com', owner: 'Acme', repo: 'my.repo' },
    { host: 'ghe.example.com', owner: 'team', repo: 'svc' },
    { host: 'github.com', owner: 'a+b', repo: 'r\u00fcn' },
    { host: 'github.com', owner: "o'k", repo: 'x(1)' },
];
const CONCLUSIONS = ['failure', 'timed_out', 'startup_failure', 'success', 'cancelled', 'skipped', null, undefined];
const STATUSES = ['completed', 'completed', 'in_progress', 'queued', undefined, null];
const LOG_LINES = [
    'Run npm test',
    'npm ERR! code ELIFECYCLE',
    '##[error]Process completed with exit code 1.',
    'Error: boom',
    'Post job cleanup.',
    'toomanyrequests: You have reached your pull rate limit.',
    'Error response from daemon: Get "https://ghcr.io/v2/": net/http: request canceled',
    'The runner has received a shutdown signal.',
    'ETIMEDOUT connecting to registry.npmjs.org',
    'test result: ok. 12 passed',
    '  \u00e9t\u00e9 \ud83d\ude00 unicode line',
    '',
];
const STEP_NAMES = ['Set up job', 'Initialize containers', 'Checkout', 'Run actions/checkout@v4', 'Build', 'Test'];

function randomLog() {
    const lines = [];
    const n = int(0, 40);
    for (let i = 0; i < n; i++) {
        const line = pick(LOG_LINES);
        lines.push(chance(0.6) ? `2026-01-0${int(1, 9)}T1${int(0, 9)}:0${int(0, 9)}:1${int(0, 9)}.${int(100, 999)}Z ${line}` : line);
    }
    const body = lines.join(chance(0.2) ? '\r\n' : '\n');
    return chance(0.2) ? `  \n${body}\n\n  ` : body;
}

function randomSteps() {
    if (chance(0.4)) return undefined;
    if (chance(0.05)) return null;
    return Array.from({ length: int(0, 4) }, (_, i) => {
        const step = { name: pick(STEP_NAMES), number: i + 1 };
        const conclusion = pick(['success', 'failure', 'skipped', null, undefined]);
        if (conclusion !== undefined) step.conclusion = conclusion;
        return step;
    });
}

function randomJob(id) {
    const job = { id };
    if (chance(0.9)) job.name = `${pick(['build', 'test', 'lint', 'e2e'])}-${id}`;
    else if (chance(0.5)) job.name = null;
    const status = pick(STATUSES);
    if (status !== undefined) job.status = status;
    const conclusion = pick(CONCLUSIONS);
    if (conclusion !== undefined) job.conclusion = conclusion;
    if (chance(0.7)) job.run_attempt = int(1, 3);
    const steps = randomSteps();
    if (steps !== undefined) job.steps = steps;
    return job;
}

const apiBase = host => (host === 'github.com' ? 'https://api.github.com' : `https://${host}/api/v3`);
const repoApi = r => `${apiBase(r.host)}/repos/${encodeURIComponent(r.owner)}/${encodeURIComponent(r.repo)}`;

function annotationsBody() {
    return pick([
        JSON.stringify([{ message: 'The runner has received a shutdown signal.' }]),
        JSON.stringify([{ message: 'The job was not acquired by Runner of type hosted even after multiple attempts' }, { message: '' }, {}]),
        JSON.stringify([{ message: 'Process completed with exit code 1.' }, 'text', 5]),
        JSON.stringify({ message: 'not a list' }),
        JSON.stringify([null]),
        'not json',
        '[]',
    ]);
}

function randomLogScenario(index) {
    const runs = [];
    const checks = [];
    const responses = {};
    const tokens = {};
    const runCount = int(1, 3);
    for (let i = 0; i < runCount; i++) {
        const repo = pick(REPOS);
        const runId = String(1000 + index * 10 + i);
        runs.push({ ...repo, runId });
        const hostText = chance(0.1) ? repo.host.toUpperCase() : repo.host;
        const remote = `https://${repo.host}/${repo.owner}/${repo.repo}`;
        tokens[remote] = chance(0.85) ? `tok-${i}` : pick([null, 'THROW', '']);
        const jobs = Array.from({ length: int(0, 4) }, (_, j) => randomJob(Number(runId) * 10 + j));
        for (const job of jobs) {
            checks.push({ id: `c${job.id}`, name: `check ${job.id}`, status: 'failure', detailsUrl: `https://${hostText}/${repo.owner}/${repo.repo}/actions/runs/${runId}/job/${job.id}` });
        }
        if (jobs.length === 0) checks.push({ id: `c${runId}`, name: 'workflow', status: 'failure', detailsUrl: `https://${hostText}/${repo.owner}/${repo.repo}/actions/runs/${runId}` });
        const api = repoApi(repo);
        const jobsUrl = `${api}/actions/runs/${runId}/jobs?filter=latest&per_page=100`;
        const shape = random();
        if (shape < 0.75) responses[jobsUrl] = { status: 200, body: JSON.stringify({ total_count: jobs.length, jobs }) };
        else if (shape < 0.8) responses[jobsUrl] = { status: 500, body: '{"message":"Server Error"}' };
        else if (shape < 0.85) responses[jobsUrl] = { error: 'fetch failed' };
        else responses[jobsUrl] = { status: 200, body: pick(['not json', 'null', '[]', '{"jobs":null}', '{"jobs":"x"}', '{"jobs":{}}', '"text"', '5', '{}', '{"jobs":[null]}', '{"jobs":["x"]}']) };
        for (const job of jobs) {
            const logUrl = `${api}/actions/jobs/${job.id}/logs`;
            const r = random();
            if (r < 0.65) responses[logUrl] = { status: 200, body: randomLog() };
            else if (r < 0.75) responses[logUrl] = { status: 410, body: 'Gone' };
            else if (r < 0.8) responses[logUrl] = { error: 'socket hang up' };
            else responses[logUrl] = { status: 200, body: '   \n  ' };
            const annUrl = `${api}/check-runs/${job.id}/annotations?per_page=50`;
            if (chance(0.7)) responses[annUrl] = chance(0.85) ? { status: 200, body: annotationsBody() } : { status: 403, body: 'nope' };
        }
    }
    // Checks without a resolvable run, and duplicates.
    if (chance(0.3)) checks.push({ id: 'x', name: 'legacy', status: 'failure', detailsUrl: 'https://github.com/o/r/runs/123' });
    if (chance(0.3)) checks.push({ id: 'y', name: 'no url', status: 'failure' });
    if (chance(0.3) && checks.length > 0) checks.push({ ...checks[0], id: 'dup' });
    const options = {};
    if (chance(0.3)) options.maxLines = pick([1, 3, 10, 40]);
    if (chance(0.3)) options.maxJobLines = pick([1, 2, 5, 20]);
    return { name: `random-${index}`, checks, tokens, responses, ...options };
}

function fixedLogScenarios() {
    const api = 'https://api.github.com/repos/o/r';
    const run = id => `https://github.com/o/r/actions/runs/${id}`;
    const jobsBody = jobs => ({ status: 200, body: JSON.stringify({ jobs }) });
    return [
        { name: 'no failing runs', checks: [{ id: 'a', name: 'a', status: 'failure' }], tokens: {}, responses: {} },
        { name: 'no token', checks: [{ id: 'a', name: 'a', status: 'failure', detailsUrl: run(1) }], tokens: {}, responses: {} },
        {
            name: 'one failed job with a log',
            checks: [{ id: 'a', name: 'a', status: 'failure', detailsUrl: `${run(1)}/job/11` }],
            tokens: { 'https://github.com/o/r': 'tok' },
            responses: {
                [`${api}/actions/runs/1/jobs?filter=latest&per_page=100`]: jobsBody([{ id: 11, name: 'build', status: 'completed', conclusion: 'failure', run_attempt: 2 }]),
                [`${api}/actions/jobs/11/logs`]: { status: 200, body: 'Run build\n##[error]boom\nPost job cleanup.\n' },
            },
        },
        {
            name: 'runner lost: no log, annotation reason',
            checks: [{ id: 'a', name: 'a', status: 'failure', detailsUrl: `${run(2)}/job/21` }],
            tokens: { 'https://github.com/o/r': 'tok' },
            responses: {
                [`${api}/actions/runs/2/jobs?filter=latest&per_page=100`]: jobsBody([{ id: 21, name: 'test', status: 'completed', conclusion: 'failure' }, { id: 22, name: 'lint', status: 'in_progress', conclusion: null }]),
                [`${api}/actions/jobs/21/logs`]: { status: 404, body: 'Not Found' },
                [`${api}/check-runs/21/annotations?per_page=50`]: { status: 200, body: JSON.stringify([{ message: 'The runner has received a shutdown signal. This can happen when the runner service is stopped.' }]) },
            },
        },
        {
            name: 'job name and steps edge values',
            checks: [{ id: 'a', name: 'a', status: 'failure', detailsUrl: run(3) }],
            tokens: { 'https://github.com/o/r': 'tok' },
            responses: {
                [`${api}/actions/runs/3/jobs?filter=latest&per_page=100`]: jobsBody([
                    { id: 31, conclusion: 'startup_failure', steps: [{ name: 'Set up job', conclusion: 'failure', number: 1 }] },
                    { id: 32, name: null, conclusion: 'timed_out', steps: ['x', { conclusion: null }] },
                    { id: 33.5, name: 'odd id', conclusion: 'failure' },
                ]),
                [`${api}/actions/jobs/31/logs`]: { status: 200, body: '' },
                [`${api}/actions/jobs/32/logs`]: { status: 200, body: 'Error: boom' },
                [`${api}/actions/jobs/33.5/logs`]: { status: 200, body: 'odd' },
            },
        },
        {
            name: 'job name of the wrong type drops the run',
            checks: [{ id: 'a', name: 'a', status: 'failure', detailsUrl: run(4) }, { id: 'b', name: 'b', status: 'failure', detailsUrl: run(5) }],
            tokens: { 'https://github.com/o/r': 'tok' },
            responses: {
                [`${api}/actions/runs/4/jobs?filter=latest&per_page=100`]: jobsBody([{ id: 41, name: 7, conclusion: 'failure' }]),
                [`${api}/actions/jobs/41/logs`]: { status: 200, body: 'x' },
                [`${api}/actions/runs/5/jobs?filter=latest&per_page=100`]: jobsBody([{ id: 51, name: 'ok', conclusion: 'failure', steps: [null] }, { id: 52, name: 'later', conclusion: 'failure' }]),
                [`${api}/actions/jobs/51/logs`]: { status: 200, body: 'y' },
                [`${api}/actions/jobs/52/logs`]: { status: 200, body: 'z' },
            },
        },
        {
            name: 'annotation message of the wrong type drops the run',
            checks: [{ id: 'a', name: 'a', status: 'failure', detailsUrl: run(6) }],
            tokens: { 'https://github.com/o/r': 'tok' },
            responses: {
                [`${api}/actions/runs/6/jobs?filter=latest&per_page=100`]: jobsBody([{ id: 61, name: 'a', conclusion: 'failure' }]),
                [`${api}/check-runs/61/annotations?per_page=50`]: { status: 200, body: JSON.stringify([{ message: 'fine' }, { message: 3 }]) },
            },
        },
        {
            name: 'tight shared budget',
            maxLines: 4,
            maxJobLines: 3,
            checks: [{ id: 'a', name: 'a', status: 'failure', detailsUrl: run(7) }],
            tokens: { 'https://github.com/o/r': 'tok' },
            responses: {
                [`${api}/actions/runs/7/jobs?filter=latest&per_page=100`]: jobsBody([1, 2, 3].map(n => ({ id: 70 + n, name: `j${n}`, conclusion: 'failure', status: 'completed' }))),
                [`${api}/actions/jobs/71/logs`]: { status: 200, body: 'a\nb\nc\nd\ne' },
                [`${api}/actions/jobs/72/logs`]: { status: 200, body: 'f\ng' },
                [`${api}/actions/jobs/73/logs`]: { status: 200, body: 'h' },
            },
        },
    ];
}

async function runLogScenario(scenario) {
    const calls = [];
    const fetcher = pre.createCiLogFetcher({
        dataDir: '/unused',
        fetch: mockFetch(scenario.responses, calls),
        getToken: tokenResolver(scenario.tokens),
        ...(scenario.maxLines !== undefined ? { maxLines: scenario.maxLines } : {}),
        ...(scenario.maxJobLines !== undefined ? { maxJobLines: scenario.maxJobLines } : {}),
    });
    const result = await fetcher({ workspaceId: 'ws1', originId: 'o1', prId: '7', failingChecks: scenario.checks });
    return { ...scenario, calls, result: result === undefined ? null : result };
}

// ---------------------------------------------------------------------------
// Infra reruns
// ---------------------------------------------------------------------------

function rerunScenarios() {
    const scenarios = [];
    const outcomes = [
        { status: 201, body: '{}' }, { status: 204, body: '' }, { status: 403, body: '{"message":"Must have admin rights"}' },
        { status: 409, body: 'conflict' }, { error: 'fetch failed' }, { status: 302, body: '' },
    ];
    for (const repo of REPOS) {
        for (const outcome of outcomes) {
            const run = { ...repo, runId: String(int(1, 99999)), ...(chance(0.5) ? { attempt: int(1, 3) } : {}), completed: true };
            const remote = `https://${repo.host}/${repo.owner}/${repo.repo}`;
            const url = `${repoApi(repo)}/actions/runs/${run.runId}/rerun-failed-jobs`;
            scenarios.push({ name: `rerun ${repo.owner}/${repo.repo} ${outcome.status ?? 'error'}`, run, tokens: { [remote]: 'tok' }, responses: { [url]: outcome } });
        }
    }
    scenarios.push({ name: 'rerun without a token', run: { host: 'github.com', owner: 'o', repo: 'r', runId: '1' }, tokens: {}, responses: {} });
    scenarios.push({ name: 'rerun token lookup fails', run: { host: 'github.com', owner: 'o', repo: 'r', runId: '1' }, tokens: { 'https://github.com/o/r': 'THROW' }, responses: {} });
    return scenarios;
}

async function runRerunScenario(scenario) {
    const calls = [];
    const rerun = pre.createCiInfraRerunner({ dataDir: '/unused', fetch: mockFetch(scenario.responses, calls), getToken: tokenResolver(scenario.tokens) });
    const result = await rerun({ workspaceId: 'ws1', originId: 'o1', prId: '7', run: scenario.run });
    return { ...scenario, calls, result };
}

// ---------------------------------------------------------------------------
// PR settled wake
// ---------------------------------------------------------------------------

const FIRES_AT = [
    '2026-01-01T04:10:00.000Z', '2026-01-01T03:39:00.000Z', '2026-01-01T03:39:00.000Z', '2026-01-02T00:05:59.999Z',
    '2026-01-01', '2026-01-01T10:00:00+02:00', 'not a date', '', '+010000-01-01T07:08:00.000Z', '1969-12-31T23:59:00.000Z',
];

function wakeScenarios() {
    const scenarios = [];
    for (let i = 0; i < 120; i++) {
        const wakeups = Array.from({ length: int(0, 6) }, (_, j) => ({
            id: `${pick(['wakeup_', 'wakeup_', 'wakeup_', 'usage-retry_', 'restart-resume_'])}${i}_${j}`,
            status: pick(['pending', 'pending', 'pending', 'fired', 'failed', 'cancelled']),
            firesAt: pick(FIRES_AT),
        }));
        scenarios.push({
            name: `wake-${i}`,
            wakeups,
            settled: { status: pick(['merged', 'closed']), prNumber: String(int(1, 9999)) },
            fireNow: chance(0.85),
        });
    }
    return scenarios;
}

function runWakeScenario(scenario) {
    const fired = [];
    const entries = scenario.wakeups.map(w => ({ ...w, processId: 'proc_1', prompt: 'p', model: null, createdAt: '2026-01-01T00:00:00.000Z', firedAt: null, failureReason: null }));
    const result = pre.wakeOwnerOnPrSettled({
        store: { getByProcess: () => entries },
        executor: { fireNow: (id, note) => { fired.push({ id, note }); return scenario.fireNow; } },
    }, 'proc_1', scenario.settled);
    // The agent filter stays in coc (`isAgentWakeup`); record it per wake-up.
    const agent = id => !['usage-retry_', 'restart-resume_'].some(prefix => id.startsWith(prefix));
    return {
        ...scenario,
        wakeups: scenario.wakeups.map(w => ({ ...w, agent: agent(w.id), firesAtMs: Number.isNaN(Date.parse(w.firesAt)) ? null : Date.parse(w.firesAt) })),
        fired,
        result: result ?? null,
    };
}

// ---------------------------------------------------------------------------
// PR status snapshots
// ---------------------------------------------------------------------------

function snapshotScenarios() {
    const scenarios = [];
    const titles = ['Add feature', '', 'x'.repeat(299) + '\ud83d\ude00', 'y'.repeat(301), 42, null, undefined, '  spaced  '];
    const raws = [
        undefined, null, 'raw text',
        { merge_commit_sha: 'abc123', additions: 40, deletions: 6, changed_files: 3 },
        { merge_commit_sha: '  def  ', additions: 1.7, deletions: 0, changed_files: -1 },
        { merge_commit_sha: '   ', additions: -1, deletions: 2 },
        { merge_commit_sha: 5, additions: 3 },
        { lastMergeCommit: { commitId: 'zzz' } },
        { lastMergeCommit: { commitId: ' yyy ' }, additions: 0, deletions: 0, changed_files: 0 },
        { lastMergeCommit: null, additions: '3', deletions: 4 },
        { lastMergeCommit: { commitId: 7 } },
    ];
    const mergedAts = [undefined, { date: Date.parse('2026-02-01T00:00:00Z') }, { date: null }, { other: '2026-02-01T00:00:00Z' }, { date: -1 }];
    for (const provider of ['github', 'ado']) {
        for (const status of ['open', 'merged', 'closed', 'draft']) {
            for (let i = 0; i < 10; i++) {
                scenarios.push({
                    pr: { provider, url: provider === 'github' ? 'https://github.com/o/r/pull/5' : 'https://dev.azure.com/org/proj/_git/repo/pullrequest/9' },
                    status,
                    title: pick(titles),
                    raw: pick(raws),
                    mergedAt: pick(mergedAts),
                });
            }
        }
    }
    return scenarios;
}

function runSnapshotScenario(scenario) {
    const mergedAt = scenario.mergedAt === undefined ? undefined
        : 'date' in scenario.mergedAt ? new Date(scenario.mergedAt.date === null ? NaN : scenario.mergedAt.date)
            : scenario.mergedAt.other;
    const result = {
        status: scenario.status,
        ...(scenario.title !== undefined ? { title: scenario.title } : {}),
        ...(scenario.raw !== undefined ? { raw: scenario.raw } : {}),
        ...(mergedAt !== undefined ? { mergedAt } : {}),
    };
    const snapshot = pre.toSnapshot(scenario.pr, result);
    // A title cut inside a surrogate pair ends in a lone surrogate, which
    // neither JSON parsers nor Rust strings carry: the native snapshot has
    // U+FFFD there (`toWellFormed`), the one intended difference.
    if (!snapshot.title.isWellFormed()) {
        return { ...scenario, title: scenario.title.toWellFormed(), snapshot: { ...snapshot, title: snapshot.title.toWellFormed() }, loneSurrogate: true };
    }
    return { ...scenario, snapshot };
}

// ---------------------------------------------------------------------------

(async () => {
    const logScenarios = [...fixedLogScenarios(), ...Array.from({ length: 80 }, (_, i) => randomLogScenario(i))];
    const golden = {
        logs: [],
        reruns: [],
        wakes: wakeScenarios().map(runWakeScenario),
        snapshots: snapshotScenarios().map(runSnapshotScenario),
    };
    for (const scenario of logScenarios) golden.logs.push(await runLogScenario(scenario));
    for (const scenario of rerunScenarios()) golden.reruns.push(await runRerunScenario(scenario));
    fs.writeFileSync(out, `${JSON.stringify(golden, null, 1)}\n`);
    console.log(`wrote ${out}: ${golden.logs.length} log, ${golden.reruns.length} rerun, ${golden.wakes.length} wake, ${golden.snapshots.length} snapshot cases`);
})().catch(err => { console.error(err); process.exit(1); });

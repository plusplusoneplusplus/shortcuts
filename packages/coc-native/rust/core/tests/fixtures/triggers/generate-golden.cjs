// Generates golden.json from the TypeScript trigger decisions this module
// replaced (packages/coc/src/server/triggers/{ci-failure-evaluator,
// ci-infra-classifier,ci-failure-prompt,ci-log-fetcher}.ts before the Rust
// port, at commit 19cbacf6d7):
//   git worktree add <tmp> 19cbacf6d7 && build packages/coc there (and its deps),
//   node generate-golden.cjs golden.json <tmp>/packages/coc/dist
// Rust's tests/triggers.rs and coc-native's test/triggers-boundary.test.ts
// replay every case. The evaluator cases record the requests the old class
// made (log fetch, reruns) with the answers it got, and the outcome.
const fs = require('fs');
const path = require('path');

const out = path.resolve(process.argv[2]);
const D = path.resolve(process.argv[3]);
const triggers = `${D}/server/triggers`;
const classifier = require(`${triggers}/ci-infra-classifier.js`);
const prompt = require(`${triggers}/ci-failure-prompt.js`);
const logFetcher = require(`${triggers}/ci-log-fetcher.js`);
const { CiFailureEvaluator } = require(`${triggers}/ci-failure-evaluator.js`);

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
const json = value => (value === undefined ? null : JSON.parse(JSON.stringify(value)));

// ---------------------------------------------------------------------------
// Classifier
// ---------------------------------------------------------------------------

const logTexts = [
    undefined, '', 'plain failure: expected 1 to be 2',
    'Error response from daemon: toomanyrequests: Data limit exceeded',
    'You have reached your PULL RATE LIMIT.',
    'Docker pull failed with exit code 1',
    'Error response from daemon: Get "https://ghcr.io/v2/": net/http: timeout',
    'Error response from daemon: Head https://registry.example/v2/x',
    'Error response from daemon: Get "https://ghcr.io /v2/"',
    'The runner has received a shutdown signal.',
    'Lost communication with the server.',
    'The hosted runner encountered an error while running your job.',
    'job was not acquired by Runner of type hosted',
    'npm ERR! code ECONNRESET', 'npm error network request failed', 'npm ERR! code E404',
    'warning: spurious network error (2 tries remaining)',
    'failed to download from `https://static.crates.io/x`',
    'curl: (28) Operation timed out', 'curl: (22) The requested URL returned error: 404',
    'Unable to resolve action `actions/checkout@v9`',
    'Failed to resolve action download info.',
    'ECONNRESET while fetching https://registry.npmjs.org/foo',
    'request to https://nodejs.org/dist/v24 failed, reason: ETIMEDOUT',
    'https://github.com/o/r/releases/download/x socket hang up',
    'ECONNRESET\nhttps://registry.npmjs.org/foo',
    'ETIMEDOUT https://example.com/file',
    'socket\u00a0hang up registry.npmjs.org',
    'ECONNREFUSED  github.com/\u00e9/releases',
    'ECONNREFUSED github.com/\u00a0/releases',
    'ſocket hang up registry.npmjs.org',
    'TOOMANYREQUESTS', 'toomanyrequeſts',
    'Docker pull failed with exit code 1\nThe runner has received a shutdown signal',
];
const stepLists = [
    undefined, [],
    [{ name: 'Set up job', conclusion: 'failure' }],
    [{ name: '  SET UP JOB \u00a0', conclusion: 'failure' }],
    [{ name: 'Initialize containers', conclusion: 'failure' }],
    [{ name: 'Set up runner', conclusion: 'failure', number: 1 }],
    [{ name: 'Set up job', conclusion: 'success' }, { name: 'Run actions/setup-node@v4', conclusion: 'failure' }, { name: 'Run actions/checkout@v4', conclusion: 'skipped' }],
    [{ name: 'Run actions/checkout@v4', conclusion: 'success' }, { name: 'Run actions/setup-node@v4', conclusion: 'failure' }],
    [{ name: 'Run actions/setup-node@v4', conclusion: 'failure' }],
    [{ name: 'Run npm test', conclusion: 'failure' }, { name: 'Checkout', conclusion: 'skipped' }],
    [{ name: 'Run org/repo/sub/path@main', conclusion: 'failure' }, { name: 'Checkout code', conclusion: null }],
    [{ name: 'Run org/repo@main extra', conclusion: 'failure' }, { name: 'checkout', conclusion: null }],
    [{ name: 'Run org/re\u00e9po@main', conclusion: 'failure' }, { name: 'checkout' }],
    [{ conclusion: 'failure' }, { name: 'checkout' }],
    [{ name: 'Build', conclusion: 'success' }],
    [{ name: 'Run a/b@c', conclusion: 'failure' }, { name: 'CHECKOUT' }],
];
const annotationLists = [undefined, [], ['The runner has received a shutdown signal'], ['nothing', 'still nothing'], ['', 'curl: (7) Failed to connect']];

const classify = [];
for (const log of logTexts) classify.push({ log });
for (const steps of stepLists) classify.push({ steps });
for (const annotations of annotationLists) classify.push({ annotations });
for (let i = 0; i < 60; i++) {
    classify.push({ steps: pick(stepLists), log: pick(logTexts), annotations: pick(annotationLists) });
}
const classifierCases = classify.map(evidence => ({
    evidence: json(evidence),
    classify: classifier.classifyCiInfraFailure(evidence) ?? null,
    match: classifier.matchInfraSignature(evidence.log) ?? null,
    beforeCheckout: classifier.failedBeforeCheckout(evidence.steps),
}));

// ---------------------------------------------------------------------------
// Logs
// ---------------------------------------------------------------------------

const urls = [
    undefined, '', 'https://github.com/o/r/actions/runs/123/job/456', 'http://GHE.Example.com/Org/Repo/actions/runs/9',
    'https://github.com/o/r/runs/987', 'https://github.com/o/r/actions/runs/abc', 'https://github.com/o r/x/actions/runs/1',
    'https://github.com/o/r/actions/runs/123/job/789', 'https://GITHUB.com/O/R/actions/runs/123/job/1',
    'ftp://github.com/o/r/actions/runs/1', 'https://h\u00e9st/o/r/actions/runs/77', 'https://github.com/o/r/actions/runs/\u0661\u0662',
    ' https://github.com/o/r/actions/runs/5',
];
const parseCases = urls.map(url => ({ url: url ?? null, run: json(logFetcher.parseGithubActionsRun(url)) }));
const collectCases = [];
for (let i = 0; i < 12; i++) {
    const list = Array.from({ length: Math.floor(random() * 6) }, () => pick(urls));
    collectCases.push({ urls: list.map(u => u ?? null), runs: json(logFetcher.collectFailingRuns(list.map((u, k) => ({ id: `c${k}`, name: 'n', status: 'failure', ...(u !== undefined ? { detailsUrl: u } : {}) })))) });
}
const lineSets = [
    '', '   \n  ', 'a\nb\nc', 'a\nb\n\n  ', 'x\u3000\n', 'a\r\nb\r\nc', 'one',
    Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n'),
    Array.from({ length: 12 }, (_, i) => `2026-12-20T06:54:${String(i).padStart(2, '0')}.1234567Z step ${i}${i === 7 ? ' ##[error]boom' : ''}`).join('\r\n'),
    '2026-12-20T06:54:01Z ok\n2026-12-20T06:54:02Z ##[error]x\n2026-12-20T06:54:03Z ##[error]y\ncleanup\n',
    '2026-12-20T06:54:01.Z bad stamp\n\u0662026-12-20T06:54:01Z odd',
    '\ufeffbom line\n##[error] first\nafter',
];
const limits = [10, 5, 2, 1, 0, -3, 2.7, NaN, Infinity, 300];
const truncateCases = [];
const excerptLineCases = [];
for (const text of lineSets) {
    for (const max of limits) {
        truncateCases.push({ text, max: String(max), result: logFetcher.truncateToLastLines(text, max) });
        excerptLineCases.push({ log: text, max: String(max), result: logFetcher.jobFailureExcerpt(text, max) });
    }
}
truncateCases.push({ text: Array.from({ length: 310 }, (_, i) => `l${i}`).join('\n'), max: null, result: logFetcher.truncateToLastLines(Array.from({ length: 310 }, (_, i) => `l${i}`).join('\n')) });
const budgetCases = [];
for (const jobs of [0, -1, 1, 2, 3, 5, 7, 20, 100, NaN]) {
    for (const [maxLines, maxJob] of [[300, 80], [10, 80], [300, 5], [NaN, 80], [300, NaN], [0, 0]]) {
        budgetCases.push({ jobs: String(jobs), maxLines: String(maxLines), maxJobLines: String(maxJob), result: String(logFetcher.perJobLineBudget(jobs, maxLines, maxJob)) });
    }
}

/** Fake GitHub REST API over a scenario's runs. */
function fakeFetch(runs) {
    const respond = (status, body) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => body, text: async () => String(body) });
    return async url => {
        const jobsMatch = url.match(/\/actions\/runs\/(\d+)\/jobs/);
        if (jobsMatch) {
            const run = runs.find(r => r.runId === jobsMatch[1]);
            return run ? respond(200, { jobs: run.jobs.map(j => j.api) }) : respond(404, 'missing');
        }
        const logMatch = url.match(/\/actions\/jobs\/(\d+)\/logs$/);
        if (logMatch) {
            for (const run of runs) {
                const job = run.jobs.find(j => String(j.api.id) === logMatch[1]);
                if (job) return job.log === null ? respond(404, 'gone') : respond(200, job.log);
            }
            return respond(404, 'missing');
        }
        const annMatch = url.match(/\/check-runs\/(\d+)\/annotations/);
        if (annMatch) {
            for (const run of runs) {
                const job = run.jobs.find(j => String(j.api.id) === annMatch[1]);
                if (job) return job.annotations === null ? respond(500, 'x') : respond(200, (job.annotations ?? []).map(message => ({ message })));
            }
        }
        return respond(404, 'missing');
    };
}

const logBodies = [
    null, '', 'all good\nnothing to see',
    Array.from({ length: 120 }, (_, i) => `2026-12-20T06:00:00.000Z line ${i}${i === 100 ? ' ##[error]Process completed with exit code 1.' : ''}`).join('\n'),
    'npm ERR! code ECONNRESET\n##[error]Process completed with exit code 1.\npost',
    Array.from({ length: 30 }, (_, i) => `l${i}`).join('\r\n') + '\r\n',
    'Error response from daemon: toomanyrequests: Data limit exceeded\n##[error]x',
    '   \n\t',
    'contains ``` fences\n##[error]bad',
];
const fetchCases = [];
for (let i = 0; i < 40; i++) {
    const runCount = 1 + Math.floor(random() * 3);
    const runs = [];
    let jobId = 1000 + i * 100;
    for (let r = 0; r < runCount; r++) {
        const runId = String(500 + i * 10 + r);
        const jobs = [];
        const count = Math.floor(random() * 5);
        for (let j = 0; j < count; j++) {
            const api = {
                id: jobId++,
                ...(chance(0.9) ? { name: pick(['test', 'build (ubuntu)', 'lint', 'e2e']) } : {}),
                status: pick(['completed', 'completed', 'in_progress', undefined]),
                conclusion: pick(['failure', 'failure', 'timed_out', 'startup_failure', 'success', 'cancelled', null]),
                ...(chance(0.7) ? { run_attempt: 1 + Math.floor(random() * 3) } : {}),
                ...(chance(0.5) ? { steps: pick(stepLists.filter(Boolean)) } : {}),
            };
            jobs.push({ api, log: pick(logBodies), annotations: pick([undefined, null, ['The runner has received a shutdown signal'], ['x']]) });
        }
        runs.push({ runId, jobs });
    }
    const maxLines = pick([300, 40, 10, 1]);
    const maxJobLines = pick([80, 20, 3]);
    fetchCases.push({ runs, maxLines, maxJobLines });
}
async function runFetchCases() {
    const results = [];
    for (const scenario of fetchCases) {
        const fetcher = logFetcher.createCiLogFetcher({
            dataDir: '/unused', maxLines: scenario.maxLines, maxJobLines: scenario.maxJobLines,
            fetch: fakeFetch(scenario.runs), getToken: async () => 'token',
        });
        const failingChecks = scenario.runs.map((run, k) => ({ id: `c${k}`, name: 'n', status: 'failure', detailsUrl: `https://github.com/o/r/actions/runs/${run.runId}/job/1` }));
        const result = await fetcher({ workspaceId: 'w', originId: 'o', prId: '1', failingChecks });
        results.push({ ...json(scenario), result: json(result) });
    }
    return results;
}

// ---------------------------------------------------------------------------
// Prompt texts
// ---------------------------------------------------------------------------

const promptCases = [];
const refs = [undefined, '', 'feature/x', 'main'];
const shas = [undefined, '', 'abcdef1234567890', 'short', '\u{1F600}abcdefgh'];
const reasons = ['Conflict repair retry budget exhausted; human action required', 'x;   HUMAN ACTION REQUIRED  ', 'human action required', '  plain  ', '; human action required; human action required', ''];
for (let i = 0; i < 30; i++) {
    const args = { prNumber: pick([7, '12', 'abc']), reason: pick(reasons), headRef: pick(refs), baseRef: pick(refs) };
    promptCases.push({ kind: 'gaveUp', args: json(args), text: prompt.buildConflictGaveUpNotice(args) });
    const heads = { prNumber: pick([7, '12']), headRef: pick(refs), baseRef: pick(refs), headSha: pick(shas), baseSha: pick(shas) };
    promptCases.push({ kind: 'headsUp', args: json(heads), text: prompt.buildConflictHeadsUp(heads) });
}
const jobSets = [[], [{ name: 'test', reason: 'runner lost' }], [{ name: 'a', reason: 'registry limit' }, { name: 'b', reason: 'registry limit' }, { name: 'c', reason: 'network timeout' }]];
for (const mode of ['mixed', 'rerun-unavailable', 'already-rerun']) {
    for (const jobs of jobSets) {
        promptCases.push({ kind: 'infraSection', args: { prNumber: '9', mode, jobs }, text: prompt.buildCiInfraSection({ prNumber: 9, mode, jobs }) });
    }
}
for (const jobs of jobSets) promptCases.push({ kind: 'rerunNote', args: { jobs }, text: prompt.buildInfraRerunNote(jobs) });
for (const [p, s] of [['summary\n\nbody', 'SECTION'], ['no paragraphs', 'S'], ['', 'S'], ['a\n\n\nb\n\nc', 'S\n\nT']]) {
    promptCases.push({ kind: 'withSection', args: { prompt: p, section: s }, text: prompt.withCiInfraSection(p, s) });
}

// ---------------------------------------------------------------------------
// Evaluator
// ---------------------------------------------------------------------------

const NOW = 50_000_000;
const statuses = ['failure', 'failure', 'success', 'pending', 'running', 'cancelled', 'unknown', 'skipped'];
function makeCheck(k) {
    const jobId = 7000 + k;
    const url = pick([
        `https://github.com/o/r/actions/runs/${pick(['100', '200'])}/job/${jobId}`,
        `https://github.com/o/r/actions/runs/${pick(['100', '200'])}`,
        undefined, '',
    ]);
    return {
        id: pick([`check-${jobId}`, `check-${jobId}`, `ado-${k}`, `${k}`]),
        name: pick([`job ${k}`, `test ${k % 2}`, '']),
        status: pick(statuses),
        ...(url !== undefined ? { detailsUrl: url } : {}),
    };
}
function makeSnapshot() {
    const headSha = pick(['sha1', 'sha1', 'sha2', undefined, '']);
    const checks = Array.from({ length: Math.floor(random() * 5) }, (_, k) => makeCheck(k));
    const mergeability = pick([
        undefined, { state: 'mergeable' }, { state: 'mergeable' }, { state: 'conflicting' }, { state: 'conflicting' },
        { state: 'unknown' }, { state: 'blocked', blockedReason: 'Needs 2 approvals' }, { state: 'blocked' }, { state: 'blocked', blockedReason: '' },
    ]);
    const snapshot = {
        prStatus: pick(['open', 'open', 'open', 'draft', 'merged', 'closed']),
        prNumber: pick([42, '42', 'PR-7']),
        ...(chance(0.7) ? { prUrl: pick(['https://github.com/o/r/pull/42', 'HTTP://x/pull/1', 'javascript:alert(1)', '']) } : {}),
        ...(chance(0.8) ? { headRef: pick(['feature/a', '']) } : {}),
        ...(headSha !== undefined ? { headSha } : {}),
        ...(chance(0.8) ? { baseSha: pick(['base1', 'base2', '']) } : {}),
        ...(chance(0.7) ? { baseRef: pick(['main', '']) } : {}),
        ...(chance(0.8) ? { prKey: pick(['github:github.com/o/r#42', 'github:github.com/o/r#43', '']) } : {}),
        ...(chance(0.6) ? { checksHeadSha: pick([headSha ?? 'sha1', headSha ?? 'sha1', 'stale']) } : {}),
        ...(mergeability ? { mergeability } : {}),
        checks,
    };
    return snapshot;
}
function conflictKey(s) {
    return JSON.stringify([s.prKey, s.headSha, s.baseSha]);
}
function makeEvent(snapshot) {
    const key = conflictKey(snapshot);
    const lastSeenChecks = {};
    for (const check of snapshot.checks) if (chance(0.6)) lastSeenChecks[check.id] = pick(statuses);
    if (chance(0.2)) lastSeenChecks.gone = 'failure';
    const event = {
        type: 'condition-monitor', monitor: 'ci-failure', originId: 'origin-1', prId: '42', pollIntervalMs: 60000,
        lastSeenChecks,
    };
    const optional = {
        repairScope: () => pick(['ci', 'ci-and-conflicts', 'ci-and-conflicts']),
        prKey: () => pick([snapshot.prKey ?? 'github:github.com/o/r#42', 'github:github.com/o/r#99']),
        repairStatus: () => pick(['Waiting for current-head CI', 'Repairing confirmed merge conflict', 'Monitoring; provider merge policies still apply']),
        conflictAttempts: () => pick([{ [key]: 1 }, { [key]: 10 }, { other: 9, [key]: 0 }, { other: 10 }, {}]),
        conflictAttemptKey: () => pick([key, 'other']),
        conflictAwaitingHead: () => pick([snapshot.headSha ?? 'sha1', 'older']),
        conflictBlocked: () => pick(['Conflict blocked earlier; human action required', '']),
        conflictNoticeKey: () => pick([key, 'other']),
        conflictSteerKey: () => pick([key, 'other']),
        repairDelivery: () => ({ id: 'd1', prompt: 'p', state: 'pending', attempts: 1 }),
        attemptSha: () => pick([snapshot.headSha ?? '', 'sha1', 'sha2', '']),
        attemptCount: () => pick([0, 1, 9, 10, 12]),
        attemptNotified: () => pick([true, false]),
        ciFailureWaitSince: () => pick([NOW - 1000, NOW - 20 * 60_000, NOW - 20 * 60_000 + 1, 0]),
        infraReruns: () => ({ sha: pick([snapshot.headSha ?? '', 'sha1', 'other']), runs: pick([{}, { 'github.com/o/r/100': 1 }, { 'github.com/o/r/100': 2, 'github.com/o/r/200': 1 }, { 'github.com/o/r/300': 1 }]), ...(chance(0.7) ? { note: 'Re-ran 1 job that failed on CI infrastructure (runner lost)' } : {}) }),
    };
    for (const [name, make] of Object.entries(optional)) if (chance(0.45)) event[name] = make();
    return event;
}
function makeLogs(snapshot) {
    const kind = pick(['none', 'undefined', 'throws', 'string', 'object', 'object', 'object']);
    if (kind === 'none') return { kind };
    if (kind !== 'object' && kind !== 'string') return { kind };
    if (kind === 'string') return { kind, value: pick(['', 'excerpt text', 'with ``` fence']) };
    const jobs = [];
    for (const check of snapshot.checks) {
        if (!chance(0.8)) continue;
        const jobId = check.detailsUrl?.match(/\/job\/(\d+)/)?.[1] ?? check.id.match(/^check-(\d+)$/)?.[1];
        jobs.push({
            name: chance(0.7) ? check.name : 'other job',
            ...(jobId && chance(0.8) ? { jobId } : {}),
            run: {
                host: 'github.com', owner: pick(['o', 'O']), repo: 'r', runId: pick(['100', '200']),
                ...(chance(0.7) ? { attempt: pick([1, 2, 3]) } : {}),
                ...(chance(0.7) ? { completed: pick([true, true, false]) } : {}),
            },
            ...(chance(0.6) ? { infraReason: pick(['runner lost', 'registry limit', 'job setup', '']) } : {}),
        });
    }
    return { kind, value: { ...(chance(0.7) ? { excerpt: pick(['', 'E1', 'line\nline2']) } : {}), jobs } };
}

async function evaluatorCase(seedCase) {
    const { event, snapshot, inFlight, manualCi, logs, rerun } = seedCase;
    const calls = { logs: [], reruns: [] };
    let rerunIndex = 0;
    const logFetcherFn = logs.kind === 'none' ? undefined : async ({ failingChecks }) => {
        calls.logs.push(failingChecks.map(c => c.id));
        if (logs.kind === 'throws') throw new Error('boom');
        if (logs.kind === 'undefined') return undefined;
        return JSON.parse(JSON.stringify(logs.value));
    };
    const rerunner = rerun.kind === 'none' ? undefined : async ({ run }) => {
        const answer = rerun.answers[rerunIndex++ % rerun.answers.length];
        calls.reruns.push({ run: json(run), answer });
        if (answer === 'throws') throw new Error('nope');
        return answer;
    };
    const evaluator = new CiFailureEvaluator(async () => JSON.parse(JSON.stringify(snapshot)), logFetcherFn, { now: () => NOW, rerunner });
    const trigger = { id: 't', workspaceId: 'ws', processId: 'p', status: 'active', event: JSON.parse(JSON.stringify(event)), action: { type: 'send-message', processId: 'p', prompt: 'x', mode: 'autopilot' }, inFlight, createdAt: '', expiresAt: null, lastTickAt: null, nextTickAt: null, revision: 1 };
    const outcome = await evaluator.evaluate(trigger, manualCi ? { manualCi: true } : undefined);
    return { ...seedCase, now: NOW, calls, outcome: json(outcome) };
}

/** Every failing check gets a GitHub Actions job; most are infra failures. */
function infraLogs(snapshot) {
    const jobs = snapshot.checks.filter(c => c.status === 'failure').map((check, k) => ({
        name: check.name || `job ${k}`,
        jobId: check.id.match(/^check-(\d+)$/)?.[1] ?? String(9000 + k),
        run: {
            host: 'github.com', owner: 'o', repo: 'r', runId: pick(['100', '100', '200', '300']),
            ...(chance(0.8) ? { attempt: pick([1, 2]) } : {}),
            ...(chance(0.8) ? { completed: pick([true, true, true, false]) } : {}),
        },
        ...(chance(0.85) ? { infraReason: pick(['runner lost', 'registry limit', 'network timeout']) } : {}),
    }));
    for (const check of snapshot.checks) {
        const id = check.id.match(/^check-(\d+)$/)?.[1];
        if (!id) check.id = `check-${7000 + Math.floor(random() * 1000)}`;
    }
    return { kind: 'object', value: { excerpt: 'E', jobs: jobs.map((job, k) => ({ ...job, jobId: snapshot.checks.filter(c => c.status === 'failure')[k].id.slice(6) })) } };
}

async function evaluatorCases() {
    const cases = [];
    for (let i = 0; i < 300; i++) {
        const family = i < 100 ? 'random' : i < 200 ? 'infra' : 'conflict';
        const snapshot = makeSnapshot();
        if (family !== 'random') {
            snapshot.prStatus = 'open';
            if (!snapshot.headSha) snapshot.headSha = 'sha1';
        }
        if (family === 'infra') {
            snapshot.checksHeadSha = snapshot.headSha;
            snapshot.mergeability = pick([undefined, { state: 'mergeable' }]);
            if (!snapshot.checks.length) snapshot.checks.push(makeCheck(0));
            snapshot.checks[0].status = 'failure';
        }
        if (family === 'conflict') {
            snapshot.mergeability = pick([{ state: 'conflicting' }, { state: 'conflicting' }, { state: 'conflicting' }, { state: 'blocked' }, { state: 'unknown' }]);
            if (chance(0.85)) Object.assign(snapshot, { prKey: 'github:github.com/o/r#42', baseSha: pick(['base1', 'base2']), headRef: 'feature/a' });
        }
        const event = makeEvent(snapshot);
        if (family === 'conflict' && chance(0.85)) event.repairScope = 'ci-and-conflicts';
        if (family === 'infra') {
            delete event.lastSeenChecks[snapshot.checks[0].id];
            if (chance(0.6)) { event.attemptSha = snapshot.headSha; event.attemptCount = pick([0, 1, 2]); }
        }
        // Bias toward the interesting paths: a fresh failure on the current head.
        if (family === 'random' && chance(0.4) && snapshot.checks.length) {
            snapshot.checks[0].status = 'failure';
            delete event.lastSeenChecks[snapshot.checks[0].id];
            if (snapshot.headSha) snapshot.checksHeadSha = snapshot.headSha;
            if (snapshot.prStatus === 'merged' || snapshot.prStatus === 'closed') snapshot.prStatus = 'open';
        }
        if (chance(family === 'infra' ? 0.7 : 0.3)) snapshot.checks.forEach(c => { if (c.status === 'pending' || c.status === 'running') c.status = 'success'; });
        const logs = family === 'infra' ? infraLogs(snapshot) : makeLogs(snapshot);
        if (family === 'infra') {
            const key = 'github.com/o/r/100';
            if (chance(0.5)) event.infraReruns = { sha: pick([snapshot.headSha, 'old']), runs: pick([{}, { [key]: 1 }, { [key]: 2 }, { 'github.com/o/r/900': 1 }, { 'github.com/o/r/900': 1, 'github.com/o/r/901': 1 }]), note: 'Re-ran 1 job that failed on CI infrastructure (runner lost)' };
        }
        const rerunKind = family === 'infra' ? pick(['none', 'answers', 'answers', 'answers']) : pick(['none', 'answers']);
        const rerun = rerunKind === 'none' ? { kind: 'none' } : { kind: 'answers', answers: Array.from({ length: 1 + Math.floor(random() * 3) }, () => pick([true, true, false, 'throws'])) };
        cases.push(await evaluatorCase({
            name: `${family} ${i}`, event, snapshot, inFlight: chance(0.12), manualCi: chance(0.12), logs, rerun,
        }));
    }
    return cases;
}

/** One case per line keeps the file diffable without indenting every field. */
function write(golden) {
    const sections = Object.entries(golden).map(([name, cases]) => `"${name}":[\n${cases.map(c => JSON.stringify(c)).join(',\n')}\n]`);
    fs.writeFileSync(out, `{${sections.join(',\n')}}\n`);
}

(async () => {
    const golden = {
        classifier: classifierCases,
        parse: parseCases,
        collect: collectCases,
        truncate: truncateCases,
        excerpt: excerptLineCases,
        budget: budgetCases,
        fetch: await runFetchCases(),
        prompts: promptCases,
        evaluator: await evaluatorCases(),
    };
    write(golden);
    const fired = golden.evaluator.filter(c => c.outcome.fire).length;
    const count = predicate => golden.evaluator.filter(predicate).length;
    console.log(`wrote ${out}: ${golden.evaluator.length} evaluator cases (${fired} fire, ${count(c => c.calls.reruns.length)} rerun, ${count(c => c.outcome.notice)} notice, ${count(c => c.outcome.headsUp)} heads-up, ${count(c => c.outcome.repairKind === 'conflict')} conflict fire, ${count(c => /CI infrastructure/.test(c.outcome.actionPrompt ?? '') || /Re-ran/.test(c.outcome.event.repairStatus ?? ''))} infra)`);
})();

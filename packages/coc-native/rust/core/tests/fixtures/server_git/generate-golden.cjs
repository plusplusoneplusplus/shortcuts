#!/usr/bin/env node
// Records what coc's pre-port server/git helpers answered, as golden.json:
//   packages/coc/src/server/git/query-pull-requests-service.ts (request
//     parsing, cursors, error mapping, CI summaries, provider mapping),
//   packages/coc/src/server/git/create-pull-request-service.ts (provider
//     detection, credential-refusal and auto-merge failure classification,
//     branch names),
//   packages/coc/src/server/git/git-patch-transfer-metadata.ts,
//   packages/coc/src/server/git/git-rebase-reorder-service.ts (the prompt),
//   packages/coc/src/server/git/auto-pull-state.ts,
// at commit 5bb7422eb4, before the Rust port. Run from anywhere inside the
// repository (the coc-native addon must be built, for normalizeRemoteUrl):
//   node generate-golden.cjs golden.json [commit]
// It reads the files with `git show <commit>:…`, transpiles them with the
// repo's esbuild and runs the original code unmodified; module-private
// helpers are reached by appending an export line.
//
// Expected values are stored as `JSON.stringify` text so key order is
// compared exactly. Errors thrown by the old code become
// `{"error":{"code","message"}}`. Error objects handed to the classifiers are
// stored both as the recipe that builds them (for the TypeScript boundary
// test) and as the probe the wrapper sends to Rust (for the Rust replay).
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const out = path.resolve(process.argv[2] || 'golden.json');
const COMMIT = process.argv[3] || '5bb7422eb4';
const repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: __dirname, encoding: 'utf8' }).trim();
const esbuild = require(require.resolve('esbuild', { paths: [repoRoot] }));
const native = require(path.join(repoRoot, 'packages/coc-native/coc-native.linux-x64-gnu.node'));

function load(file, requires, internals = [], processStub = process) {
    const source = execFileSync('git', ['show', `${COMMIT}:packages/coc/src/server/git/${file}.ts`], { cwd: repoRoot, encoding: 'utf8' });
    let code = esbuild.transformSync(source, { loader: 'ts', format: 'cjs', target: 'node20' }).code;
    if (internals.length) code += `\nmodule.exports.__internals = { ${internals.join(', ')} };\n`;
    const module = { exports: {} };
    new Function('require', 'module', 'exports', 'process', code)(
        name => {
            if (name in requires) return requires[name];
            return require(name);
        },
        module, module.exports, processStub,
    );
    return module.exports;
}

const accountsStub = { AccountNotSignedInError: class extends Error {}, getAccountsService() { throw new Error('unused'); }, pullRequestsServiceOptions() { throw new Error('unused'); } };
const query = load('query-pull-requests-service', {
    '@plusplusoneplusplus/coc-native': {},
    '../providers/providers-config': { readProvidersConfig() { throw new Error('unused'); } },
    '../accounts/accounts-service': accountsStub,
}, ['mapGitHubSearchNode', 'toGitHubSearchError', 'latestGitHubVotes', 'adoCandidate', 'adoMergeability', 'adoVote', 'statusOf', 'isRateLimited']);
const create = load('create-pull-request-service', {
    '@plusplusoneplusplus/coc-native': { pullRequestGit: {}, ProviderFactory: {} },
    '../providers/providers-config': { readProvidersConfig() { throw new Error('unused'); } },
    '../accounts/accounts-service': accountsStub,
}, ['errorText', 'isTransientAutoMergeFailure', 'autoMergeFailure']);
const metadata = load('git-patch-transfer-metadata', {
    '@plusplusoneplusplus/coc-native': { normalizeRemoteUrl: native.normalizeRemoteUrl },
});
const errorsStub = {
    conflict: m => Object.assign(new Error(m), { statusCode: 409 }),
    missingFields: f => Object.assign(new Error(`Missing required fields: ${f.join(', ')}`), { statusCode: 400 }),
};
const rebaseUnix = load('git-rebase-reorder-service', { '../errors': errorsStub }, [], { platform: 'linux' });
const rebaseWin = load('git-rebase-reorder-service', { '../errors': errorsStub }, [], { platform: 'win32' });
const autoPull = load('auto-pull-state', { '../paths': { getRepoDataPath: (d, w, f) => path.join(d, 'repos', w, f) } });

const errText = e => JSON.stringify({ code: e.code, message: e.message });
const text = value => value === undefined ? 'undefined' : JSON.stringify(value);
function run(fn) {
    try {
        return text(fn());
    } catch (err) {
        return JSON.stringify({ error: { code: err.code ?? err.name, message: err.message } });
    }
}

// ── error probes (the same projections the coc-native wrapper makes) ─────────

function leaf(v) {
    if (v === undefined || v === null) return null;
    if (typeof v === 'number') return Number.isFinite(v) ? v : { nonFinite: String(v) };
    if (typeof v === 'string' || typeof v === 'boolean') return v;
    return { type: typeof v };
}

function queryProbe(err) {
    if (!err || typeof err !== 'object') return {};
    const e = err;
    const headers = e.response?.headers;
    const errors = e.errors;
    return {
        status: leaf(e.status),
        statusCode: leaf(e.statusCode),
        responseStatus: leaf(e.response?.status),
        errorKind: leaf(e.errorKind),
        kind: leaf(e.kind),
        rateLimitRemaining: headers ? String(headers['x-ratelimit-remaining']) : null,
        message: leaf(e.message),
        errorTypes: Array.isArray(errors) && errors.length > 0 ? errors.map(x => String(x?.type ?? '')) : null,
    };
}

function createProbe(err) {
    const e = err;
    const headers = e?.response?.headers ?? e?.headers;
    const read = k => {
        if (!headers) return null;
        if (typeof headers.get === 'function') return leaf(headers.get(k));
        const v = headers[k];
        return v == null ? null : String(v);
    };
    return {
        status: leaf(e?.status),
        errorKind: leaf(e?.errorKind),
        kind: leaf(e?.kind),
        name: leaf(e?.name),
        reason: leaf(e?.reason),
        transient: leaf(e?.transient),
        rateLimitRemaining: read('x-ratelimit-remaining'),
        retryAfter: read('retry-after'),
        stderr: typeof e?.stderr === 'string' ? e.stderr : null,
        message: typeof e?.message === 'string' ? e.message : null,
        string: String(err),
    };
}

/** Builds an error from a JSON recipe: `{ error?: message, name?, props?: {...} }`, `{ value }` or `{ undefinedValue: true }`. */
function buildError(recipe) {
    if (recipe.undefinedValue) return undefined;
    if ('value' in recipe) return recipe.value;
    const base = recipe.error !== undefined ? new Error(recipe.error) : {};
    if (recipe.name) base.name = recipe.name;
    return Object.assign(base, recipe.props ?? {});
}

// ── query-pull-requests-service ───────────────────────────────────────────

const GUID = '0f0e0d0c-0b0a-0908-0706-050403020100';
const parseArgs = [
    null, [], 'x', 5, {},
    { provider: 'gitlab', repository: 'o/r' },
    { provider: 'github' },
    { provider: 'github', repository: 5 },
    { provider: 'github', repository: 'o' },
    { provider: 'github', repository: 'o/r/x' },
    { provider: 'github', repository: 'o//r' },
    { provider: 'github', repository: ' o / r ' },
    { provider: 'github', repository: 'o/r!' },
    { provider: 'github', repository: 'my.org/my_repo-1' },
    { provider: 'ado', repository: 'org/proj' },
    { provider: 'ado', repository: ' org / my proj / repo ' },
    { provider: 'ado', repository: 'org/proj/repo/x' },
    { provider: 'github', repository: 'o/r', bogus: 1, other: 2 },
    { provider: 'github', repository: 'o/r', 2: 'x', b: 1, 1: 'y' },
    { provider: 'github', repository: 'o/r', ids: [1, 2, 3] },
    { provider: 'github', repository: 'o/r', ids: 7 },
    { provider: 'github', repository: 'o/r', ids: [] },
    { provider: 'github', repository: 'o/r', ids: Array.from({ length: 21 }, (_, i) => i + 1) },
    { provider: 'github', repository: 'o/r', ids: Array.from({ length: 20 }, (_, i) => i + 1) },
    { provider: 'github', repository: 'o/r', ids: [1, 0] },
    { provider: 'github', repository: 'o/r', ids: [1.5] },
    { provider: 'github', repository: 'o/r', ids: ['1'] },
    { provider: 'github', repository: 'o/r', ids: [9007199254740992] },
    { provider: 'github', repository: 'o/r', ids: [9007199254740991, 2, 2] },
    { provider: 'github', repository: 'o/r', ids: [1], status: 'open', limit: 5 },
    { provider: 'github', repository: 'o/r', ids: [1], cursor: 'x' },
    { provider: 'github', repository: 'o/r' },
    { provider: 'github', repository: 'o/r', status: 'merged' },
    { provider: 'github', repository: 'o/r', status: 'closed', ci: 'failing' },
    { provider: 'github', repository: 'o/r', status: 'all', ci: 'none', author: 'octocat' },
    { provider: 'github', repository: 'o/r', status: 'OPEN' },
    { provider: 'github', repository: 'o/r', status: 5 },
    { provider: 'github', repository: 'o/r', ci: 'green' },
    { provider: 'github', repository: 'o/r', author: '' },
    { provider: 'github', repository: 'o/r', author: '   ' },
    { provider: 'github', repository: 'o/r', author: 7 },
    { provider: 'github', repository: 'o/r', author: ' Me ' },
    { provider: 'github', repository: 'o/r', author: 'ME', ci: 'passing' },
    { provider: 'github', repository: 'o/r', author: 'dependabot[bot]' },
    { provider: 'github', repository: 'o/r', author: '-octo' },
    { provider: 'github', repository: 'o/r', author: 'a'.repeat(39) },
    { provider: 'github', repository: 'o/r', author: 'a'.repeat(40) },
    { provider: 'github', repository: 'o/r', author: 'octo cat' },
    { provider: 'github', repository: 'o/r', author: 'octocat\n' },
    { provider: 'ado', repository: 'org/proj/repo', author: GUID.toUpperCase() },
    { provider: 'ado', repository: 'org/proj/repo', author: 'someone@example.com' },
    { provider: 'ado', repository: 'org/proj/repo', author: '\u00a0me\u00a0' },
    { provider: 'github', repository: 'o/r', limit: 0 },
    { provider: 'github', repository: 'o/r', limit: 1 },
    { provider: 'github', repository: 'o/r', limit: 100 },
    { provider: 'github', repository: 'o/r', limit: 101 },
    { provider: 'github', repository: 'o/r', limit: 2.5 },
    { provider: 'github', repository: 'o/r', limit: '5' },
    { provider: 'github', repository: 'o/r', cursor: '' },
    { provider: 'github', repository: 'o/r', cursor: 5 },
    { provider: 'github', repository: 'o/r', cursor: 'abc=' },
    { provider: 'github', repository: 'o/r', cursor: 'a'.repeat(2049) },
    { provider: 'github', repository: 'o/r', cursor: 'not!base64' },
    { provider: 'github', repository: 'o/r', cursor: 'e30' },
    { provider: 'github', repository: 'o/r', cursor: 'bnVsbA' },
    { provider: 'github', repository: 'o/r', cursor: 'A' },
    { provider: 'github', repository: 'o/r', cursor: '__--' },
];

// Cursors built from raw payloads, to reach every decode branch.
const b64 = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value), 'utf8').toString('base64url');
const ghId = { provider: 'github', repository: 'o/r', owner: 'o', repo: 'r' };
const adoId = { provider: 'ado', repository: 'org/proj/repo', organization: 'org', project: 'proj', repo: 'repo' };
const open = { status: 'open' };
const good = (id, filters, position) => query.encodePrQueryCursor(id, filters, position);
const rawCursors = [
    b64({ v: 2, provider: 'github', repository: 'o/r', filtersHash: 'x', position: { offset: 0 } }),
    b64({ v: 1, provider: 'github', repository: 'o/r', position: { offset: 0 } }),
    b64({ v: 1, provider: 'github', repository: 'o/r', position: [] }),
    b64({ v: 1, provider: 'github', repository: 'o/r', position: { offset: '0' } }),
    b64({ v: 1, provider: 'github', repository: 'o/r', position: { offset: 0, after: null } }),
    b64({ v: '1', position: { offset: 0 } }),
    b64('[1,2]'),
    b64('"str"'),
    b64('{"v":1,"position":{"offset":0},"position":{"offset":-1}}'),
    b64('\u00ff\u00fe garbage'),
    Buffer.from([0xff, 0xfe, 0x7b, 0x7d]).toString('base64url'),
    good(ghId, open, { offset: 0 }).slice(0, -1),
    good(ghId, open, { offset: 0 }) + 'A',
    good(ghId, open, { offset: 0 }) + 'AA',
    good(ghId, { status: 'merged' }, { offset: 3 }),
    good({ ...ghId, repository: 'o/other' }, open, { offset: 3 }),
    good(adoId, open, { offset: 3 }),
    good(ghId, open, { after: 'Y3Vyc29yOjE=', offset: 99 }),
    good(ghId, open, { after: 'opaque+/=', offset: 0 }),
    good(ghId, open, { offset: 100 }),
    good(ghId, open, { offset: -0 }),
    good(ghId, open, { offset: 1e-7 }),
    good(ghId, open, { offset: 0, after: ' ' }),
    good(ghId, open, { offset: 0, after: '\u3000' }),
    good(ghId, open, { offset: 0, after: 5 }),
    good(ghId, open, { offset: 0, extra: true, after: 'x' }),
    good(ghId, { status: 'open', author: 'octocat', ci: 'passing' }, { offset: 1 }),
];
for (const cursor of rawCursors) {
    parseArgs.push({ provider: 'github', repository: 'o/r', cursor });
    parseArgs.push({ provider: 'github', repository: 'o/r', status: 'merged', cursor });
    parseArgs.push({ provider: 'github', repository: 'o/r', author: 'octocat', ci: 'passing', cursor });
}
for (const after of ['0', '100', '200', String(Number.MAX_SAFE_INTEGER), 'abc', '-1', '1.5', '1e2', ' 100', '100 ', '01', '9007199254740992', '\uff11']) {
    parseArgs.push({ provider: 'ado', repository: 'org/proj/repo', cursor: good(adoId, open, { after, offset: 0 }) });
    parseArgs.push({ provider: 'ado', repository: 'org/proj/repo', cursor: good(adoId, open, { after, offset: 99 }) });
}
parseArgs.push({ provider: 'ado', repository: 'org/proj/repo', author: GUID, cursor: good(adoId, { status: 'open', author: GUID }, { offset: 4 }) });
parseArgs.push({ provider: 'ado', repository: 'org/proj/repo', author: GUID.toUpperCase(), cursor: good(adoId, { status: 'open', author: GUID }, { offset: 4 }) });
parseArgs.push({ provider: 'github', repository: 'o/r', author: 'me', cursor: good(ghId, { status: 'open', author: 'me' }, { offset: 4 }) });

const encodeCases = [
    [ghId, open, { offset: 0 }],
    [ghId, { status: 'all', author: 'me', ci: 'none' }, { after: 'Y3Vyc29y', offset: 42 }],
    [ghId, { status: 'open', ci: 'failing' }, { offset: 7, after: 'x' }],
    [adoId, { status: 'closed', author: GUID }, { after: '200', offset: 0 }],
    [{ ...ghId, repository: 'ö/✓' }, open, { offset: 1 }],
    [ghId, { status: 'open', author: 'a"b\\c\u2028' }, { offset: 1 }],
];

const probeCases = [
    { undefinedValue: true }, { value: null }, { value: 'boom' }, { value: 404 },
    { error: 'plain' },
    { error: 'x', props: { status: 401 } },
    { error: 'x', props: { status: 403 } },
    { error: 'x', props: { status: 404 } },
    { error: 'x', props: { statusCode: 404 } },
    { error: 'x', props: { response: { status: 404 } } },
    { error: 'x', props: { status: '404', statusCode: 404 } },
    { error: 'x', props: { status: null, statusCode: 500 } },
    { error: 'x', props: { status: 429 } },
    { error: 'x', props: { status: 502 } },
    { error: 'x', props: { status: 0 } },
    { error: 'API rate limit exceeded', props: { status: 403 } },
    { error: 'Forbidden', props: { status: 403, errorKind: 'rate-limited' } },
    { error: 'Forbidden', props: { status: 403, kind: 'rate-limited' } },
    { error: 'Forbidden', props: { status: 403, response: { headers: { 'x-ratelimit-remaining': '0' } } } },
    { error: 'Forbidden', props: { status: 403, response: { headers: { 'x-ratelimit-remaining': 0 } } } },
    { error: 'Forbidden', props: { status: 403, response: { headers: { 'x-ratelimit-remaining': '12' } } } },
    { error: 'Forbidden', props: { status: 403, response: { headers: {} } } },
    { error: 'Forbidden', props: { status: 401, kind: 'rate-limited' } },
    { error: 'graphql', props: { errors: [{ type: 'RATE_LIMITED' }] } },
    { error: 'graphql', props: { errors: [{ type: 'NOT_FOUND' }, { type: 'FORBIDDEN' }] } },
    { error: 'graphql', props: { errors: [{ type: 'INVALID_ARGUMENTS' }] } },
    { error: 'graphql', props: { errors: [{ type: 'UNPROCESSABLE' }] } },
    { error: 'graphql', props: { errors: [{ type: 'INVALID' }] } },
    { error: 'graphql', props: { errors: [{}, null, { type: 5 }] } },
    { error: 'graphql', props: { errors: [], status: 422 } },
    { error: 'x', props: { status: 422 } },
    { props: { statusCode: 404 } },
];
// NaN/Infinity statuses cannot be written as JSON, so the recipe adds them in code.
const nonFiniteProbes = [
    ['nan-status', () => Object.assign(new Error('x'), { status: NaN })],
    ['inf-status', () => Object.assign(new Error('x'), { status: Infinity })],
    ['nan-status-code', () => Object.assign(new Error('x'), { status: undefined, statusCode: NaN })],
];

const reviewers = [
    { identity: { id: 'u1', login: 'alice', displayName: 'Alice' }, vote: 'approved', isRequired: false },
    { identity: { id: 'u2', login: 'bob' }, vote: 'no-vote', isRequired: true },
    { identity: { id: 'u1', login: 'alice' }, vote: 'no-vote', isRequired: false },
    { identity: { id: 'u2', login: 'bob' }, vote: 'rejected', isRequired: true },
    { identity: { login: 'carol' }, vote: 'no-vote', isRequired: false },
    { identity: { displayName: 'Dan' }, vote: 'approved', isRequired: false },
    { identity: { id: '', login: '', displayName: '' }, vote: 'approved', isRequired: false },
    { identity: {}, vote: 'rejected', isRequired: false },
    { identity: {}, vote: 'no-vote', isRequired: false },
    { identity: { id: 'u1' }, vote: 'waiting-for-author', isRequired: true },
];

const rollup = (nodes, hasNextPage = false) => ({ commits: { nodes: [{ commit: { oid: 'abc123', statusCheckRollup: { state: 'X', contexts: { pageInfo: { hasNextPage }, nodes } } } }] } });
const ctx = (status, conclusion) => ({ __typename: 'CheckRun', status, conclusion });
const sc = state => ({ __typename: 'StatusContext', state });
const searchNodes = [
    { number: 1, title: 'One', url: 'https://github.com/o/r/pull/1', isDraft: false, state: 'OPEN', merged: false, headRefName: 'feat', baseRefName: 'main', author: { login: 'octocat', id: 'MDQ', name: 'Octo Cat' } },
    { number: 2, state: 'MERGED' },
    { number: 3, state: 'CLOSED', merged: true, author: null, isDraft: true },
    { number: 4, state: 'CLOSED', author: { login: 'x', name: null } },
    { number: 5, title: null, url: undefined, merged: 1, commits: { nodes: [] } },
    { number: 6, ...rollup([ctx('COMPLETED', 'SUCCESS'), ctx('COMPLETED', 'NEUTRAL'), ctx('COMPLETED', 'SKIPPED'), ctx('COMPLETED', 'STALE')]) },
    { number: 7, ...rollup([ctx('COMPLETED', 'FAILURE'), ctx('IN_PROGRESS', null), ctx('QUEUED', null)]) },
    { number: 8, ...rollup([ctx('COMPLETED', 'TIMED_OUT'), ctx('COMPLETED', 'STARTUP_FAILURE'), ctx('COMPLETED', 'CANCELLED'), ctx('COMPLETED', 'ACTION_REQUIRED'), ctx('COMPLETED', 'WEIRD')]) },
    { number: 9, ...rollup([sc('SUCCESS'), sc('FAILURE'), sc('ERROR'), sc('PENDING'), sc('EXPECTED'), sc('OTHER'), null, 5]) },
    { number: 10, ...rollup([ctx('IN_PROGRESS', null)], true) },
    { number: 11, ...rollup([sc('PENDING')]) },
    { number: 12, commits: { nodes: [{ commit: { oid: 'def', statusCheckRollup: null } }] } },
    { number: 13, commits: { nodes: [{ commit: { oid: 'def', statusCheckRollup: { contexts: null } } }] } },
    { number: 14, commits: { nodes: [{ commit: { oid: 'def', statusCheckRollup: { contexts: { nodes: [] } } } }] } },
    { number: 15, commits: { nodes: [null] } },
    { number: 16, commits: { nodes: { 0: { commit: { oid: 'objectindex' } } } } },
    { number: 17, title: 'Δ ünïcode', author: { login: 'ü', id: 0 } },
];
const searchLists = [
    searchNodes,
    [null, { title: 'no number' }, { number: '3' }, { number: 3.5, title: 'fractional' }],
    [{ number: 1, ...rollup({}) }],
    [{ number: 1, ...rollup('ab') }],
    [{ number: 1, ...rollup(null) }],
];

const adoPrs = [
    { pullRequestId: 7, title: 'Seven', status: 'active', isDraft: true, sourceRefName: 'refs/heads/feature/x', targetRefName: 'refs/heads/main', createdBy: { id: 'g1', uniqueName: 'a@b.c', displayName: 'A B' }, lastMergeSourceCommit: { commitId: 'abc' } },
    { pullRequestId: 8, status: 'completed', sourceRefName: 'refs/tags/v1', targetRefName: 'main' },
    { pullRequestId: 9, status: 'Abandoned' },
    { pullRequestId: 10, status: 3 },
    { pullRequestId: 11, status: 2, createdBy: {}, lastMergeSourceCommit: {} },
    { pullRequestId: 12, status: 1, title: null, sourceRefName: 'refs/heads/refs/heads/x' },
    { pullRequestId: 13, sourceRefName: 5 },
];
const mergeStatuses = [undefined, null, 'conflicts', 'Conflicts', 2, 'succeeded', 3, 'rejectedByPolicy', 4, 'failure', 5, 'queued', 1, 0, '2'];
const votes = [10, 5, 0, -5, -10, 1, undefined, null, '10'];

const statusLists = [
    [], ['skipped', 'skipped'], ['unknown'], ['success', 'warning', 'skipped'], ['success', 'pending'],
    ['success', 'running'], ['pending', 'failure'], ['success', 'cancelled'],
    ['success', 'warning', 'skipped', 'failure', 'cancelled', 'pending', 'running', 'unknown'], ['bogus'],
];

// ── create-pull-request-service ──────────────────────────────────────────

const remotes = [
    'https://github.com/o/r.git', 'git@github.com:o/r.git', 'https://ghe.example.com/o/r', 'ssh://git@host:22/o/r',
    'git://host/o/r', 'HTTPS://GitHub.com/O/R', 'http://host/', 'http://host/ x', 'https://host',
    'https://dev.azure.com/org/proj/_git/repo', 'https://org@dev.azure.com/org/proj/_git/repo',
    'git@ssh.dev.azure.com:v3/org/proj/repo', 'https://org.visualstudio.com/proj/_git/repo',
    'org@vs-ssh.visualstudio.com:v3/org/proj/repo', 'https://DEV.AZURE.COM/x', 'https://notdev.azure.com.evil/x',
    'https://xdev.azure.com/o', 'dev.azure.com', '  https://github.com/o/r  ', '\u00a0git@github.com:o/r\u3000',
    '', '/srv/git/repo.git', 'C:\\repos\\thing', 'not a url', 'user@host:path', 'us\u00e9r@host:path',
    'hſtps://host/x', 'https://ho st/x', 'file:///srv/repo', 'git@github.com:',
];
const authProbes = [
    'remote: Permission to o/r.git denied to me.', 'The requested URL returned error: 403',
    'The requested URL returned error: 4031', 'fatal: Authentication failed for https://dev.azure.com/o/p/_git/r',
    'fatal: could not read Username for https://github.com: terminal prompts disabled', 'Bad credentials',
    'HTTP 401 Unauthorized', '403 Forbidden', 'TF401027: You need the Git GenericContribute permission', 'TF401028',
    'Resource not accessible by integration', 'Requires authentication', 'git push -u origin pr/403-fix failed: denied',
    '422 Validation Failed', '! [rejected] feature/x -> feature/x (non-fast-forward)', 'abuse detection mechanism',
    'Too Many Requests', 'permission to  denied',
].map(error => ({ error }));
authProbes.push(
    { error: 'x', props: { status: 401 } }, { error: 'x', props: { status: 403 } }, { error: 'x', props: { status: 422 } },
    { error: 'x', props: { status: 429 } }, { error: 'x', props: { status: '401' } },
    { error: 'API rate limit exceeded for user', props: { status: 403 } },
    { error: 'Forbidden', props: { status: 403, errorKind: 'rate-limited' } },
    { error: 'Forbidden', props: { status: 403, kind: 'rate-limited' } },
    { error: 'Forbidden', props: { status: 403, response: { headers: { 'x-ratelimit-remaining': '0' } } } },
    { error: 'Forbidden', props: { status: 403, response: { headers: { 'x-ratelimit-remaining': 0 } } } },
    { error: 'Forbidden', props: { status: 403, response: { headers: { 'x-ratelimit-remaining': '5' } } } },
    { error: 'Forbidden', props: { status: 403, headers: { 'retry-after': '30' } } },
    { error: 'Forbidden', props: { status: 403, headers: { 'retry-after': null } } },
    { error: 'Forbidden', props: { status: 403, response: { headers: null }, headers: { 'retry-after': 1 } } },
    { error: 'Forbidden', props: { status: 403, errorKind: 'forbidden' } },
    { error: 'ok', props: { stderr: '  fatal: Authentication failed  ' } },
    { error: 'Authentication failed', props: { stderr: '   ' } },
    { error: 'Authentication failed', props: { stderr: 5 } },
    { props: { message: 5, stderr: null } },
    { value: 'Bad credentials' }, { value: null }, { undefinedValue: true }, { value: 401 },
    { error: 'boom', name: 'AutoMergeRefusedError', props: { reason: 'clean', transient: false } },
    { error: 'boom', name: 'AutoMergeRefusedError', props: { reason: 'clean', transient: true } },
    { error: 'boom', name: 'AutoMergeRefusedError', props: { reason: 'not-allowed', transient: 'yes' } },
    { error: 'boom', name: 'AutoMergeRefusedError', props: { reason: 5, kind: 'network' } },
    { error: 'boom', name: 'OtherError', props: { reason: 'clean' } },
    { error: 'net', props: { kind: 'network' } },
    { error: 'srv', props: { status: 500 } }, { error: 'srv', props: { status: 503 } }, { error: 'srv', props: { status: 499 } },
);
// Headers with a `get` method (a fetch `Headers`) cannot be stored as JSON either.
const headerGetProbes = [
    ['headers-get-zero', () => Object.assign(new Error('Forbidden'), { status: 403, headers: new Headers({ 'x-ratelimit-remaining': '0' }) })],
    ['headers-get-retry', () => Object.assign(new Error('Forbidden'), { status: 403, response: { headers: new Headers({ 'retry-after': '1' }) } })],
    ['headers-get-none', () => Object.assign(new Error('Forbidden'), { status: 403, headers: new Headers({}) })],
];
const subjects = [
    ['abc1234', 'Fix: the Thing!'], ['abc1234', '!!!'], ['abc1234', ''], ['abc1234', 'Ünïcödé çhars ok'],
    ['abc1234', 'a'.repeat(39) + '-b'], ['abc1234', 'x'.repeat(41)], ['abc1234', 'word '.repeat(20)],
    ['deadbee', '--leading and trailing--'], ['deadbee', 'İstanbul ΣΑΣ'], ['deadbee', 'emoji 🎉 party'],
];

// ── git-patch-transfer-metadata ───────────────────────────────────────────

const strings = [
    undefined, null, 5, '', '   ', 'plain', '  padded  ', 'line1\nline2\r\n\tline3', '/abs/path', 'C:\\x', 'c:/x',
    '\\\\share\\x', ' /lead', 'relative/path', 'a'.repeat(250), '🎉'.repeat(150), 'x' + '🎉'.repeat(150),
    '\u00a0nbsp\u00a0', '\u2028sep', 'tab\t\t\ttabs',
];
const hashes = [undefined, 'abc', 'abcd', 'ABCDEF1234', 'g123', ' abcdef ', 'a'.repeat(40), 'a'.repeat(41), 'abcd\n', 12345, '/abcd'];
const remoteUrls = [undefined, null, '', '  ', '/srv/repo.git', 'C:\\repo', 'git@github.com:Foo/Bar.git', ' https://github.com/o/r.git ', 'https://dev.azure.com/o/p/_git/r', 'file:///srv/x', 'x'.repeat(600), 7];
const bodies = [
    {},
    { normalizedSourceRemoteUrl: null },
    { sourceServer: { id: 'srv', label: 'Laptop' }, sourceWorkspace: { id: 'ws1', name: 'Repo' } },
    { sourceServer: { id: '  ', label: 'x' }, sourceWorkspace: { id: '/abs', name: 'n' } },
    { sourceServer: { id: 's', label: '/Users/x' }, sourceWorkspace: { id: 'w', name: '\\\\share' } },
    { sourceServer: [], sourceWorkspace: 'ws' },
    {
        sourceCommit: { hash: 'ABCDEF1', subject: 'Fix\nthings', author: { name: 'N', email: 'e@x', date: '2024-01-01' } },
        sourceCommits: [
            { hash: 'abcd1234', subject: 's'.repeat(600) },
            { hash: 'zzzz' },
            null,
            { hash: '1234', author: { name: '', email: ' ', date: '/abs' } },
            { hash: '5678', author: 'x' },
        ],
        normalizedSourceRemoteUrl: 'git@github.com:Foo/Bar.git',
    },
    { sourceCommit: { hash: 'nothex' }, sourceCommits: [{ hash: 'nothex' }], normalizedSourceRemoteUrl: '/local/path' },
    { sourceCommits: [], normalizedSourceRemoteUrl: 5 },
    { sourceCommits: 'abcd', sourceCommit: [] },
];
const targets = [
    [{ id: 'ws-target', name: 'Target' }, 'main', 'ABCDEF0123', true],
    [{ id: 'ws-target', name: '/Users/me/repo' }, '  feature/x  ', undefined, false],
    [{ id: 'ws-target' }, '', 'not-a-hash', false],
    [{ id: 'ws', name: 'n' }, 'line\nbreak', 'abc', true],
];
const commitPayloads = [
    { commitHash: 'abc', subject: 's', authorName: 'n', authorEmail: 'e', authorDate: 'd' },
    { commitHash: '', subject: '', authorName: '', authorEmail: '', authorDate: '' },
];

// ── rebase prompt ──────────────────────────────────────────────────────────

const promptCases = [
    ['/repos/demo', ['aaaa', 'bbbb', 'cccc']],
    ['/repos/demo', ['aaaa']],
    ['C:\\repos\\demo', ['1111', '2222']],
    ['/r', ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k']],
    ['/r with space/"quoted"', ['$x', '`y`']],
];

// ── auto-pull state ──────────────────────────────────────────────────────

const stateFiles = [
    null, '', 'not json', 'null', '[]', '"x"', '5', '{}',
    '{"lastRunAt":"2026-01-01T00:00:00.000Z","outcome":"success"}',
    '{"lastRunAt":"2026-01-01T00:00:00.000Z","outcome":"success","message":""}',
    '{"lastRunAt":"2026-01-01T00:00:00.000Z","outcome":"failed","message":"boom","extra":1}',
    '{"outcome":"skipped-dirty","message":"m","lastRunAt":"2026-01-01T00:00:00Z"}',
    '{"lastRunAt":"2026-01-01","outcome":"failed-conflict"}',
    '{"lastRunAt":"2026-01-01T10:20:30+02:00","outcome":"skipped-precheck-error"}',
    '{"lastRunAt":"2026-02-30T00:00:00Z","outcome":"success"}',
    '{"lastRunAt":"yesterday","outcome":"success"}',
    '{"lastRunAt":5,"outcome":"success"}',
    '{"lastRunAt":"2026-01-01T00:00:00.000Z","outcome":"started-job"}',
    '{"lastRunAt":"2026-01-01T00:00:00.000Z","outcome":"skipped-in-flight","message":5}',
    '{"lastRunAt":"2026-01-01T00:00:00.000Z","outcome":"skipped-in-progress","lastRunAt":"bad"}',
    '\ufeff{"lastRunAt":"2026-01-01T00:00:00.000Z","outcome":"success"}',
    '  {"lastRunAt":"2026-01-01T00:00:00.000Z","outcome":"success"}\n',
    '{"lastRunAt":"+010000-01-01T00:00:00.000Z","outcome":"success"}',
];
const writeStates = [
    { lastRunAt: '2026-01-01T00:00:00.000Z', outcome: 'success' },
    { lastRunAt: '2026-01-01T00:00:00.000Z', outcome: 'failed', message: 'line\n"quoted" ✓' },
    { outcome: 'skipped-dirty', lastRunAt: 'x', message: '' },
];
const NOW = Date.parse('2026-06-01T12:00:00.000Z');
const delayCases = [];
for (const lastRunAt of [undefined, 'garbage', '2026-06-01T11:50:00.000Z', '2026-06-01T11:00:00.000Z', '2026-06-01T12:00:00.000Z', '2026-06-01T13:00:00.000Z', '2026-05-01T00:00:00.000Z', '2026-06-01T11:55:00.000Z']) {
    for (const intervalMinutes of [15, 60, 0.5]) {
        for (const staggerIndex of [undefined, 0, 3, 50]) {
            delayCases.push({ state: lastRunAt === undefined ? undefined : { lastRunAt, outcome: 'success' }, intervalMinutes, now: NOW, staggerIndex });
        }
    }
}

// ── record ───────────────────────────────────────────────────────────────

const golden = {
    commit: COMMIT,
    parsePrQueryRequest: parseArgs.map(args => ({ args, expected: run(() => query.parsePrQueryRequest(args)) })),
    encodePrQueryCursor: encodeCases.map(([identity, filters, position]) => ({ identity, filters, position, expected: query.encodePrQueryCursor(identity, filters, position) })),
    prQueryErrors: [
        ...probeCases.map(recipe => ({ label: JSON.stringify(recipe), recipe, err: buildError(recipe) })),
        ...nonFiniteProbes.map(([label, make]) => ({ label, err: make() })),
    ].map(({ label, recipe, err }) => ({
        label,
        ...(recipe ? { recipe } : {}),
        probe: queryProbe(err),
        status: String(query.__internals.statusOf(err)),
        rateLimited: query.__internals.isRateLimited(err, query.__internals.statusOf(err)),
        github: { repository: errText(query.toPrQueryError(err, 'github', 'repository')), request: errText(query.toPrQueryError(err, 'github', 'request')) },
        ado: { repository: errText(query.toPrQueryError(err, 'ado', 'repository')), request: errText(query.toPrQueryError(err, 'ado', 'request')) },
        githubSearch: errText(query.__internals.toGitHubSearchError(err)),
    })),
    summarizeChecks: statusLists.map(statuses => ({ statuses, expected: text(query.summarizeChecks(statuses)) })),
    githubSearchNodes: searchLists.map(nodes => ({
        nodes,
        expected: run(() => nodes.filter(node => typeof node?.number === 'number').map(query.__internals.mapGitHubSearchNode)),
    })),
    latestGitHubVotes: [reviewers, reviewers.slice(0, 4), []].map(list => ({ reviewers: list, expected: text(query.__internals.latestGitHubVotes(list)) })),
    adoCandidates: adoPrs.map(pr => ({ pr, expected: run(() => query.__internals.adoCandidate(pr, 'https://dev.azure.com/o/p%20x/_git/r')) })),
    adoMergeability: mergeStatuses.map(status => ({ status: status === undefined ? { undefined: true } : status, expected: text(query.__internals.adoMergeability(status)) })),
    adoVotes: votes.map(vote => ({ vote: vote === undefined ? { undefined: true } : vote, expected: text(query.__internals.adoVote(vote)) })),
    detectPullRequestProvider: remotes.map(url => ({ url, expected: run(() => create.detectPullRequestProvider(url)) })),
    createErrors: [
        ...authProbes.map(recipe => ({ label: JSON.stringify(recipe), recipe, err: buildError(recipe) })),
        ...headerGetProbes.map(([label, make]) => ({ label, err: make() })),
    ].map(({ label, recipe, err }) => ({
        label,
        ...(recipe ? { recipe } : {}),
        probe: createProbe(err),
        isAuthRefusal: create.isAuthRefusal(err),
        errorText: create.__internals.errorText(err),
        transient: create.__internals.isTransientAutoMergeFailure(err),
        autoMergeFailure1: text(create.__internals.autoMergeFailure(err, 1)),
        autoMergeFailure3: text(create.__internals.autoMergeFailure(err, 3)),
    })),
    notAuthorizedMessage: [['github', 'denied'], ['ado', '  TF401027  \n'], ['github', '']].map(([provider, detail]) => ({ provider, detail, expected: create.notAuthorizedMessage(provider, detail) })),
    branchBaseName: subjects.map(([sha, subject]) => ({ sha, subject, expected: create.branchBaseName(sha, subject) })),
    sanitizeMetadataString: strings.flatMap(value => [undefined, 40, 500].map(max => ({
        value: value === undefined ? { undefined: true } : value, max: max ?? null,
        expected: text(max === undefined ? metadata.sanitizeMetadataString(value) : metadata.sanitizeMetadataString(value, max)),
    }))),
    sanitizeHash: hashes.map(value => ({ value: value === undefined ? { undefined: true } : value, expected: text(metadata.sanitizeHash(value)) })),
    sanitizeNormalizedRemoteUrl: remoteUrls.map(value => ({ value: value === undefined ? { undefined: true } : value, expected: text(metadata.sanitizeNormalizedRemoteUrl(value)) })),
    buildPatchTransferMetadata: bodies.flatMap(body => targets.map(([ws, branch, head, stashed]) => ({
        body, targetWorkspace: ws, targetBranch: branch, targetHead: head === undefined ? null : head, stashed,
        expected: text(metadata.buildPatchTransferMetadata(body, ws, branch, head, stashed)),
    }))),
    toGitOpCommitMetadata: commitPayloads.map(payload => ({ payload, expected: text(metadata.toGitOpCommitMetadata(payload)) })),
    rebasePrompt: promptCases.flatMap(([repoRoot, commits]) => [false, true].map(windows => ({
        repoRoot, commits, windows,
        expected: (windows ? rebaseWin : rebaseUnix).buildRebaseReorderPrompt(repoRoot, commits),
    }))),
    autoPullRead: stateFiles.map(fileText => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-pull-golden-'));
        try {
            if (fileText !== null) {
                fs.mkdirSync(path.join(dir, 'repos', 'ws'), { recursive: true });
                fs.writeFileSync(path.join(dir, 'repos', 'ws', autoPull.AUTO_PULL_STATE_FILE_NAME), fileText, 'utf-8');
            }
            return { fileText, expected: text(autoPull.readAutoPullState(dir, 'ws')) };
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }),
    autoPullWrite: writeStates.map(state => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-pull-golden-'));
        try {
            autoPull.writeAutoPullState(dir, 'ws', state);
            const file = path.join(dir, 'repos', 'ws', autoPull.AUTO_PULL_STATE_FILE_NAME);
            return { state, fileText: fs.readFileSync(file, 'utf-8'), files: fs.readdirSync(path.dirname(file)) };
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }),
    autoPullFirstTickDelay: delayCases.map(c => ({ ...c, state: c.state ?? null, staggerIndex: c.staggerIndex ?? null, expected: autoPull.computeFirstTickDelayMs(c) })),
};

// Non-JSON recipes are rebuilt in the boundary test by label.
fs.writeFileSync(out, JSON.stringify(golden, null, 1) + '\n');
console.log(`wrote ${out}`);

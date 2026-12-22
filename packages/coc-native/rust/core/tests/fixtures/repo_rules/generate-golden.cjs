/**
 * Records `golden.json`: what coc's pre-port TypeScript decided for cached pull
 * request reads, list pages, provider failures, merges, checks snapshots,
 * stored patches, text replaces and Explorer changes.
 * `rust/core/tests/repo_rules.rs` and `test/repo-rules-boundary.test.ts` replay
 * it.
 *
 *   node generate-golden.cjs <bundle>
 *
 * `<bundle>` is a CommonJS bundle of coc's `server/repos/` files `pr-routes.ts`
 * (exporting its private helpers), `pr-patch.ts` (returning its patch source
 * instead of opening a store), `pr-read-cache.ts`, `repo-file-actions.ts` and
 * `explorer-watcher.ts` from before the port (its parent commit), with the
 * packages left external. A stub provider answers, so nothing uses the network.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const native = require('@plusplusoneplusplus/coc-native');
const old = require(path.resolve(process.argv[2]));
console.debug = () => {};

const plain = value => JSON.parse(JSON.stringify(value));
const rows = { cacheReads: [], details: [], checks: [], pages: [], errors: [], missing: [], merges: [], viewers: [], snapshots: [], patches: [], replaces: [], replaceErrors: [], explorer: [] };
const caught = async work => { try { return { value: await work() }; } catch (error) { return { error }; } };

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-rules-'));
const repo = { id: 'repo', name: 'repo', localPath: '', headSha: '', clonedAt: '', remoteUrl: 'https://github.com/acme/app' };
const tree = { resolveRepo: async () => repo, resolveRepoRecord: async () => repo };
let provider = {};
native.ProviderFactory.createPullRequestsService = async () => provider;
const actions = old.createPullRequestActions(dataDir, tree);
const forget = () => { old.clearPrListCache(); old.clearPrDetailCache(); };

/** The state is read off what the old cache did: served at once, refreshed behind, kept on failure, or thrown. */
async function cacheReads() {
    const HOUR = 60 * 60 * 1000;
    for (const expiresAt of [undefined, 1, 0, -1, 1 - HOUR, -HOUR, -HOUR - 1]) for (const serveStale of [undefined, false]) for (const entryTag of [undefined, 'a']) {
        for (const tag of [undefined, 'a', 'b']) for (const force of [false, true]) {
            const entry = expiresAt === undefined ? undefined : { expiresAt, serveStale, tag: entryTag };
            const cache = new Map(entry ? [['k', { ...entry, data: 'old' }]] : []);
            let settled = false;
            let fail;
            const read = old.readThroughPrCache({ cache, key: 'k', label: 'l', ttlMs: 5, tag, force, now: () => 0, load: () => new Promise((_, reject) => { fail = reject; }) });
            read.then(() => { settled = true; }, () => { settled = true; });
            await new Promise(resolve => setImmediate(resolve));
            const atOnce = settled;
            fail?.(new Error('down'));
            const { error } = await caught(() => read);
            rows.cacheReads.push(plain({ entry, now: 0, tag, force, state: atOnce ? (fail ? 'stale' : 'hit') : error ? 'miss' : 'expired' }));
            await new Promise(resolve => setImmediate(resolve));
        }
    }
}

function lifetimes() {
    for (const status of [undefined, 'open', 'draft', 'merged', 'closed', 'other']) {
        rows.details.push(plain({ status, lifetime: old.prDetailLifetime({ status }) }));
        for (const checks of [[], ['success'], ['success', 'pending'], ['failure', 'running'], ['success', 'failure'], ['unknown'], ['skipped', 'cancelled', 'neutral'], [undefined]]) {
            // As the old checks read chose between the two.
            const lifetime = old.prSettled({ status }) ? { ttlMs: 10 * 60 * 1000 } : old.openChecksLifetime(checks.map(check => ({ status: check })));
            rows.checks.push(plain({ status, checks: checks.map(check => check ?? null), lifetime }));
        }
    }
}

async function pages() {
    const authors = [{ displayName: 'Ada L', id: 'u1' }, { displayName: 'Éva', id: 'ADA2' }, undefined, { id: 'u3' }, { displayName: 'Bob' }];
    // Newest first already, so the page's places are the list's.
    const prs = Array.from({ length: 130 }, (_, i) => ({ number: 1000 - i, id: 1000 - i, title: ['Fix ÉCRAN', 'add tests', 'Fix İ'][i % 3], author: authors[i % 5], createdAt: new Date(2e12 - i * 1000).toISOString() }));
    provider = { listPullRequests: async () => prs };
    for (const filter of [{}, { author: 'ada' }, { search: 'écran' }, { search: 'FIX', author: 'U' }, { author: 'nobody' }, { author: '', search: '' }]) {
        for (const page of [{}, { top: 3 }, { top: 500, skip: 20 }, { top: 0 }, { skip: 129 }, { skip: 200 }, { skip: 10, top: 5 }]) {
            forget();
            const { pullRequests } = await actions.list('repo', { ...page, ...filter });
            rows.pages.push(plain({ page: { ...page, ...filter }, shown: pullRequests.map(pr => prs.indexOf(pr)) }));
        }
    }
    rows.list = plain(prs.map(({ title, author }) => ({ title, author })));
}

async function errors() {
    const failures = [
        ...['LoginRequired', 'InteractionRequired', 'AccountMismatch', 'TokenExpired', 'RefreshDisabled', 'AccessDenied', 'StorageDenied', 'InvalidConfiguration'].map(authCode => ({ authCode })),
        ...['HTTP 401', 'code 403 here', 'UNAUTHORIZED', 'request Forbidden', 'other', ''].map(message => ({ message })),
        ...[400, 401, 403, 404, 409, 422, 500, '404'].flatMap(status => [{ message: 'x', status }, { message: 'x', statusCode: status }, { message: 'x', cause: { statusCode: status } }]),
        { message: 'x', status: 404, statusCode: 400 }, { message: '401', status: 400 },
        { precondition: true, message: '401 nope' }, { thrown: '401 plain text' },
    ];
    for (const failure of failures) {
        let error = new Error(failure.message);
        if (failure.authCode) error = new native.AuthError(failure.authCode);
        if (failure.precondition) error = new native.PullRequestPreconditionError(failure.message);
        for (const key of ['status', 'statusCode', 'cause']) if (key in failure) error[key] = failure[key];
        if (failure.thrown) error = failure.thrown;
        const answered = result => (result.error instanceof old.PullRequestRouteError ? result.error.statusCode : null);
        forget();
        provider = { getPullRequest: async () => { throw error; }, submitReview: async () => { throw error; } };
        rows.errors.push(plain({ failure, read: answered(await caught(() => actions.get('repo', '1'))), write: answered(await caught(() => actions.submitReview('repo', '1', {}))) }));
    }
    for (const message of ['fatal: bad object abc', 'unknown revision', 'Ambiguous Argument x', 'invalid object', 'needed a single revision', 'Not a valid object name', 'timeout', '']) {
        rows.missing.push({ message, missing: old.isMissingCommitError(new Error(message)) });
    }
}

async function merges() {
    for (const status of ['open', 'draft', 'merged', 'closed']) for (const isDraft of [undefined, true]) for (const state of [undefined, 'clean', 'conflicting', 'unknown']) {
        for (const [headSha, expected] of [['a', undefined], ['a', 'a'], ['a', 'b'], [undefined, 'b']]) {
            const pr = { status, isDraft, headSha, mergeability: state && { state } };
            forget();
            provider = { getPullRequest: async () => pr, mergePullRequest: async () => ({ merged: true }) };
            const { error } = await caught(() => actions.merge('repo', '7', { expectedHeadSha: expected }));
            if (error && error.statusCode !== 409) throw error;
            rows.merges.push(plain({ pr, expected, refusal: error?.message ?? null }));
        }
    }
}

async function viewers() {
    // The old code remembered one viewer per repo for ten minutes, so each case is another repo.
    let n = 0;
    for (const viewer of [{ id: 'U1', login: 'Ada' }, { login: 'ada' }, { id: 'u1' }, {}]) {
        for (const author of [undefined, { id: 'u1', login: 'ADA' }, { id: 'u1' }, { id: 7, login: 'bob' }, { login: 'ada' }, {}]) {
            repo.remoteUrl = `https://github.com/acme/viewer${n++}`;
            forget();
            provider = { getViewer: async () => viewer, getPullRequest: async () => ({ status: 'open', author }) };
            rows.viewers.push(plain({ viewer, author, isAuthor: (await actions.viewerIsAuthor('repo', '1')) ?? null }));
        }
    }
    repo.remoteUrl = 'https://github.com/acme/app';
}

async function snapshots() {
    const base = { status: 'open', number: 5, url: 'https://github.com/Acme/App/pull/5', sourceBranch: ' feat ', targetBranch: 'main', headSha: 'h1', baseSha: 'b1', mergeability: { state: 'clean' } };
    const checks = [{ id: 'c1', status: 'success' }];
    const pairs = [
        [base, base], [base, { ...base, headSha: 'h2' }], [base, { ...base, baseSha: 'b2' }], [{ ...base, headSha: 'h1 ' }, { ...base, headSha: 'h1 ' }],
        [{ ...base, headSha: undefined }, { ...base, headSha: undefined }], [base, { ...base, url: '', sourceBranch: '  ', autoMerge: { enabled: true } }],
        [base, { ...base, url: 'https://example.test/x', autoMerge: null }], [base, { ...base, mergeability: undefined, number: '9' }], [base, { ...base, status: 'merged' }],
        [base, { ...base, url: 'https://dev.azure.com/Org/Proj/_git/Repo/pullrequest/12', sourceBranch: undefined }],
    ];
    for (const [first, current] of pairs) {
        const reads = [first, current];
        provider = { getPullRequest: async () => reads.shift(), getChecks: async () => checks };
        const snapshot = await old.fetchOriginPullRequestChecksHeadless({ dataDir, workspaceId: 'w', prId: '5', repo, originId: native.resolveCanonicalOriginId({ remoteUrl: repo.remoteUrl, workspaceId: 'repo' }) });
        rows.snapshots.push(plain({ first, current, checks: first.headSha ? checks : [], snapshot }));
    }
}

async function patches() {
    const remotes = ['https://github.com/acme/app.git', 'git@github.com:acme/app', 'https://dev.azure.com/org/proj/_git/repo', 'https://org.visualstudio.com/DefaultCollection/proj/_git/repo', 'https://org.visualstudio.com/proj/_git/_full/repo', 'https://example.test/a/b', ''];
    for (const remoteUrl of remotes) for (const adoOrgUrl of [undefined, 'https://ado.example.test:8443/tfs/org//', 'https://dev.azure.com:443/Org', 'not a url', '']) for (const prId of [3, 'x4']) {
        const { value, error } = await caught(() => old.loadPullRequestPatch({ remoteUrl, localPath: '/repo' }, 'w', prId, { providers: { ado: adoOrgUrl === undefined ? undefined : { orgUrl: adoOrgUrl } } }, async () => ''));
        rows.patches.push(plain({ remoteUrl, adoOrgUrl, prId, source: value?.source, error: error?.message }));
    }
}

async function replaces() {
    const files = [[], [['a.ts', [1]]], [['', [1]]], [['a/../b', [1]]], [['a\\..\\b', [1]]], [['..', [1]]], [['a..b/c', [1]]], [['a', []]], [['a', [1, 0]]], [['a', [2]], ['b', [-1]]], [['ok', [1]], ['', []]]];
    for (const query of ['q', '']) for (const entries of files) {
        const request = entries.map(([file, lines]) => ({ path: file, targets: lines.map(line => ({ line })) }));
        rows.replaces.push(plain({ query, files: request, problem: old.validateReplaceFiles(query, request) ?? null }));
    }
    for (const [message, code] of [['bad regex', 'InvalidArg'], ['PATH TRAVERSAL detected', undefined], ['Repo Not Found: x', undefined], ['path traversal: not found', undefined], ['disk full', 'ENOSPC'], ['', undefined]]) {
        const stub = { resolveRepoRoot: async () => '/r', replaceContent: async () => { throw Object.assign(new Error(message), code ? { code } : {}); } };
        const { error } = await caught(() => old.replaceRepoText(stub, 'r', 'q', '', [], {}));
        rows.replaceErrors.push(plain({ message, code, kind: error.kind ?? null }));
    }
    for (const paths of [[], ['a.ts'], ['a/b', 'a/c', 'd/e/f', 'g'], ['a\\b\\c', 'a/b/d'], ['a/b//', '/x', '/', '']]) for (const rescan of [false, true]) {
        rows.explorer.push({ paths, rescan, change: old.explorerChangeFromBatch({ paths, rescan }) });
    }
}

void (async () => {
    await cacheReads();
    lifetimes();
    for (const record of [pages, errors, merges, viewers, snapshots, patches, replaces]) await record();
    fs.rmSync(dataDir, { recursive: true, force: true });
    const lines = Object.entries(rows).map(([key, list]) => `${JSON.stringify(key)}: [\n${list.map(row => JSON.stringify(row)).join(',\n')}\n]`);
    fs.writeFileSync(path.join(__dirname, 'golden.json'), `{\n${lines.join(',\n')}\n}\n`);
    console.log(Object.entries(rows).map(([key, list]) => `${key} ${list.length}`).join(', '));
})();

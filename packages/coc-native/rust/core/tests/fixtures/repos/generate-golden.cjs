#!/usr/bin/env node
// Records what coc's pre-port pull request review state code
// (`server/repos/review-progress-store`, `recent-opened-pr-store`,
// `pr-origin-scope`) answered for the cases in this file, as golden.json.
// Run with the pre-port coc build and a coc-native build:
//   node generate-golden.cjs <packages/coc/dist> <packages/coc-native/dist/src>
'use strict';
const fs = require('fs');
const path = require('path');

const [cocDist, nativeDist] = process.argv.slice(2);
if (!cocDist || !nativeDist) throw new Error('usage: generate-golden.cjs <coc dist> <coc-native dist/src>');
const review = require(path.resolve(cocDist, 'server/repos/review-progress-store.js'));
const recent = require(path.resolve(cocDist, 'server/repos/recent-opened-pr-store.js'));
const { NativeDatabase } = require(path.resolve(nativeDist, 'sqlite.js'));

// A settable clock for `Date.now()` and `new Date()`.
let clock = Date.UTC(2026, 5, 5, 0, 0, 0);
const RealDate = Date;
class FakeDate extends RealDate {
    constructor(...args) { if (args.length === 0) super(clock); else super(...args); }
    static now() { return clock; }
}
global.Date = FakeDate;

const plain = (v) => (v === undefined ? null : JSON.parse(JSON.stringify(v)));
const at = (minute) => new RealDate(RealDate.UTC(2026, 5, 5, 0, minute)).toISOString();
const long = (n, ch = 'a') => ch.repeat(n);

// ── validation ──────────────────────────────────────────────────────────────
const reviewInputs = [
    null, 0, 1, 'text', true, [], ['a'], {},
    { headSha: '' }, { headSha: '   ' }, { headSha: 5 }, { headSha: ' abc ' },
    { headSha: '\u00a0sha\ufeff' }, { headSha: '\u0085sha' },
    { headSha: 'h', reviewedFiles: 'a' }, { headSha: 'h', reviewedFiles: [1] }, { headSha: 'h', reviewedFiles: null },
    { headSha: 'h', visitedFiles: {} }, { headSha: 'h', visitedFiles: ['a', null] },
    { headSha: 'h', lastSelectedFile: 5 }, { headSha: 'h', lastSelectedFile: null }, { headSha: 'h', lastSelectedFile: '' },
    { headSha: 'h', lastSelectedFile: 'src/a.ts' }, { headSha: 'h', lastSelectedFile: long(4096) },
    { headSha: 'h', lastSelectedFile: long(4097) }, { headSha: 'h', lastSelectedFile: long(4095, '😀') },
    { headSha: 'h', lastSelectedFile: long(2048, '😀') }, { headSha: 'h', lastSelectedFile: long(2049, '😀') },
    { headSha: 'h', reviewedFiles: ['a', 'b', 'a', '', 'c', long(4097), long(4096), 'b'], visitedFiles: ['x', 'x'] },
    { headSha: 'h', reviewedFiles: Array.from({ length: 5003 }, (_, i) => `f${i % 5002}`) },
    { headSha: 'h', reviewedFiles: Array.from({ length: 5010 }, (_, i) => `f${i}`), visitedFiles: [long(2049, 'é')] },
    { headSha: 'h', reviewedFiles: ['ünï', '😀/x', 'a\\b'], extra: 1, headSha2: 'x' },
];
const recentInputs = [
    null, 0, 'x', [], {}, { number: 1 }, { number: 0, title: 't' }, { number: -1, title: 't' },
    { number: 1.5, title: 't' }, { number: '1', title: 't' }, { number: 9007199254740991, title: 't' },
    { number: 9007199254740992, title: 't' }, { number: 1e21, title: 't' }, { number: null, title: 't' },
    { number: 1, title: 5 }, { number: 1, title: '' }, { number: 1, title: ' \n\t ' }, { number: 1, title: '  Fix bug  ' },
    { number: 1, title: long(500) }, { number: 1, title: long(501) }, { number: 1, title: ` ${long(500)} ` },
    { number: 1, title: long(250, '😀') }, { number: 1, title: long(251, '😀') }, { number: 1, title: '\ufeffT\u2028' },
    { number: 2, title: 't', webUrl: null }, { number: 2, title: 't', webUrl: 5 }, { number: 2, title: 't', webUrl: '' },
    { number: 2, title: 't', webUrl: '   ' }, { number: 2, title: 't', webUrl: 'not a url' },
    { number: 2, title: 't', webUrl: 'https://github.com/o/r/pull/2' },
    { number: 2, title: 't', webUrl: ' https://github.com/o/r/pull/2?x=1#files ' },
    { number: 2, title: 't', webUrl: 'HTTPS://GitHub.COM/o/r/pull/2?' },
    { number: 2, title: 't', webUrl: 'http://example.com' }, { number: 2, title: 't', webUrl: 'http://example.com:80/a/../b' },
    { number: 2, title: 't', webUrl: 'https://example.com:8443/a b/%7e?q#h' },
    { number: 2, title: 't', webUrl: 'ftp://example.com/x' }, { number: 2, title: 't', webUrl: 'javascript:alert(1)' },
    { number: 2, title: 't', webUrl: 'file:///etc/passwd' }, { number: 2, title: 't', webUrl: 'mailto:a@b.c' },
    { number: 2, title: 't', webUrl: 'https://user@example.com/x' }, { number: 2, title: 't', webUrl: 'https://:pw@example.com/x' },
    { number: 2, title: 't', webUrl: 'https://@example.com/x' },
    { number: 2, title: 't', webUrl: 'https://dev.azure.com/org/proj/_git/repo/pullrequest/7?_a=files' },
    { number: 2, title: 't', webUrl: 'https://bücher.example/ä?x' }, { number: 2, title: 't', webUrl: 'https://[::1]:3000/p' },
    { number: 2, title: 't', webUrl: 'https://127.1/p' }, { number: 2, title: 't', webUrl: 'https:example.com/p' },
    { number: 2, title: 't', webUrl: 'https://exa\tmple.com/p\n' }, { number: 2, title: 't', webUrl: 'https://' },
    { number: 2, title: 't', webUrl: `https://example.com/${long(2028)}` },
    { number: 2, title: 't', webUrl: `https://example.com/${long(2029)}` },
    { number: 2, title: 't', webUrl: `https://example.com/${long(2000)}?${long(100)}` },
];
const validation = {
    review: reviewInputs.map((input) => ({ input, output: plain(review.validateReviewProgressInput(input)) })),
    recent: recentInputs.map((input) => ({ input, output: plain(recent.validateRecentOpenedPullRequestInput(input)) })),
};

// ── store scenarios ─────────────────────────────────────────────────────────
const ORIGIN = { storageOriginId: 'gh_org_repo' };

function runScenario(name, ops) {
    const db = new NativeDatabase(':memory:');
    const reviews = new review.ReviewProgressStore(db);
    const recents = new recent.RecentOpenedPullRequestStore(db);
    const steps = [];
    for (const op of ops) {
        if (op.now !== undefined) clock = op.now;
        let result;
        try {
            switch (op.op) {
                case 'read': result = reviews.read(op.ws, op.repo, op.pr, op.head, op.scope); break;
                case 'write': result = reviews.write(op.ws, op.repo, op.pr, op.record, op.updatedAt ? { updatedAt: op.updatedAt } : undefined, op.scope); break;
                case 'list': result = recents.list(op.ws, op.repo, op.scope); break;
                case 'record': result = recents.record(op.ws, op.repo, op.entry, op.openedAt ? { openedAt: op.openedAt } : undefined, op.scope); break;
                case 'remove': result = recents.remove(op.ws, op.repo, op.number, op.scope); break;
                case 'raw': db.prepare('INSERT OR REPLACE INTO documents (collection, workspace_id, id, json, updated_at) VALUES (?, ?, ?, ?, ?)')
                    .run(op.collection, op.ws, op.id, op.json, 0); result = null; break;
                default: throw new Error(`unknown op ${op.op}`);
            }
            steps.push({ ...op, result: plain(result) });
        } catch (error) {
            steps.push({ ...op, error: String(error && error.message) });
        }
    }
    const rows = db.prepare('SELECT collection, workspace_id AS workspaceId, id, json, updated_at AS updatedAt FROM documents ORDER BY collection, workspace_id, id').all();
    db.close();
    return { name, ops: steps, rows };
}

const T0 = RealDate.UTC(2026, 5, 5, 0, 0, 0);
const files = { headSha: 'sha-a', reviewedFiles: ['src/a.ts', 'src/a.ts', ''], visitedFiles: ['src/a.ts', 'src/b.ts'], lastSelectedFile: 'src/a.ts' };
const scenarios = [
    runScenario('review: write, read, stale head, rewrite', [
        { op: 'read', ws: 'ws', repo: 'repo', pr: '1', head: 'sha-a', now: T0 },
        { op: 'write', ws: 'ws', repo: 'repo', pr: '1', record: files, now: T0 + 1234 },
        { op: 'read', ws: 'ws', repo: 'repo', pr: '1', head: 'sha-a' },
        { op: 'read', ws: 'ws', repo: 'repo', pr: '1', head: 'sha-b' },
        { op: 'read', ws: 'ws', repo: 'other', pr: '1', head: 'sha-a' },
        { op: 'write', ws: 'ws', repo: 'repo', pr: '1', record: { ...files, headSha: 'sha-b', lastSelectedFile: null }, updatedAt: '2020-01-01T00:00:00.000Z', now: T0 + 5000 },
        { op: 'read', ws: 'ws', repo: 'repo', pr: '1', head: 'sha-a' },
        { op: 'read', ws: 'ws', repo: 'repo', pr: '1', head: 'sha-b' },
    ]),
    runScenario('review: origin scopes', [
        { op: 'write', ws: 'ws-1', repo: 'ws-1', pr: '7', record: files, scope: ORIGIN, now: T0 },
        { op: 'read', ws: 'ws-2', repo: 'ws-2', pr: '7', head: 'sha-a', scope: ORIGIN },
        { op: 'read', ws: 'ws-2', repo: 'ws-2', pr: '7', head: 'sha-a', scope: 'gh_org_repo' },
        { op: 'read', ws: 'ws-2', repo: 'ws-2', pr: '7', head: 'sha-a' },
        { op: 'write', ws: 'ws-3', repo: 'r"q', pr: '8', record: files, scope: '  ', now: T0 + 1 },
        { op: 'write', ws: 'ws-3', repo: 'r', pr: '9', record: files, scope: { storageOriginId: '  ' }, now: T0 + 2 },
        { op: 'write', ws: 'ws-3', repo: 'r', pr: '10', record: files, scope: '', now: T0 + 3 },
        { op: 'write', ws: 'ws-3', repo: 'r', pr: '11', record: files, scope: { storageOriginId: ' gh_x ' }, now: T0 + 4 },
        { op: 'write', ws: 'ws-3', repo: 'r', pr: '12', record: files, scope: {}, now: T0 + 5 },
        { op: 'read', ws: 'ws-3', repo: 'r', pr: '11', head: 'sha-a', scope: 'gh_x' },
        { op: 'write', ws: 'ws\n4', repo: 'ünï😀\u0001', pr: 'x/y', record: { headSha: 'h', reviewedFiles: [], visitedFiles: [], lastSelectedFile: 'é' }, now: T0 + 6 },
        { op: 'read', ws: 'ws\n4', repo: 'ünï😀\u0001', pr: 'x/y', head: 'h' },
    ]),
    runScenario('review: legacy and odd stored rows', [
        { op: 'raw', collection: 'review-progress', ws: 'ws', id: '["repo","1"]', json: '{"headSha":"h","extra":{"b":1,"a":[2]},"reviewedFiles":["z"]}' },
        { op: 'raw', collection: 'review-progress', ws: 'ws', id: '["repo","2"]', json: 'null' },
        { op: 'raw', collection: 'review-progress', ws: 'ws', id: '["repo","3"]', json: '{"headSha":5}' },
        { op: 'read', ws: 'ws', repo: 'repo', pr: '1', head: 'h', now: T0 },
        { op: 'read', ws: 'ws', repo: 'repo', pr: '2', head: 'h' },
        { op: 'read', ws: 'ws', repo: 'repo', pr: '3', head: '5' },
    ]),
    runScenario('recent: order, reopen, trim, remove', [
        { op: 'list', ws: 'ws', repo: 'repo', scope: ORIGIN, now: T0 },
        { op: 'record', ws: 'ws', repo: 'repo', entry: { number: 1, title: 'One' }, openedAt: at(1), scope: ORIGIN },
        { op: 'record', ws: 'ws', repo: 'repo', entry: { number: 2, title: 'Two', webUrl: 'https://github.com/o/r/pull/2' }, openedAt: at(2), scope: ORIGIN },
        { op: 'record', ws: 'ws', repo: 'repo', entry: { number: 1, title: 'One again', webUrl: '' }, openedAt: at(3), scope: ORIGIN },
        ...Array.from({ length: 12 }, (_, i) => ({ op: 'record', ws: 'ws', repo: 'repo', entry: { number: 100 + i, title: `PR ${i}` }, openedAt: at(10 + i), scope: ORIGIN })),
        { op: 'list', ws: 'ws', repo: 'repo', scope: ORIGIN },
        { op: 'list', ws: 'other', repo: 'other', scope: 'gh_org_repo' },
        { op: 'remove', ws: 'ws', repo: 'repo', number: 111, scope: ORIGIN },
        { op: 'remove', ws: 'ws', repo: 'repo', number: 999, scope: ORIGIN },
        { op: 'list', ws: 'ws', repo: 'repo' },
    ]),
    runScenario('recent: clock ties and clock going backwards', [
        { op: 'record', ws: 'ws', repo: 'repo', entry: { number: 8, title: 'PR 8' }, scope: ORIGIN, now: T0 + 300000 },
        { op: 'record', ws: 'ws', repo: 'repo', entry: { number: 9, title: 'PR 9' }, scope: ORIGIN },
        { op: 'record', ws: 'ws', repo: 'repo', entry: { number: 10, title: 'PR 10' }, scope: ORIGIN },
        { op: 'record', ws: 'ws', repo: 'repo', entry: { number: 11, title: 'PR 11' }, scope: ORIGIN, now: T0 },
        { op: 'record', ws: 'ws', repo: 'repo', entry: { number: 12, title: 'PR 12' }, scope: ORIGIN, now: T0 + 400000 },
        { op: 'list', ws: 'ws', repo: 'repo', scope: ORIGIN },
    ]),
    runScenario('recent: workspace scoped repos', [
        { op: 'record', ws: 'ws', repo: 'repo-a', entry: { number: 1, title: 'A' }, openedAt: at(1), now: T0 },
        { op: 'record', ws: 'ws', repo: 'repo-b', entry: { number: 1, title: 'B' }, openedAt: at(2) },
        { op: 'record', ws: 'ws', repo: 'repo-b', entry: { number: 2, title: 'B2' }, openedAt: at(3) },
        { op: 'list', ws: 'ws', repo: 'repo-a' },
        { op: 'list', ws: 'ws', repo: 'repo-b' },
        { op: 'list', ws: 'ws', repo: 'repo-b', scope: '' },
        { op: 'list', ws: 'ws', repo: 'repo-b', scope: ' ' },
        { op: 'remove', ws: 'ws', repo: 'repo-a', number: 1 },
        { op: 'list', ws: 'ws', repo: 'repo-b' },
        { op: 'record', ws: 'w"s', repo: 'r\\é😀', entry: { number: 3, title: 't\u2028\u0000' }, openedAt: at(4) },
        { op: 'list', ws: 'w"s', repo: 'r\\é😀' },
        { op: 'remove', ws: 'w"s', repo: 'r\\é😀', number: 3.5 },
        { op: 'remove', ws: 'w"s', repo: 'r\\é😀', number: 3 },
    ]),
    runScenario('recent: legacy and odd stored rows', [
        { op: 'raw', collection: 'recent-opened-prs', ws: 'gh_o', id: '5', json: '{"workspaceId":"old","repoId":"old","number":5,"title":"Five","openedAt":"2026-06-05T00:30:00.000Z","extra":true}' },
        { op: 'raw', collection: 'recent-opened-prs', ws: 'gh_o', id: '6', json: '{"number":6,"title":"Six","openedAt":"2026-06-05T00:20:00.000Z"}' },
        { op: 'raw', collection: 'recent-opened-prs', ws: 'ws', id: '["repo",7]', json: '{"workspaceId":"ws","repoId":"repo","number":7,"title":"Seven","openedAt":"2026-06-05T00:40:00.000Z"}' },
        { op: 'raw', collection: 'recent-opened-prs', ws: 'ws', id: '["repo",8]', json: '{"workspaceId":"ws","repoId":"repo2","number":8,"title":"Eight","openedAt":"2026-06-05T00:50:00.000Z"}' },
        { op: 'list', ws: 'x', repo: 'x', scope: 'gh_o', now: T0 },
        { op: 'record', ws: 'x', repo: 'x', entry: { number: 9, title: 'Nine' }, scope: 'gh_o' },
        { op: 'list', ws: 'ws', repo: 'repo' },
        { op: 'record', ws: 'ws', repo: 'repo', entry: { number: 1, title: 'One' } },
    ]),
    runScenario('recent: future newest entry bumps by one millisecond', [
        { op: 'raw', collection: 'recent-opened-prs', ws: 'o', id: '1', json: '{"number":1,"title":"x","openedAt":"2030-01-01T00:00:00.000Z"}' },
        { op: 'record', ws: 'w', repo: 'r', entry: { number: 2, title: 'y' }, scope: 'o', now: T0 },
        { op: 'raw', collection: 'recent-opened-prs', ws: 'p', id: '1', json: '{"number":1,"title":"x","openedAt":"+275760-09-13T00:00:00.000Z"}' },
        { op: 'record', ws: 'w', repo: 'r', entry: { number: 2, title: 'y' }, scope: 'p' },
        { op: 'list', ws: 'w', repo: 'r', scope: 'p' },
    ]),
];

const limits = {
    MAX_FILES_PER_SET: review.MAX_FILES_PER_SET,
    MAX_FILE_PATH_LENGTH: review.MAX_FILE_PATH_LENGTH,
    MAX_RECENT_OPENED_PULL_REQUESTS: recent.MAX_RECENT_OPENED_PULL_REQUESTS,
    MAX_RECENT_PR_TITLE_LENGTH: recent.MAX_RECENT_PR_TITLE_LENGTH,
    MAX_RECENT_PR_WEB_URL_LENGTH: recent.MAX_RECENT_PR_WEB_URL_LENGTH,
};
const empty = plain(review.emptyReviewProgress('repo', '1', 'sha'));

fs.writeFileSync(path.join(__dirname, 'golden.json'), `${JSON.stringify({ limits, empty, validation, scenarios })}\n`);
console.log(`golden: ${reviewInputs.length + recentInputs.length} validations, ${scenarios.length} scenarios`);

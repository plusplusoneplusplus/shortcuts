#!/usr/bin/env node
// Records what coc's pre-port repo-event-diff answered for chains of polls
// (pull requests, issues, releases, workflow runs; dated and undated items;
// pruning), as golden.json. Run with the pre-port coc build:
//   node generate-golden.cjs <path to packages/coc/dist>
'use strict';
const fs = require('fs');
const path = require('path');

const dist = process.argv[2];
if (!dist) throw new Error('usage: generate-golden.cjs <coc dist dir>');
const diff = require(path.resolve(dist, 'server/schedule/repo-events/repo-event-diff.js'));

let seed = 12345;
function rand() {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
}
const pick = (list) => list[Math.floor(rand() * list.length)];

const NOW = Date.parse('2026-03-01T12:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const KINDS = ['pull_request', 'issues', 'release', 'workflow_run'];
const STATES = {
    pull_request: ['open', 'closed'],
    issues: ['open', 'closed'],
    release: ['draft', 'published'],
    workflow_run: ['queued', 'in_progress', 'completed'],
};
const LABELS = ['bug', 'Bug', 'bot:review', 'zeta', 'alpha', '\u00e9t\u00e9', 'emoji\ud83d\ude00', '\uff21'];
const PEOPLE = ['alice', 'bob', 'carol'];
const IDS = [1, 2, 3, 7, 10, 42, 100, 4294967294, 4294967295, 4294967296, 12345678901, 0];

function makeItem(kind, id, t, undated) {
    const item = {
        id, url: `https://example.test/${kind}/${id}`, createdAt: iso(t - Math.floor(rand() * 40) * 86400000),
        state: pick(STATES[kind]), author: pick(PEOPLE), title: pick(['Fix', 'Add feature', 'T\u00edtulo', '']), body: pick(['', 'Body', 'Line\nLine', undefined]),
    };
    if (!undated) item.updatedAt = iso(t);
    if (kind === 'pull_request') {
        item.merged = item.state === 'closed' ? rand() < 0.5 : false;
        item.draft = rand() < 0.3;
        item.base = 'main';
        item.head = `feature-${id}`;
        item.headSha = pick(['aaa', 'bbb', 'ccc']);
        item.labels = LABELS.filter(() => rand() < 0.3);
    }
    if (kind === 'issues') {
        item.labels = LABELS.filter(() => rand() < 0.3);
        item.assignees = PEOPLE.filter(() => rand() < 0.4);
    }
    if (kind === 'release') item.tag = `v${id}`;
    if (kind === 'workflow_run') {
        item.workflow = 'CI';
        item.branch = 'main';
        if (item.state === 'completed') item.conclusion = pick(['success', 'failure']);
    }
    for (const key of Object.keys(item)) if (item[key] === undefined) delete item[key];
    return item;
}

function mutate(kind, item, t, undated) {
    const next = { ...item };
    const r = rand();
    if (r < 0.2) next.state = pick(STATES[kind]);
    else if (r < 0.35) next.title = pick(['Fix', 'Edited title', 'Other']);
    else if (r < 0.5 && next.labels) next.labels = LABELS.filter(() => rand() < 0.3);
    else if (r < 0.6 && next.assignees) next.assignees = PEOPLE.filter(() => rand() < 0.5);
    else if (r < 0.7 && kind === 'pull_request') next.headSha = pick(['aaa', 'bbb', 'ccc', 'ddd']);
    else if (r < 0.8 && kind === 'pull_request') next.draft = !next.draft;
    if (kind === 'pull_request' && next.state === 'closed' && rand() < 0.5) next.merged = true;
    if (!undated && rand() < 0.8) next.updatedAt = iso(t);
    return next;
}

const cases = [];
function record(input) {
    let output;
    try {
        output = { ok: diff.diffRepoItems(input) };
    } catch (err) {
        output = { error: err.message };
    }
    // NaN does not survive JSON: it is recorded as the string 'NaN'.
    const saved = { ...input, nowMs: Number.isNaN(input.nowMs) ? 'NaN' : input.nowMs };
    cases.push({ input: JSON.parse(JSON.stringify(saved)), output: JSON.parse(JSON.stringify(output)) });
    return output.ok;
}

for (let chain = 0; chain < 24; chain++) {
    const kind = KINDS[chain % 4];
    const undated = chain % 5 === 4;
    let t = NOW - 20 * 86400000;
    let items = IDS.filter(() => rand() < 0.6).map(id => makeItem(kind, id, t, undated));
    let previous = {};
    let newSince = pick([iso(NOW - 25 * 86400000), '\uffff', '']);
    for (let poll = 0; poll < 5; poll++) {
        t += Math.floor(rand() * 3 + 1) * 3600000;
        items = items.map(item => (rand() < 0.5 ? mutate(kind, item, t, undated) : item));
        if (rand() < 0.3) items.push(makeItem(kind, pick(IDS) + 1000 * poll, t, undated));
        const page = items.filter(() => rand() < 0.85);
        const result = record({ kind, repo: 'o/r', previous, page, newSince, nowMs: t });
        previous = result.snapshot;
        newSince = iso(t - 86400000);
    }
}

// Pruning past the retention and the item cap, with mixed key kinds.
{
    const many = Array.from({ length: 1010 }, (_, i) => ({
        id: i % 3 === 0 ? 5000000000 + i : i, url: 'u', createdAt: iso(NOW - 86400000), updatedAt: iso(NOW - (i % 50) * 60000), state: 'open',
    }));
    const old = { id: 99999, url: 'u', createdAt: iso(NOW - 40 * 86400000), updatedAt: iso(NOW - 31 * 86400000), state: 'open' };
    record({ kind: 'pull_request', repo: 'o/r', previous: {}, page: [...many, old], newSince: '\uffff', nowMs: NOW });
}
// Releases: deleted ones, and ones only off the page.
record({
    kind: 'release', repo: 'o/r', nowMs: NOW, newSince: '',
    previous: {
        '5': { state: 'published', createdAt: '2026-02-10T00:00:00Z', updatedAt: '2026-02-10T00:00:00Z', contentHash: 'x' },
        '6': { state: 'published', createdAt: '2026-02-20T00:00:00Z', updatedAt: '2026-02-20T00:00:00Z', contentHash: 'x' },
        '7': { state: 'draft', createdAt: '2026-02-25T00:00:00Z', updatedAt: '2026-02-25T00:00:00Z', contentHash: 'x' },
        'abc': { state: 'draft', createdAt: '2026-02-26T00:00:00Z', updatedAt: '2026-02-26T00:00:00Z', contentHash: 'x' },
    },
    page: [{ id: 7, url: 'u', createdAt: '2026-02-25T00:00:00Z', updatedAt: '2026-02-28T00:00:00Z', state: 'published', tag: 'v7' },
        { id: 8, url: 'u', createdAt: '2026-02-15T00:00:00Z', updatedAt: '2026-02-15T00:00:00Z', state: 'draft' }],
});
record({ kind: 'release', repo: 'o/r', nowMs: NOW, newSince: '', previous: { '1': { state: 'draft', createdAt: '2026-02-25T00:00:00Z', updatedAt: '2026-02-25T00:00:00Z', contentHash: 'x' } }, page: [] });
// Invalid clock.
record({ kind: 'issues', repo: 'o/r', nowMs: NaN, newSince: '', previous: {}, page: [] });
record({ kind: 'issues', repo: 'o/r', nowMs: 8.64e15 + 1, newSince: '', previous: {}, page: [] });

fs.writeFileSync(path.join(__dirname, 'golden.json'), JSON.stringify({ retentionMs: diff.SNAPSHOT_RETENTION_MS, maxItems: diff.MAX_SNAPSHOT_ITEMS, cases }) + '\n');
console.log(cases.length, 'cases');

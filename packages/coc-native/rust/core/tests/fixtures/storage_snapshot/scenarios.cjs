// Scenarios for the storage snapshot golden, and the tree helpers the
// generator and the boundary test share. Trees map `/`-separated paths under
// a temp root to file text, or `null` for a directory. No two names differ
// only by case, so the scenarios mean the same on case-insensitive disks.
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = '<root>';

/** Replace the temp root with `<root>` (and `\` with `/` after it), and savedAt stamps with `<savedAt>`. */
function normalize(value, root) {
    if (typeof value === 'string') {
        let text = value;
        if (root && text.includes(root)) {
            text = text.split(root).join(ROOT);
        }
        if (text.includes(ROOT)) {
            text = text.replace(/\\/g, '/');
        }
        return text.replace(/"savedAt": "[^"]*"/g, '"savedAt": "<savedAt>"');
    }
    if (Array.isArray(value)) return value.map((item) => normalize(item, root));
    if (value && typeof value === 'object') {
        const out = {};
        for (const [key, item] of Object.entries(value)) {
            out[key] = key === 'savedAt' ? '<savedAt>' : normalize(item, root);
        }
        return out;
    }
    return value;
}

function writeTree(root, tree) {
    for (const [rel, content] of Object.entries(tree)) {
        const target = path.join(root, ...rel.split('/'));
        if (content === null) {
            fs.mkdirSync(target, { recursive: true });
        } else {
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, content);
        }
    }
}

/** `[relPath, text | null]` for every entry under `root`, sorted by path. */
function readTree(root) {
    const entries = [];
    const walk = (dir, prefix) => {
        for (const name of fs.readdirSync(dir)) {
            const full = path.join(dir, name);
            const rel = prefix ? `${prefix}/${name}` : name;
            if (fs.statSync(full).isDirectory()) {
                entries.push([rel, null]);
                walk(full, rel);
            } else {
                entries.push([rel, fs.readFileSync(full, 'utf-8')]);
            }
        }
    };
    walk(root, '');
    return entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

const queueFile = (body) => JSON.stringify({ version: 3, savedAt: 'x', ...body }, null, 2);

const validPayload = {
    version: 1, exportedAt: '2026-01-01T00:00:00.000Z',
    metadata: { processCount: 0, workspaceCount: 0, queueFileCount: 0 },
    processes: [], workspaces: [], queueHistory: [], preferences: {},
};
const without = (key) => { const p = { ...validPayload }; delete p[key]; return p; };

const validateCases = [
    null, 'payload', 42, true, [], {}, validPayload,
    { ...validPayload, extra: { nested: [1, 2] } },
    without('version'), { ...validPayload, version: '1' }, { ...validPayload, version: 2 },
    { ...validPayload, version: 1.5 }, { ...validPayload, version: 1e21 }, { ...validPayload, version: -0 },
    { ...validPayload, version: null },
    without('exportedAt'), { ...validPayload, exportedAt: 5 },
    without('metadata'), { ...validPayload, metadata: null }, { ...validPayload, metadata: 'm' },
    { ...validPayload, metadata: [] },
    { ...validPayload, metadata: { processCount: 0, workspaceCount: '0', queueFileCount: 0 } },
    { ...validPayload, metadata: { processCount: 0, workspaceCount: 0 } },
    without('processes'), { ...validPayload, workspaces: {} }, { ...validPayload, queueHistory: null },
    without('preferences'), { ...validPayload, preferences: [] }, { ...validPayload, preferences: 'p' },
    { ...validPayload, imageBlobs: [] }, { ...validPayload, imageBlobs: null }, { ...validPayload, imageBlobs: {} },
    { ...validPayload, repoPreferences: 'x' }, { ...validPayload, scheduleHistory: 3 },
    { ...validPayload, scheduleHistory: [], repoPreferences: [] },
];

const repoTree = {
    'data/repos/b-repo/queues.json': queueFile({ repoRootPath: '/work/b', repoId: 'b-repo', pending: [{ id: 'p1' }], history: [{ id: 'h1', n: 1.50 }], isPaused: true }),
    'data/repos/a-repo/queues.json': queueFile({ repoRootPath: '/work/a', repoId: 'a-repo', pending: [], history: [] }),
    'data/repos/a-repo/git-ops.json': '[]',
    'data/repos/a-repo/preferences.json': '{}',
    'data/repos/a-repo/browser-screenshots/shot.png': 'png',
    'data/repos/c-repo': null,
    'data/repos/not-a-dir.txt': 'file',
    'data/repos/Z-upper/git-ops.json': '[]',
    'data/repos/_under/queues.json': '{"repoRootPath": 7, "pending": "nope", "isPaused": "yes"}',
    'data/blobs/t2.images.json': '[{"data":"b"}]',
    'data/blobs/t1.images.json': '[{"data":"a"}]',
    'data/blobs/other.json': '[]',
    'data/blobs/obj.images.json': '{"not":"array"}',
    'data/config.yaml': 'model: x\n',
};

const scenarios = [
    {
        name: 'validate payloads',
        steps: validateCases.map((payload) => ({ op: 'validate', payload })),
    },
    {
        name: 'layout listings',
        tree: repoTree,
        steps: [
            { op: 'listRepoDirs', dataDir: '<root>/data' },
            { op: 'listRepoDirs', dataDir: '<root>/data/' },
            { op: 'listRepoDirs', dataDir: '<root>/data/repos/../' },
            { op: 'listRepoDirs', dataDir: '<root>/missing' },
            { op: 'listRepoDirs', dataDir: '<root>/data/config.yaml' },
            { op: 'listRepoFiles', dataDir: '<root>/data', filename: 'queues.json' },
            { op: 'listRepoFiles', dataDir: '<root>/data', filename: 'git-ops.json' },
            { op: 'listRepoFiles', dataDir: '<root>/data', filename: 'browser-screenshots' },
            { op: 'listRepoFiles', dataDir: '<root>/data', filename: 'canvas-ext/generated' },
            { op: 'listBlobFiles', dataDir: '<root>/data' },
            { op: 'listBlobFiles', dataDir: '<root>/missing' },
            { op: 'isDirectory', path: '<root>/data/repos' },
            { op: 'isDirectory', path: '<root>/data/config.yaml' },
            { op: 'isDirectory', path: '<root>/nothing' },
            { op: 'readRepoRootPath', path: '<root>/data/repos/b-repo' },
            { op: 'readRepoRootPath', path: '<root>/data/repos/_under' },
            { op: 'readRepoRootPath', path: '<root>/data/repos/c-repo' },
            { op: 'preservedFiles', dataDir: '<root>/data' },
            { op: 'preservedFiles', dataDir: '<root>/missing' },
        ],
    },
    {
        name: 'preserved skills dir',
        tree: { 'data/skills/x/SKILL.md': '# x', 'data/config.yaml': '' },
        steps: [{ op: 'preservedFiles', dataDir: '<root>/data' }],
    },
    {
        name: 'collect queues and blobs',
        tree: {
            ...repoTree,
            'data/repos/bad/queues.json': '{"pending": [',
            'data/repos/bom/queues.json': '\ufeff{}',
            'data/repos/lone/queues.json': '{"repoRootPath":"/w/\\ud83d","repoId":"lone","pending":[{"id":"\\udc00","2":1,"1":2,"a":-0,"b":1e400}],"history":null}',
            'data/repos/arr/queues.json': '[1,2]',
            'data/blobs/bad.images.json': 'nope',
            'data/blobs/str.images.json': '"s"',
        },
        steps: [
            { op: 'collectQueues', dataDir: '<root>/data' },
            { op: 'collectBlobs', dataDir: '<root>/data' },
            { op: 'collectQueues', dataDir: '<root>/missing' },
            { op: 'collectBlobs', dataDir: '<root>/missing' },
        ],
    },
    {
        name: 'collect queues with a directory as the file',
        only: 'posix',
        tree: { 'data/repos/a/queues.json/inner': 'x', 'data/blobs/d.images.json/inner': 'x' },
        steps: [
            { op: 'collectQueues', dataDir: '<root>/data' },
            { op: 'collectBlobs', dataDir: '<root>/data' },
        ],
    },
    {
        name: 'collect queues throws on a null file',
        tree: { 'data/repos/a/queues.json': queueFile({ repoRootPath: '/a', repoId: 'a' }), 'data/repos/n/queues.json': 'null' },
        steps: [{ op: 'collectQueues', dataDir: '<root>/data' }],
    },
    {
        name: 'replace queues',
        tree: { 'data/repos/old/queues.json': queueFile({ repoRootPath: '/old', repoId: 'old', pending: [{ id: 'x' }] }) },
        steps: [{
            op: 'writeQueues', mode: 'replace', dataDir: '<root>/data', items: [
                { repoRootPath: '/r1', repoId: 'r1', pending: [{ id: 'a', prompt: 'é\u0001' }], history: [{ id: 'b' }], isPaused: true },
                { repoRootPath: '/old', repoId: 'old', pending: [], history: [] },
                { repoRootPath: '', repoId: 'skip1', pending: [] },
                { repoRootPath: '/r2', repoId: '', pending: [] },
                { repoRootPath: '/r3', repoId: 'r3', isPaused: null },
                { repoRootPath: '/r4', repoId: 'r4', pending: 'str', history: { a: 1 }, isPaused: 'maybe' },
                'not-an-object', 7, [1, 2],
                { repoRootPath: ['a', null, ['b']], repoId: 5 },
                { repoRootPath: { a: 1 }, repoId: true },
                { repoRootPath: 1e21, repoId: ['x'] },
                { repoRootPath: '/r5', repoId: { id: 1 } },
                { repoRootPath: '/r6', repoId: 'nested/../r6b' },
            ],
        }],
    },
    {
        name: 'replace queues throws on a null snapshot',
        steps: [{
            op: 'writeQueues', mode: 'replace', dataDir: '<root>/data',
            items: [{ repoRootPath: '/a', repoId: 'a', pending: [] }, null, { repoRootPath: '/b', repoId: 'b' }],
        }],
    },
    {
        name: 'replace queues into a data dir that is a file',
        only: 'posix',
        tree: { data: 'file' },
        steps: [{ op: 'writeQueues', mode: 'replace', dataDir: '<root>/data', items: [{ repoRootPath: '/a', repoId: 'a', pending: [] }] }],
    },
    {
        name: 'merge queues',
        tree: {
            'data/repos/m/queues.json': queueFile({ repoRootPath: '/m', repoId: 'm', pending: [{ id: 'p1' }, { id: 3 }, { noId: true }], history: [{ id: 'h1' }, { id: { o: 1 } }], isPaused: false }),
            'data/repos/paused/queues.json': queueFile({ repoRootPath: '/p', repoId: 'paused', pending: [], history: [], isPaused: true }),
            'data/repos/bad/queues.json': '{oops',
            'data/repos/nil/queues.json': 'null',
            'data/repos/arr/queues.json': '[]',
            'data/repos/lone/queues.json': '{"pending":[{"id":"\\ud83d"}],"history":[]}',
        },
        steps: [{
            op: 'writeQueues', mode: 'merge', dataDir: '<root>/data', items: [
                {
                    repoRootPath: '/m', repoId: 'm',
                    pending: [{ id: 'p1', dup: true }, { id: 'p2' }, { id: 3 }, { id: -0 }, { other: 1 }, { id: 'p2' }, 5, null],
                    history: [{ id: 'h1' }, { id: { o: 1 } }, { id: 'h2' }],
                    isPaused: 'x',
                },
                { repoRootPath: '/p', repoId: 'paused', pending: [{ id: 'n' }], history: [], isPaused: false },
                { repoRootPath: '/new', repoId: 'fresh', pending: [{ id: 'a' }], history: [] },
                { repoRootPath: '/new2', repoId: 'fresh2', pending: [], history: [], isPaused: null },
                { repoRootPath: '/bad', repoId: 'bad', pending: [], history: [] },
                { repoRootPath: '/nil', repoId: 'nil', pending: [], history: [] },
                { repoRootPath: '/arr', repoId: 'arr', pending: [{ id: 1 }], history: [] },
                { repoRootPath: '/lone', repoId: 'lone', pending: [{ id: '\ud83d' }, { id: '\ud83d\ude00' }], history: [] },
                { repoRootPath: '/s', repoId: 'strs', pending: 'a😀b', history: [] },
                { repoRootPath: '/u', repoId: 'undef', history: [] },
                { repoRootPath: '/h', repoId: 'hnum', pending: [], history: 4 },
                { repoRootPath: '', repoId: 'skipped' },
                'skip', 0,
            ],
        }],
    },
    {
        name: 'merge queues throws on a non-string repo id',
        steps: [{
            op: 'writeQueues', mode: 'merge', dataDir: '<root>/data',
            items: [{ repoRootPath: '/a', repoId: 'a', pending: [], history: [] }, { repoRootPath: '/b', repoId: 12, pending: [], history: [] }],
        }],
    },
    {
        name: 'merge queues throws on a null snapshot',
        steps: [{ op: 'writeQueues', mode: 'merge', dataDir: '<root>/data', items: [null] }],
    },
    {
        name: 'replace and merge blobs',
        tree: { 'data/blobs/keep.images.json': '[{"old":true}]' },
        steps: [
            {
                op: 'writeBlobs', mode: 'replace', dataDir: '<root>/data', items: [
                    { taskId: 't1', images: [{ data: 'x', n: 1.0 }] },
                    { taskId: 'keep', images: [] },
                    { taskId: '', images: [] },
                    { taskId: 'noimages' },
                    { taskId: 'obj', images: { a: 1 } },
                    { taskId: 0, images: [] },
                    { taskId: 9, images: [] },
                    { taskId: ['a', 'b'], images: [] },
                    { taskId: { a: 1 }, images: [] },
                    'str', 3,
                ],
            },
            {
                op: 'writeBlobs', mode: 'merge', dataDir: '<root>/data', items: [
                    { taskId: 't1', images: ['changed'] },
                    { taskId: 't3', images: ['new'] },
                    { taskId: 'noimages2' },
                    { taskId: null, images: [] },
                ],
            },
            { op: 'collectBlobs', dataDir: '<root>/data' },
        ],
    },
    {
        name: 'blobs throw on a null entry',
        steps: [
            { op: 'writeBlobs', mode: 'replace', dataDir: '<root>/data', items: [{ taskId: 'a', images: [] }, null] },
            { op: 'writeBlobs', mode: 'merge', dataDir: '<root>/data', items: [null] },
        ],
    },
    {
        name: 'wipe deletions',
        tree: {
            'data/repos/a/queues.json': '{}',
            'data/repos/a/git-ops.json': '[]',
            'data/repos/a/preferences.json': '{}',
            'data/repos/a/browser-screenshots/x/y.png': 'p',
            'data/repos/a/page-comments': null,
            'data/blobs/t.images.json': '[]',
            'data/preferences.json': '{}',
            'data/teams-channel-bindings.json': '{}',
        },
        steps: [
            { op: 'delete', kind: 'queue', paths: ['<root>/data/repos/a/queues.json', '<root>/data/repos/b/queues.json'] },
            { op: 'delete', kind: 'blob', paths: ['<root>/data/blobs/t.images.json', '<root>/data/blobs/gone.images.json'] },
            { op: 'delete', kind: 'gitOps', paths: ['<root>/data/repos/a/git-ops.json', '<root>/data/repos/a/git-ops.json'] },
            { op: 'delete', kind: 'repoPreferences', paths: ['<root>/data/repos/a/preferences.json', '<root>/data/repos/z/preferences.json'] },
            { op: 'delete', kind: 'globalPreferences', paths: ['<root>/data/preferences.json'] },
            { op: 'delete', kind: 'globalPreferences', paths: ['<root>/data/preferences.json'] },
            { op: 'delete', kind: 'teams', paths: ['<root>/data/teams-channel-bindings.json'] },
            { op: 'delete', kind: 'teams', paths: ['<root>/data/teams-channel-bindings.json'] },
            { op: 'delete', kind: 'directories', paths: ['<root>/data/repos/a/browser-screenshots', '<root>/data/repos/a/page-comments', '<root>/data/repos/a/none'] },
        ],
    },
    {
        name: 'wipe deletion of a directory as a file',
        only: 'linux',
        tree: { 'data/repos/a/git-ops.json/inner': 'x' },
        steps: [{ op: 'delete', kind: 'gitOps', paths: ['<root>/data/repos/a/git-ops.json'] }],
    },
];

module.exports = { scenarios, normalize, readTree, writeTree, ROOT };

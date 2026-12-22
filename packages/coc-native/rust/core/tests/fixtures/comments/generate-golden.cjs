#!/usr/bin/env node
// Records what coc's pre-port comment code answered, as golden.json:
// `packages/coc/src/server/comments/{comment-ops,page-comments,comment-resolution}.ts`
// at commit f1d3ffb783, before the Rust port. Run from anywhere inside the
// repository:
//   node generate-golden.cjs golden.json [commit]
// It reads the files with `git show <commit>:…`, transpiles them with the
// repo's esbuild and runs the original code; the only additions are exports
// of page-comments' private `parseSelection` / `parseImage`. Ids and clocks
// are fixed through a `crypto` / `Date` stand-in so the records are stable.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const realCrypto = require('crypto');
const { execFileSync } = require('child_process');

const out = path.resolve(process.argv[2] || 'golden.json');
const COMMIT = process.argv[3] || 'f1d3ffb783';
const repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: __dirname, encoding: 'utf8' }).trim();
const esbuild = require(require.resolve('esbuild', { paths: [repoRoot] }));

const NOW = '2026-01-02T03:04:05.678Z';
let uuidCount = 0;
const fakeCrypto = { ...realCrypto, randomUUID: () => `uuid-${++uuidCount}` };
class FixedDate extends Date {
    constructor(...args) { if (args.length === 0) super(NOW); else super(...args); }
}

function load(file, shims, extra = '') {
    const source = execFileSync('git', ['show', `${COMMIT}:packages/coc/src/server/comments/${file}`], { cwd: repoRoot, encoding: 'utf8' }) + extra;
    const { code } = esbuild.transformSync(source, { loader: 'ts', format: 'cjs', target: 'node20' });
    const mod = { exports: {} };
    const req = name => (name in shims ? shims[name] : require(name));
    new Function('require', 'module', 'exports', 'Date', code)(req, mod, mod.exports, FixedDate);
    return mod.exports;
}

class APIError extends Error { constructor(statusCode, message) { super(message); this.statusCode = statusCode; } }
let aiAnswer = { success: true, response: 'AI says hi' };
const ops = load('comment-ops.ts', {
    crypto: fakeCrypto,
    '../core/one-shot-ai': { invokeOneShotAI: async () => aiAnswer },
    '../tasks/comments/base-comments-manager': { isValidWorkspaceId: ws => /^[a-zA-Z0-9_-]+$/.test(ws) && !ws.includes('..') },
});
const page = load('page-comments.ts', {
    crypto: fakeCrypto,
    '../errors': { APIError },
    '../canvas/canvas-atomic-write': { writeFileAtomic: (f, d) => fs.writeFileSync(f, d) },
    '../paths': { getRepoDataPath: (d, ws, f) => path.join(d, 'repos', ws, f) },
    './comment-ops': ops,
}, '\nexport { parseSelection, parseImage };\n');

// --------------------------------------------------------------------------
// Page comments: selection, image, update, process id, message, create
// --------------------------------------------------------------------------

const element = (over = {}) => ({ selector: '#save', shadowHosts: [], tag: 'button', id: 'save', classes: ['primary'], text: 'Save', outerHTML: '<button id="save">Save</button>', ...over });
const sel = (over = {}) => ({
    type: 'selection', kind: 'element', immediate: true, rect: { x: 1, y: 2, width: 30, height: 40 },
    page: { url: 'http://localhost:5173/settings', title: 'Settings', viewport: { width: 800, height: 600, devicePixelRatio: 2 } },
    element: element(), ...over,
});
const long = (n, ch = 'a') => ch.repeat(n);
const selectionInputs = [
    sel(), sel({ kind: 'area', element: undefined }), sel({ kind: 'area' }), sel({ kind: 'other' }), sel({ kind: 'element', element: undefined }),
    sel({ rect: undefined }), sel({ rect: { x: 1, y: 2, width: 3 } }), sel({ rect: { x: '1', y: 2, width: 3, height: 4 } }),
    sel({ rect: { x: 1.5, y: -2.25, width: 1e21, height: 0.1, extra: 5 } }),
    sel({ page: { url: 'https://x', viewport: { width: 1, height: 2, devicePixelRatio: 1 } } }),
    sel({ page: { url: 'HTTPS://X.example/p?q', title: 42, viewport: { width: 1, height: 2, devicePixelRatio: 1.25 } } }),
    sel({ page: { url: 'file:///etc/passwd', title: 't', viewport: { width: 1, height: 2, devicePixelRatio: 1 } } }),
    sel({ page: { url: 'http://' + long(8186), title: 't', viewport: { width: 1, height: 2, devicePixelRatio: 1 } } }),
    sel({ page: { url: 'http://' + long(8185), title: long(600, '😀'), viewport: { width: 1, height: 2, devicePixelRatio: 1 } } }),
    sel({ page: { url: 'http://x', title: 't' } }), sel({ page: undefined }), sel({ page: { url: 5, viewport: { width: 1, height: 2, devicePixelRatio: 1 } } }),
    sel({ element: element({ selector: long(2048), shadowHosts: ['a', 5, long(2049), null, 'b'], classes: Array.from({ length: 40 }, (_, i) => i % 3 ? `c${i}` : i), tag: long(200), id: undefined, text: long(501, 'é'), outerHTML: long(3000) }) }),
    sel({ element: element({ selector: long(2049), shadowHosts: 'nope', classes: undefined }) }),
    sel({ element: element({ selector: 7, shadowHosts: Array.from({ length: 40 }, (_, i) => `#h${i}`) }) }),
    sel({ element: {} }),
    null, undefined, 'string', 5, [], {},
];
const selection = selectionInputs.map(input => ({ input: input === undefined ? '__undefined__' : input, output: page.parseSelection(input) }));

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const PREFIX = 'data:image/png;base64,';
const imageInputs = [
    PREFIX + png.toString('base64'), PREFIX + png.toString('base64url'), PREFIX + png.toString('base64').replace(/=+$/, ''),
    PREFIX + ' ' + png.toString('base64') + '\n', PREFIX + png.toString('base64').slice(0, 4) + '!!' + png.toString('base64').slice(4),
    PREFIX + Buffer.from('notapngatall').toString('base64'), PREFIX, PREFIX + 'iVBORw0KGgo', 'data:image/jpeg;base64,' + png.toString('base64'),
    'DATA:image/png;base64,' + png.toString('base64'), 5, null, PREFIX + png.toString('base64') + '=garbage', PREFIX + 'iVBORw0KGgoAAA=AAAA',
];
const image = imageInputs.map(input => {
    const r = page.parseImage(input);
    return { input, output: r === null ? null : r.toString('base64') };
});

const kind = page.createPageCommentKind({ dataDir: os.tmpdir(), sendMessage: async () => ({}) });
const updateInputs = [
    {}, { comment: ' new ' }, { comment: '   ' }, { comment: 5 }, { comment: long(8000) }, { comment: long(8001) }, { comment: ' ' + long(8000) + ' ' },
    { status: 'fixed' }, { status: 'bogus' }, { status: null }, { comment: 'x', status: 'resolved', extra: 1 }, { comment: null }, { status: 'open', comment: '\u00a0t\u3000' },
];
const update = updateInputs.map(input => ({ input, output: kind.parseUpdate(input) }));
const processIds = ['queue_1', 'a-B_9', '', 'a.b', '../x', long(200), long(201), 'é', 'a b', 'a/b', 'a\\b'];
const processId = processIds.map(input => ({ input, output: kind.isValidKey(input) }));

const pc = (over = {}) => ({ id: 'id1', number: 1, comment: 'Make it wider', status: 'open', selection: page.parseSelection(sel()), hasImage: false, createdAt: NOW, updatedAt: NOW, ...over });
const area = page.parseSelection(sel({ kind: 'area', rect: { x: 0.5, y: 10, width: 1e-7, height: 123456789012 } }));
const messageInputs = [
    [pc()],
    [pc(), pc({ id: 'id2', number: 2, hasImage: true, replies: [{ id: 'r', text: 'done', isAI: true }, { id: 's', text: 'no', author: 'u' }], selection: area })],
    [pc({ selection: page.parseSelection(sel({ element: element({ shadowHosts: ['#a', null], selector: null, text: 'Ü "q" \n</script>' }) })), replies: [] })],
    [pc({ selection: { ...area, kind: 'element' } })],
    [],
];
const message = messageInputs.map(input => ({ input, output: page.formatPageCommentsMessage(input) }));

const createBodies = [
    { comment: ' Make it wider ', selection: sel(), scroll: { x: 0, y: 120 } },
    { comment: 'x', selection: sel(), scroll: { x: '1', y: 2 } },
    { comment: 'x', selection: sel(), scroll: { x: 1 } },
    { comment: 'x', selection: sel(), scroll: 5 },
    { comment: 'x', selection: sel({ kind: 'area' }), scroll: { x: -1.5, y: 1e300, z: 1 } },
    { comment: '', selection: sel() }, { selection: sel() }, { comment: 5, selection: sel() }, { comment: long(8001), selection: sel() },
    { comment: 'x' }, { comment: 'x', selection: sel({ kind: 'nope' }) },
    { comment: 'x', selection: sel(), image: 'data:image/gif;base64,AAAA' }, { comment: 'x', selection: sel(), image: null },
    { comment: 'x', selection: sel(), image: PREFIX + png.toString('base64') },
    {},
];

// --------------------------------------------------------------------------
// Resolve items and the resolve chat's task input
// --------------------------------------------------------------------------

const loadResolution = pathModule => load('comment-resolution.ts', { path: pathModule, '@plusplusoneplusplus/coc-native': {} });
const resolution = loadResolution(path.posix);
const taskComments = [
    { id: 't1', selection: { startLine: 12, endLine: 14 }, selectedText: 'x', comment: 'c', author: 'A', category: 'bug', tags: ['a'], aiResponse: 'prev', replies: [{ author: 'B', text: 'r' }, { text: 'anon' }] },
    { id: 't2', selection: { startLine: 1.5 }, comment: '' },
    { id: 't3', selection: { startLine: -0 }, selectedText: '', comment: 'c', replies: [] },
];
const diffComments = [
    { id: 'd1', scope: 'file', selection: { diffLineStart: 4 }, selectedText: 'gone', comment: 'c', author: 'A', tags: ['t'], aiResponse: 'a', replies: [{ author: 'x', text: 'y' }] },
    { id: 'd2', selection: { diffLineStart: 0 }, selectedText: 's', comment: 'c' },
    { id: 'd3', selection: { diffLineStart: null }, comment: 'c' },
    { id: 'd4', comment: 'c', selectedText: 'q' },
    { id: 'd5', scope: 'line', selection: { diffLineStart: 7, diffLineEnd: 9 }, comment: 'c' },
];
const noteComments = [
    { id: 'n1', anchor: { quotedText: 'q', prefix: 'before', suffix: 'after' }, comment: 'c', aiResponse: 'ai', createdAt: '2024-01-02T03:04:05.678Z', replies: [{ author: 'a', text: 'b' }] },
    { id: 'n2', anchor: { quotedText: '', prefix: '', suffix: '' }, comment: 'c', createdAt: 'not a date' },
    { id: 'n3', anchor: { quotedText: 'q' }, comment: 'c', createdAt: '2024-06-01T00:00:00Z', replies: [] },
];
const strip = v => JSON.parse(JSON.stringify(v, (k, x) => (typeof x === 'number' && !Number.isFinite(x) ? '__NaN__' : x)));
const items = {
    task: taskComments.map(input => ({ input, output: strip(resolution.taskCommentResolveItem(input)) })),
    diff: diffComments.map(input => ({ input, output: strip(resolution.diffCommentResolveItem(input)) })),
    note: noteComments.map(input => ({ input, output: strip(resolution.noteCommentResolveItem(input)) })),
};

const runs = [
    { flavour: 'posix', run: { workspaceId: 'ws1', rootPath: '/repo', prompt: 'P', mode: 'ask', files: ['docs/a.md', '../b.md', '/abs/c.md', './d/../e.md'], binding: { resolveComments: { a: 1 } }, skills: ['s1'], displayName: 'Resolve' } },
    { flavour: 'posix', run: { workspaceId: 'ws1', rootPath: '/repo/', prompt: 'P', mode: 'autopilot', files: [], binding: { resolveDiffCommentsMulti: [1, 2], files: 'override' }, skills: [], displayName: 'D' } },
    { flavour: 'posix', run: { workspaceId: 'ws1', rootPath: '/repo', prompt: 'P', mode: 'ask', binding: {}, displayName: 'D' } },
    { flavour: 'posix', run: { workspaceId: 'ws1', rootPath: '/repo', prompt: 'P', mode: 'ask', files: ['a'], binding: { skills: 'b' }, skills: ['z'], displayName: 'D' } },
    { flavour: 'win32', run: { workspaceId: 'ws1', rootPath: 'C:\\repo', prompt: 'P', mode: 'ask', files: ['docs/a.md', '..\\b.md', 'D:\\x\\y.md', '/abs/c.md', 'c:rel.md'], binding: { resolveComments: {} }, displayName: 'W' } },
    { flavour: 'win32', run: { workspaceId: 'ws1', rootPath: '\\\\server\\share\\repo', prompt: 'P', mode: 'autopilot', files: ['a/b.ts', '..\\..\\up.ts'], binding: {}, displayName: 'UNC' } },
    { flavour: 'win32', run: { workspaceId: 'ws1', rootPath: 'c:/Repo/sub/', prompt: 'P', mode: 'ask', files: ['./x.md'], binding: {}, displayName: 'fwd' } },
];
const taskInput = runs.map(({ flavour, run }) => {
    const mod = loadResolution(flavour === 'win32' ? path.win32 : path.posix);
    let captured;
    const bridge = { getOrCreateBridge() {}, registry: { getQueueForRepo: () => ({ enqueue: input => { captured = input; return 'task-1'; } }) } };
    mod.enqueueCommentResolution(bridge, run);
    return { flavour, run, output: captured };
});

// --------------------------------------------------------------------------
// Comment list operations (createCommentOps over an in-memory kind)
// --------------------------------------------------------------------------

const baseComments = () => [
    { id: 'a', comment: 'first', status: 'open', createdAt: 'c0', updatedAt: 'u0', replies: [{ id: 'r1', author: 'Ann', text: 'hi', createdAt: 'c1' }], '7': 'index-key', extra: { n: 1 } },
    { id: 'b', comment: 'second', updatedAt: 'u0', aiResponse: 'old' },
];
function memoryKind(name, withOnReply) {
    const store = new Map();
    const k = {
        kind: name,
        isValidKey: key => key !== 'bad',
        async read(t) { return JSON.parse(JSON.stringify(store.get(t.key) ?? baseComments())); },
        async write(t, comments) { store.set(t.key, JSON.parse(JSON.stringify(comments))); },
        async create() { return { error: 'no' }; },
        askAIPrompt: () => 'prompt',
        async resolve() { return {}; },
    };
    if (withOnReply) k.onReply = (c, r) => (!r.isAI && (c.status === 'fixed' || c.status === 'sent') ? { ...c, status: 'open' } : c);
    return { k, store };
}
const opCalls = [
    ['update', 'a', { comment: 'edited', id: 'x', createdAt: 'x', replies: [], status: 'fixed', '3': 'n', updatedAt: 'mine' }],
    ['update', 'b', {}], ['update', 'zz', { comment: 'x' }], ['update', 'a', { extra: null, comment: '' }],
    ['delete', 'a'], ['delete', 'zz'],
    ['addReply', 'a', { text: 'reply', author: 'Bob' }], ['addReply', 'b', { text: 'r', isAI: 1, author: '' }], ['addReply', 'b', { text: 'r', author: 0 }],
    ['addReply', 'a', { text: '  ' }], ['addReply', 'a', { text: 5 }], ['addReply', 'a', {}], ['addReply', 'zz', { text: 'x' }], ['addReply', 'a', { text: 'x', isAI: false, author: 'C' }],
    ['updateReply', 'a', 'r1', 'new text'], ['updateReply', 'a', 'nope', 'x'], ['updateReply', 'b', 'r1', 'x'], ['updateReply', 'zz', 'r1', 'x'], ['updateReply', 'a', 'r1', ''],
    ['deleteReply', 'a', 'r1'], ['deleteReply', 'a', 'nope'], ['deleteReply', 'b', 'r1'], ['deleteReply', 'zz', 'r1'],
    ['askAI', 'a', {}], ['askAI', 'b', { question: 'why' }], ['askAI', 'zz', {}],
];

async function main() {
    const create = [];
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'page-golden-'));
    const pk = page.createPageCommentKind({ dataDir: tmp, sendMessage: async () => ({}) });
    for (const body of createBodies) {
        uuidCount = 0;
        const r = await pk.create('ws', 'chat_' + create.length, new URLSearchParams(), body);
        create.push({ body, output: r });
    }
    create.push({ body: { comment: 'x', selection: sel() }, noKey: true, output: await pk.create('ws', undefined, new URLSearchParams(), { comment: 'x', selection: sel() }) });
    fs.rmSync(tmp, { recursive: true, force: true });

    const ops_ = [];
    for (const withOnReply of [false, true]) {
        for (const [op, commentId, a, b] of opCalls) {
            uuidCount = 0;
            const { k, store } = memoryKind('mem', withOnReply);
            if (withOnReply) store.set('k', baseComments().map(c => ({ ...c, status: 'sent' })));
            const before = await k.read({ key: 'k' });
            const api = ops.createCommentOps([k]);
            const q = new URLSearchParams();
            let returned, error;
            try {
                if (op === 'update') returned = await api.update('ws', 'mem', 'k', q, commentId, a);
                else if (op === 'delete') returned = await api.delete('ws', 'mem', 'k', q, commentId);
                else if (op === 'addReply') returned = await api.addReply('ws', 'mem', 'k', q, commentId, a);
                else if (op === 'updateReply') returned = await api.updateReply('ws', 'mem', 'k', q, commentId, a, b);
                else if (op === 'deleteReply') returned = await api.deleteReply('ws', 'mem', 'k', q, commentId, a);
                else if (op === 'askAI') returned = await api.askAI('ws', 'mem', 'k', q, commentId, a);
            } catch (e) { error = { status: e.status, message: e.message }; }
            const after = await k.read({ key: 'k' });
            ops_.push({ op, commentId, args: [a, b].filter(x => x !== undefined), onReply: withOnReply, before, after, returned: returned === undefined ? null : JSON.parse(JSON.stringify(returned)), error: error ?? null });
        }
    }
    const golden = { now: NOW, selection, image, update, processId, message, create, ops: ops_, items, taskInput };
    fs.writeFileSync(out, JSON.stringify(golden, null, 1) + '\n');
    console.log(`wrote ${out}`);
}
main().catch(e => { console.error(e); process.exit(1); });

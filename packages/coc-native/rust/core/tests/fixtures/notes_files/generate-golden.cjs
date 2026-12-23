#!/usr/bin/env node
/**
 * Records what coc's TypeScript notes folder answered before
 * `coc_native_core::notes_files`, `notes_fs::sorted` and `store::note_chat`
 * replaced it.
 *
 *   NODE_PATH=<repo>/node_modules node generate-golden.cjs golden.json <old server dist>
 *
 * - `tree`: scans and the order the sidebar got.
 * - `paths`: note path normalization and section folders.
 * - `sidecars`: comments files of both versions, read as version 2.
 * - `newComments`: comments made from request bodies.
 * - `files`: comments files and attachments on a real folder tree (POSIX
 *   paths); the base folder is written `<base>`, new ids `<uuid>`.
 * - `bindings`: note chat rows after each store call.
 * - `search`: the subscriptions and index refreshes of the search service,
 *   step by step; each build is instant, each refresh ends at a `finish`.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const [out, serverDir] = process.argv.slice(2);
const old = file => require(path.join(path.resolve(serverDir), 'notes', file));

let seed = 7;
const random = n => Math.floor((seed = (seed * 48271) % 2147483647) / 1024) % n;
const pick = list => list[random(list.length)];
const plain = value => JSON.parse(JSON.stringify(value));

// ── Tree ────────────────────────────────────────────────────────────────────

const NAMES = [
    'a', 'B', 'b', 'A', 'a b', 'a-b', 'a_b', 'ab', 'a.b', 'Zeta', 'zeta', 'éclair', 'eclair', 'Éclair', 'ecliptic',
    'note 2', 'note 10', 'note 1', 'note10', '2024-01-02', '2024-01-10', '10', '9', '笔记', '中文', '日记', '日本語', 'ノート',
    'のーと', '한국어', 'Привет', 'привет', 'Ωmega', 'omega', 'ß', 'ss', 'æ', 'ae', 'ñ', 'n', 'o', 'ø', 'ö', '🙂 mood', '🚀',
    '(draft)', '[x]', '#tag', '@home', '~tmp', '!first', "it's", 'its', '“quoted”', 'co-op', 'coop', 'CO-OP', 'e\u0301clair',
    '…', '—dash', '-dash', '_under', '+1', '$5', '%', '&', 'Istanbul', 'İstanbul', 'ıstanbul', 'Plans', 'plans',
];
const { shapeNotesTree } = old('notes-tree.js');
const { applyOrder } = old('notes-order.js');

function randomLevel(prefix, depth) {
    const names = [...new Set(Array.from({ length: random(9) }, () => pick(NAMES)))];
    const entries = names.map((base, i) => {
        if (depth > 0 && random(3) === 0) {
            const inner = randomLevel(`${prefix}${base}/`, depth - 1);
            return { name: base, path: prefix + base, kind: prefix ? 'section' : 'notebook', children: inner.entries, explicitOrder: inner.explicitOrder };
        }
        const name = `${base}.md`;
        return { name, path: prefix + name, kind: 'page', lastModifiedAt: `2026-01-0${(i % 9) + 1}T00:00:00.000Z` };
    });
    const order = random(2) ? [] : Array.from({ length: random(6) }, () => random(4) ? (entries.length ? pick(entries).name : 'gone') : pick(NAMES));
    return { entries, explicitOrder: order };
}

const page = base => ({ name: `${base}.md`, path: `${base}.md`, kind: 'page', lastModifiedAt: '2026-01-01T00:00:00.000Z' });
const scans = [
    { entries: NAMES.map(page), explicitOrder: [] },
    { entries: NAMES.map(page).reverse(), explicitOrder: ['笔记.md', 'zeta.md', 'nope', 'a.md', 'zeta.md'] },
    ...Array.from({ length: 80 }, () => randomLevel('', 3)),
];
const tree = scans.map(scan => ({ scan, tree: plain(shapeNotesTree(scan, { applyExplicitOrder: true })) }));
const orders = [
    [['alpha', 'beta', 'gamma', 'delta'], []],
    [['alpha', 'beta', 'gamma', 'delta'], ['gamma', 'alpha']],
    [['alpha', 'beta', 'gamma', 'delta'], ['delta']],
    [['alpha', 'beta', 'gamma', 'delta'], ['zzz', 'beta', 'yyy']],
    [['alpha', 'beta'], ['beta', 'alpha', 'beta']],
    [[], ['a']],
].map(([items, order]) => ({ items, order, result: applyOrder(items, x => x, order) }));

// ── Paths ───────────────────────────────────────────────────────────────────

const { normalizeRelativeNotePath, noteSectionPath } = old('note-chat-binding-ops.js');
const paths = [
    'a.md', 'dir/a.md', 'dir\\sub\\a.md', 'dir//sub///a.md', '/abs/a.md', '\\abs\\a.md', '../x.md', 'a/../b.md', './a.md', 'a/./b.md', '',
    '/', 'a/', 'a//', '...', 'a/.../b', ' a / b ', '..a/b..', 'C:/x.md', 'C:\\x.md', '笔记/一.md', 'a/b/c/d.md', '\\', 'a\\..\\b',
].map(input => {
    const normalized = normalizeRelativeNotePath(input);
    return { input, normalized, section: normalized === null ? null : noteSectionPath(normalized) };
});

// ── Comments ────────────────────────────────────────────────────────────────

const { noteCommentsFromSidecar } = old('notes-comments-types.js');
const anchor = { quotedText: 'quoted', prefix: 'be', suffix: 'fore' };
const message = (id, day, extra = {}) => ({ id, content: `text ${id}`, createdAt: `2026-01-${day}T10:00:00.000Z`, ...extra });
const thread = (id, day, comments, extra = {}) => ({ id, status: 'open', createdAt: `2026-01-${day}T09:00:00.000Z`, anchor, comments, ...extra });
const FILES = [
    null, 1, 'text', [], {}, { version: 2 }, { version: 2, comments: 'no' }, { version: '2', comments: [{ id: 'c' }] },
    { version: 2, comments: [{ id: 'c', comment: 'x', extra: { b: 1, a: [1, 'é', null] } }, null, 3] },
    { version: 1, threads: 'no' }, { version: 1, threads: null }, { threads: {} }, { version: 1, comments: [{ id: 'x' }] },
    { version: 1, threads: { a: thread('a', '05', [message('m1', '05')]) } },
    { version: 1, threads: { late: thread('late', '09', [message('m1', '09')]), early: thread('early', '02', [message('m2', '03'), message('m3', '02')]) } },
    { version: 1, threads: { 10: thread('ten', '05', []), 2: thread('two', '05', []), b: thread('b', '05', []) } },
    { version: 1, threads: [thread('x', '02', [message('m', '02')]), null, { id: 5 }, 'no', thread('y', '01', undefined)] },
    { version: 1, threads: { r: thread('r', '01', [message('1', '01', { updatedAt: '2026-02-01T00:00:00.000Z' }), message('2', '02', { updatedAt: '2026-01-20T00:00:00.000Z' }), message('3', '03')], { status: 'resolved', resolvedAt: '2026-01-30T00:00:00.000Z' }) } },
    { version: 1, threads: { r: thread('r', '01', [message('1', '01'), message('2', '02', { updatedAt: '' })], { status: 'closed', resolvedAt: '' }) } },
    { version: 1, threads: { n: { id: 'n', createdAt: '2026-01-01T00:00:00.000Z', comments: [{ id: 'm' }, { id: 'k', content: null, createdAt: '2026-01-01T00:00:00.000Z' }] } } },
    { version: 1, threads: { n: thread('n', '01', [message('1', '01', { content: '', updatedAt: null })], { anchor: null }) } },
    { version: 1, threads: { n: thread('n', '01', [message('1', '01'), message('2', '01'), message('3', '01')], { anchor: { quotedText: null, prefix: 'p' }, resolvedAt: null }) } },
];
const sidecars = FILES.map(file => ({ file, comments: plain(noteCommentsFromSidecar(plain(file))) }));

// ── Files ───────────────────────────────────────────────────────────────────

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'notes-files-golden-')));
const LAYOUT = {
    dirs: ['data/repos/ws/notes/sub', 'repo/docs/notes/sub', 'repo/src', 'outside', 'home/.copilot/s', 'data/repos/other'],
    files: {
        'repo/docs/notes/.images/seen.png': 'png', 'data/repos/ws/notes/.attachments/a.png': 'png', 'data/repos/ws/notes/broken.md.comments.json': '{ nope',
        'data/repos/ws/notes/old.md.comments.json': JSON.stringify(FILES[14]), 'outside/secret.md': 'secret',
    },
    links: { 'repo/docs/notes/out': 'outside', 'repo/linked/.images': 'outside', 'data/repos/ws/notes/dirlink': 'outside' },
};
for (const dir of LAYOUT.dirs) fs.mkdirSync(path.join(base, dir), { recursive: true });
for (const [name, text] of Object.entries(LAYOUT.files)) {
    fs.mkdirSync(path.dirname(path.join(base, name)), { recursive: true });
    fs.writeFileSync(path.join(base, name), text);
}
for (const [link, target] of Object.entries(LAYOUT.links)) {
    fs.mkdirSync(path.dirname(path.join(base, link)), { recursive: true });
    fs.symlinkSync(path.join(base, target), path.join(base, link));
}
process.env.HOME = path.join(base, 'home');
const dataDir = path.join(base, 'data');
const hide = text => String(text).split(base).join('<base>').replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, '<uuid>');
const show = value => JSON.parse(hide(JSON.stringify(value)));

const { writeRepoPreferences } = require(path.join(path.resolve(serverDir), 'preferences-handler.js'));
const ADDITIONAL = ['docs/notes', 'linked', 'missing'];
writeRepoPreferences(dataDir, 'ws', { additionalNotesRoots: ADDITIONAL });
const workspaces = [{ id: 'ws', name: 'ws', rootPath: path.join(base, 'repo') }];
const store = { getWorkspaces: async () => workspaces };

// The last step of `/api/raw` streams the file; record the path instead.
let served = null;
require(path.join(path.resolve(serverDir), 'shared', 'router.js')).serveStaticFile = file => { served = file; return true; };

const { createNoteCommentKind } = old('notes-comments-handler.js');
const { saveNoteAttachment, registerNotesImageRoutes } = old('notes-image-handler.js');
const kind = createNoteCommentKind(dataDir, store);
const rawRoutes = [];
registerNotesImageRoutes(rawRoutes, store, dataDir);

const outcome = async work => {
    try {
        return { value: show((await work()) ?? null) };
    } catch (e) {
        const status = e.statusCode ?? e.status;
        return status === undefined ? { failed: hide(e.message) } : { error: hide(e.message), statusCode: status };
    }
};
const allFiles = () => {
    const found = {};
    const walk = dir => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, e.name);
            if (e.isDirectory()) walk(full);
            else if (!e.isSymbolicLink()) found[hide(full)] = fs.readFileSync(full, 'utf8');
        }
    };
    walk(base);
    return found;
};
/** The one file a write added or changed. */
const changedFile = async work => {
    const before = allFiles();
    const result = await outcome(work);
    const after = allFiles();
    const written = Object.entries(after).filter(([name, text]) => before[name] !== text).map(([name, text]) => ({ name, text }));
    return { ...result, written };
};

const ROOTS = [undefined, '', 'default', 'docs/notes', 'docs\\notes/', 'linked', 'missing', 'nope'];
const NOTE_PATHS = [
    'page.md', 'sub/page.md', '../notes/page.md', '../../../../outside/x.md', '../tasks/t.md', '<base>/data/repos/ws/tasks/t.md',
    '<base>/data/repos/other/t.md', '<base>/home/.copilot/s/h.md', '<base>/repo/src/design.md', '<base>/repo/docs/notes/page.md',
    '<base>/outside/x.md', '<base>/repo', '/', 'out/x.md', 'sub', 'dirlink/x.md', '笔记.md', '<base>/repo/../repo/src/./a.md', 'broken.md', 'old.md',
];
const RAW_PATHS = [
    '.attachments/a.png', '.attachments/none.png', '.attachments', 'page.md', '../x.png', '.attachments/../page.md', '.images/seen.png',
    '.images/../.images/seen.png', '.images', '.images/', '.images/../../secret', '<base>/data/repos/ws/notes/.attachments/a.png',
    '<base>/repo/docs/notes/.images/seen.png', '.images/sub/x.png', 'out/secret.md', '.attachmentsx/a.png', '\\.attachments\\a.png',
];

/** Ask `/api/raw` for an attachment: the file it would serve, or its error. */
async function rawFile(root, requested) {
    const query = new URLSearchParams({ root: 'notes', id: 'ws', path: requested });
    if (root !== undefined) query.set('name', root);
    let status = 0;
    let body = '';
    served = null;
    const res = { headersSent: false, setHeader() {}, writeHead(code) { status = code; return this; }, end(chunk) { body += chunk ?? ''; } };
    await rawRoutes[0].handler({ url: `/api/raw?${query}`, method: 'GET', headers: {} }, res);
    return served === null ? { error: hide(JSON.parse(body).error), statusCode: status } : { value: hide(served) };
}

async function recordFiles() {
    const real = p => p.split('<base>').join(base);
    const records = [];
    const COMMENT = { id: 'c1', comment: 'hi', nested: { z: 1, a: ['é', '\u2028', 1.5] }, empty: {}, none: [] };
    for (const root of ROOTS) {
        for (const notePath of NOTE_PATHS) {
            const target = { wsId: 'ws', key: real(notePath), query: new URLSearchParams(root === undefined ? {} : { root }) };
            records.push({ call: 'read', root, path: notePath, result: await outcome(() => kind.read(target)) });
            if (notePath === 'broken.md' || notePath === 'old.md') continue;
            records.push({ call: 'write', root, path: notePath, result: await changedFile(() => kind.write(target, [COMMENT])) });
            records.push({ call: 'read', root, path: notePath, result: await outcome(() => kind.read(target)) });
        }
        for (const [name, size] of [
            ['a.png', 3], ['B.JPEG', 3], ['x.pdf', 3], ['noext', 3], ['.png', 3], ['a.txt', 3], ['a.exe.PNG', 3], ['', 3], ['dir/a.webp', 3], ['a.', 3], ['a.Svg', 0],
        ]) {
            records.push({ call: 'save', root, name, size, result: await changedFile(() => saveNoteAttachment(dataDir, workspaces[0], root, name, Buffer.alloc(size, 120))) });
        }
        for (const requested of RAW_PATHS) {
            records.push({ call: 'raw', root, path: requested, result: await rawFile(root, real(requested)) });
        }
    }
    const MIB = 1024 * 1024;
    for (const [name, size] of [['a.png', 10 * MIB + 1], ['a.png', 11.5 * MIB], ['a.pdf', 11 * MIB], ['a.pdf', 50 * MIB + 1], ['a.txt', 60 * MIB]]) {
        const result = await outcome(() => saveNoteAttachment(dataDir, workspaces[0], 'nope', name, Buffer.alloc(size)));
        records.push({ call: 'check', name, size, result });
    }
    return records;
}

const BODIES = [
    {}, { anchor }, { anchor, comment: '' }, { anchor, comment: ' \n\u3000' }, { anchor, comment: ' keep me ' }, { anchor, comment: 5 },
    { comment: 'x' }, { anchor: null, comment: 'x' }, { anchor: 'x', comment: 'x' }, { anchor: { quotedText: 'q', prefix: 'p' }, comment: 'x' },
    { anchor: { ...anchor, prefix: 1 }, comment: 'x' }, { anchor: { ...anchor, extra: 1 }, comment: 'é🙂', id: 'mine', status: 'resolved' },
    { anchor: { quotedText: '', prefix: '', suffix: '' }, comment: 'x' }, { anchor: [], comment: 'x' },
];
async function recordNewComments() {
    const records = [];
    for (const body of BODIES) {
        const made = await kind.create('ws', 'fresh.md', new URLSearchParams(), plain(body));
        const comment = made.comment ? { ...made.comment, id: '<uuid>', createdAt: '<now>', updatedAt: '<now>' } : undefined;
        records.push({ body, result: comment ?? { error: made.error } });
    }
    return records;
}

// ── Chat bindings ───────────────────────────────────────────────────────────

function recordBindings() {
    const { NativeDatabase } = require('@plusplusoneplusplus/coc-native');
    const { NoteChatBindingStore } = old('note-chat-binding-store.js');
    const PATHS = ['a.md', 'A.md', 'old', 'Old', 'old/a.md', 'Old/a.md', 'old/sub', 'old/sub/b.md', 'new', 'new/a.md', 'new/sub/b.md', 'oldfolder/x.md', 'a_b/x.md', 'aXb/x.md', '100%/x.md', '100XX/x.md', 'back\\slash/x.md', '笔记/一.md', '笔记', 'old/new/a.md'];
    const FOLDERS = ['old', 'old/', 'Old', 'new', 'new/', 'a_b', '100%', 'back\\slash', '笔记', 'old/sub', '', '/', 'none'];
    const RealDate = Date;
    let clock = 0;
    global.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [RealDate.UTC(2026, 0, 1) + clock * 1000])); } };
    const scripts = [];
    for (let s = 0; s < 30; s++) {
        const db = new NativeDatabase(':memory:');
        db.exec('CREATE TABLE note_chat_bindings (workspace_id TEXT NOT NULL, note_path TEXT NOT NULL, task_id TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (workspace_id, note_path))');
        const bindings = new NoteChatBindingStore(db);
        const steps = [];
        const step = (call, ...args) => {
            clock++;
            const now = new Date().toISOString();
            const result = bindings[call](...args);
            steps.push({ call, args, now, result: result ?? null });
        };
        for (const p of PATHS) if (random(3)) step('bind', 'ws', p, `t${random(6)}`);
        step('bind', 'other', 'old/a.md', 'other-task');
        for (let i = 0; i < 8; i++) {
            const call = pick(['get', 'unbind', 'unbindByTask', 'renamePath', 'renamePrefix', 'renamePrefix', 'renamePrefix', 'deletePrefix', 'deletePrefix']);
            if (call === 'unbindByTask') step(call, 'ws', `t${random(6)}`);
            else if (call === 'renamePath') step(call, 'ws', pick(PATHS), pick(PATHS));
            else if (call === 'renamePrefix') step(call, 'ws', pick(FOLDERS), pick(FOLDERS));
            else if (call === 'deletePrefix') step(call, 'ws', pick(FOLDERS));
            else step(call, 'ws', pick(PATHS));
            step('list', 'ws');
        }
        step('list', 'other');
        scripts.push(steps);
        db.close();
    }
    global.Date = RealDate;
    return scripts;
}

// ── Search ──────────────────────────────────────────────────────────────────

async function recordSearch() {
    const { NotesSearchService } = old('notes-search-service.js');
    const settle = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); };
    const WATCHED = ['a.md', 'b.md', 'sub/c.md', 'sub\\c.md', './a.md', 'sub//c.md', 'folder', 'x.txt', '', '.', '../a.md', 'a/../b.md', '/abs.md', 'C:\\x.md', 'C:x.md', 'x.MD', '.md', 'nul\0.md', '..md', 'a/..b/c.md'];
    const BATCHES = [[], ['a.md'], ['a.md', 'b.md', 'a.md'], ['sub\\c.md', './sub//c.md'], ['folder'], ['a.md', 'x.txt', 'b.md']];
    const scripts = [];
    for (let s = 0; s < 200; s++) {
        const trace = [], watches = new Map(), running = new Map();
        let nextWatch = 1, failWatch = false;
        const watchService = {
            subscribe(options, onBatch) {
                if (failWatch) throw new Error('watch failed');
                watches.set(nextWatch, { root: options.root, onBatch });
                trace.push(['watch', nextWatch, options.workspaceId, options.root]);
                return nextWatch++;
            },
            unsubscribe(id) { trace.push(['unwatch', id]); },
        };
        const service = new NotesSearchService({
            watchService, logger: { error() {}, warn() {} },
            nativeAddon: {
                buildNotesIndex: async () => {
                    const id = nextWatch - 1;
                    const refresh = files => new Promise((resolve, reject) => { trace.push(['refresh', id, files]); running.set(id, { resolve, reject }); });
                    return { search: async () => ({ results: [], truncated: false }), refresh: () => refresh(null), refreshChanged: files => refresh([...files]) };
                },
            },
        });
        const WS = ['w1', 'w2'], IDS = ['default', 'docs', 'task:1'];
        const open = (ws, id, moved) => ({ workspaceId: ws, rootId: id, absolutePath: moved ? '/roots/moved' : `/roots/${id.replace(':', '-')}/`, isDefault: id === 'default', isTaskDerived: id === 'task:1' });
        const steps = [];
        for (let i = 0; i < 24; i++) {
            const roll = i < 2 ? 0 : random(20);
            let step;
            if (roll < 4) step = { op: 'search', scope: open(pick(WS), pick(IDS), random(6) === 0), failWatch: random(8) === 0 };
            else if (roll < 11 && nextWatch > 1) step = { op: 'changed', watch: 1 + random(nextWatch - 1), paths: random(12) === 0 ? { count: 1000 + random(50) } : random(2) ? pick(BATCHES) : Array.from({ length: 1 + random(3) }, () => pick(WATCHED)), rescan: random(10) === 0 };
            else if (roll < 15 && running.size) step = { op: 'finish', watch: pick([...running.keys()]), failed: random(3) === 0 };
            else if (roll === 15) step = { op: 'evictRoot', ws: pick(WS), root: pick(IDS) };
            else if (roll === 16) step = { op: 'evictWorkspace', ws: pick(WS) };
            else if (roll === 17) step = { op: 'activateWorkspace', ws: pick(WS) };
            else if (roll === 18) step = { op: pick(['reconcileWorkspaceRoots', 'reconcileConfiguredRoots']), ws: pick(WS), roots: IDS.filter(() => random(2)) };
            else if (roll === 19 && i > 18) step = { op: 'dispose' };
            else step = { op: 'has', ws: pick(WS), root: pick(IDS) };
            trace.length = 0;
            let result = null;
            switch (step.op) {
                case 'search':
                    failWatch = step.failWatch;
                    result = await service.search(step.scope, 'q').then(() => null, e => e.message);
                    failWatch = false;
                    break;
                case 'changed': {
                    const files = Array.isArray(step.paths) ? step.paths : Array.from({ length: step.paths.count }, (_, n) => `${n}.md`);
                    watches.get(step.watch).onBatch({ subscriptionId: step.watch, paths: files, rescan: step.rescan });
                    break;
                }
                case 'finish': {
                    const { resolve, reject } = running.get(step.watch);
                    running.delete(step.watch);
                    if (step.failed) reject(new Error('refresh failed')); else resolve();
                    break;
                }
                case 'evictRoot': service.evictRoot(step.ws, step.root); break;
                case 'evictWorkspace': service.evictWorkspace(step.ws); break;
                case 'activateWorkspace': service.activateWorkspace(step.ws); break;
                case 'reconcileWorkspaceRoots': service.reconcileWorkspaceRoots(step.ws, step.roots); break;
                case 'reconcileConfiguredRoots': service.reconcileConfiguredRoots(step.ws, step.roots); break;
                case 'dispose': service.dispose(); break;
                case 'has': result = service.hasScope(step.ws, step.root); break;
            }
            await settle();
            const seen = trace.map(t => t[0] === 'refresh' && t[2]?.length > 900 ? ['refresh', t[1], { count: t[2].length }] : t);
            steps.push({ ...step, result, trace: plain(seen) });
        }
        scripts.push(steps);
    }
    return scripts;
}

(async () => {
    const golden = {
        tree, orders, paths, sidecars, layout: LAYOUT, additionalRoots: ADDITIONAL,
        newComments: await recordNewComments(), files: await recordFiles(), bindings: recordBindings(), search: await recordSearch(),
    };
    fs.rmSync(base, { recursive: true, force: true });
    fs.writeFileSync(out, `${JSON.stringify(golden)}\n`);
    process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });

#!/usr/bin/env node
/**
 * Records what coc's TypeScript tasks folder answered before
 * `coc_native_core::task_files` replaced it.
 *
 *   NODE_PATH=<repo>/node_modules node generate-golden.cjs golden.json <old server dist>
 *
 * - `files`, `links`: the folder every case starts from; `links` are made for
 *   `unix` cases only.
 * - `ops`: task file operations, each on a fresh copy: the answer or error,
 *   and what changed on disk.
 * - `previews`: file preview calls on an unchanged copy.
 * - `requested`, `candidates`: path resolution for both `path` flavours.
 *
 * The base folder is written `<base>`, a collision's timestamp `<now>`.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const [out, serverDir] = process.argv.slice(2);
// Outside the temp folder, which the old code trusts for reads.
const base = fs.realpathSync(fs.mkdtempSync('/var/tmp/task-files-golden-'));
const at = p => path.join(base, ...p.split('/'));
process.env.HOME = at('home');
process.env.TMPDIR = at('tmp');
const old = file => require(path.join(path.resolve(serverDir), file));

const members = old('workspaces/repo-group-workspace.js');
const sandboxes = old('sandboxes/sandbox-repo-ids.js');
const { createTasksFileOps, TaskConflictError } = old('tasks/tasks-file-ops.js');
const { createFilePreviewOps } = old('tasks/file-preview-ops.js');
const { resolveRequestedFilePath, resolveRepoGroupRelativeFileTargets } = old('tasks/tasks-handler-utils.js');

const MTIME = 1767225600000;
const T = 'data/repos/ws-a/tasks/';
const FILES = {
    'data/repos/ws-a/tasks-settings.json': JSON.stringify({ folderPaths: ['.github/tasks', '<base>/extra', 'gone'] }),
    [`${T}one.md`]: '---\nstatus: pending\n---\n\n# One\n',
    [`${T}plain.md`]: '# No frontmatter\n',
    [`${T}nostatus.md`]: '---\ntitle: x\n---\nbody\n---\nstatus: no\n',
    [`${T}odd.md`]: '---\ntitle: x\nstatus:\n  done\nother: 1\n---\nbody',
    [`${T}empty-fm.md`]: '---\n\n---\nbody',
    [`${T}crlf.md`]: '---\r\nstatus: done\r\n---\r\nbody',
    [`${T}group.plan.md`]: 'plan',
    [`${T}group.spec.md`]: 'spec',
    [`${T}group.test.v2.md`]: 'v2',
    [`${T}other.plan.md`]: 'other',
    [`${T}noext`]: 'no extension',
    [`${T}.hidden.md`]: 'hidden',
    [`${T}README.md`]: 'readme',
    [`${T}feature/a.md`]: 'a',
    [`${T}feature/deep/b.md`]: 'b',
    [`${T}feature/one.md`]: 'taken',
    [`${T}archive/old.md`]: 'old',
    [`${T}archive/one.md`]: 'archived one',
    [`${T}archive/feature/c.md`]: 'c',
    'repo/README.md': 'repo readme',
    'repo/docs/Guide.MD': 'guide',
    'repo/src/index.ts': 'let a = 1;\nlet b = 2;\n',
    'repo/src/blank.txt': '',
    'repo/src/newline.txt': '\n',
    'repo/src/data.zip': 'zip',
    'repo/src/.gitignore': 'x',
    'repo/src/Makefile': 'all:\n\techo',
    'repo/src/crlf.txt': 'a\r\nb\r\n\r\n',
    'repo/many.txt': Array.from({ length: 620 }, (_, i) => `line ${i}`).join('\n'),
    'repo/pic.PNG': 'png',
    'repo/page.html': '<p>hi</p>',
    'repo/page.HTM': '<p>hi</p>',
    'repo/.github/tasks/gh.md': 'gh',
    'repo/.github/tasks/one.md': 'gh one',
    'repo/.github/tasks/archive/gone.md': 'gone',
    ...Object.fromEntries(['b.ts', 'B.md', 'a.ts', 'é.ts', '10.ts', '9.ts', 'z/x', 'Dir/x', ...Array.from({ length: 30 }, (_, i) => `f${i}.ts`)].map(n => [`repo/listing/${n}`, 'x'])),
    'extra/e.md': 'extra',
    'extra/sub/f.md': 'f',
    'data/repos/ws-b/tasks/b.md': 'b',
    'data/repos/ws-a/outputs/report.html': '<p>out</p>',
    'data/state.json': '{}',
    'repo-b/.vscode/tasks/v.md': 'v',
    'repo-b/src/index.ts': 'b index',
    'repo-b/only-b.ts': 'only b',
    'repo-b/nested/inner.ts': 'inner',
    'box/first/src/x.ts': 'first x',
    'box/second/src/x.ts': 'second x',
    'box/second/y.ts': 'second y',
    'box/root.ts': 'box root',
    'home/.copilot/log.md': 'log',
    'home/.codex/c.html': 'codex',
    'home/.claude/c.html': 'claude',
    'home/private.md': 'private',
    'tmp/out.txt': 'tool output',
    'outside/secret.md': 'secret',
    'outside/page.html': 'secret',
};
const LINKS = {
    'repo/escape.md': '../outside/secret.md',
    'repo/escape.html': '../outside/page.html',
    'repo/inside.ts': 'src/index.ts',
    'repo/linked': 'src',
    'repo/dangling.ts': 'nowhere.ts',
    'repo/as-text.html': 'src/index.ts',
    [`${T}linkdir`]: 'feature',
};
const WORKSPACES = {
    'ws-a': { rootPath: 'repo' },
    'ws-b': { rootPath: 'repo-b' },
    'ws-new': { rootPath: 'outside' },
    'group-p': { rootPath: 'data/projects/p', members: [['ws-a', 'repo'], ['ws-b', 'repo-b'], ['ws-n', 'repo-b/nested']] },
    'group-none': { rootPath: 'data/projects/none', members: [] },
    'sandbox-1': { rootPath: 'box', checkouts: ['box/first', 'box/second'] },
};
const lookup = id => WORKSPACES[id];
members.resolveRepoGroupMembers = async (_dataDir, _store, id) =>
    (lookup(id).members ?? []).map(([workspaceId, root]) => ({ workspaceId, rootPath: at(root), stale: false }));
sandboxes.sandboxCheckoutRoots = (_store, id) => (lookup(id)?.checkouts ?? []).map(at);

const store = { getWorkspaces: async () => Object.entries(WORKSPACES).map(([id, w]) => ({ id, name: id, rootPath: at(w.rootPath) })) };
const ops = createTasksFileOps({ store, dataDir: at('data') });
const previews = createFilePreviewOps(store, at('data'));

const real = text => text.split('<base>').join(base);
const scrub = text => text.split(base).join('<base>').replace(/-\d{13}(?=[./'"]|$)/g, '-<now>');

function seed(links) {
    for (const name of fs.readdirSync(base)) {fs.rmSync(path.join(base, name), { recursive: true, force: true });}
    for (const [file, text] of Object.entries(FILES)) {
        fs.mkdirSync(path.dirname(at(file)), { recursive: true });
        fs.writeFileSync(at(file), real(text));
        fs.utimesSync(at(file), MTIME / 1000, MTIME / 1000);
    }
    if (links) {for (const [file, to] of Object.entries(LINKS)) {fs.symlinkSync(to, at(file));}}
}

function snapshot(dir = base, into = {}) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        const name = scrub(full).slice('<base>/'.length);
        if (e.isDirectory()) {into[`${name}/`] = ''; snapshot(full, into);}
        else {into[name] = e.isSymbolicLink() ? `-> ${fs.readlinkSync(full)}` : scrub(fs.readFileSync(full, 'utf8'));}
    }
    return into;
}

function changes(before, after) {
    const changed = {};
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
        if (before[key] !== after[key]) {changed[key] = after[key] ?? null;}
    }
    return changed;
}

/** A tree without what `forge_tasks/golden.json` already pins. */
const shape = f => ({
    name: f.name.replace(path.basename(base), '<base>'), folderPath: f.folderPath, relativePath: f.relativePath, isArchived: f.isArchived, taskRootPath: f.taskRootPath ?? null,
    files: [...f.singleDocuments, ...f.documentGroups.flatMap(g => g.documents), ...(f.contextDocuments ?? [])].map(d => {
        if (d.taskRootPath !== f.taskRootPath) {throw new Error('a document has another root than its folder');}
        return d.fileName;
    }),
    children: f.children.map(shape),
});

const plain = value => JSON.parse(scrub(JSON.stringify(value ?? null)));
async function answer(work) {
    try {
        return { value: await work() };
    } catch (err) {
        const status = err.statusCode ?? err.status;
        return status === undefined
            ? { failed: scrub(err.message) }
            : { error: scrub(err.message), status, ...(err instanceof TaskConflictError ? { mtime: err.currentMtime, content: err.currentContent } : {}) };
    }
}

const U = true;
const OPS = [
    ['tree', ['ws-a']], ['tree', ['ws-a'], U], ['tree', ['ws-b']], ['tree', ['ws-new']],
    ['tree', ['ws-b'], false, { 'data/repos/ws-b/tasks-settings.json': '{"folderPaths":["gone"]}' }],
    ['tree', ['ws-new'], false, { 'data/repos/ws-new/tasks-settings.json': '{"folderPaths":["gone"]}' }],
    ['tree', ['ws-b'], false, { 'data/repos/ws-b/tasks-settings.json': '{"folderPaths":[]}' }],
    ...['', '<base>/extra', '<base>/extra/', '<base>/repo/.github/tasks', '.github/tasks', '<base>/repo'].map(root => ['rootPath', ['ws-a', root]]),
    ...[
        ['one.md', ''], ['./feature/../one.md', ''], ['', ''], ['nope.md', ''], ['feature', ''], ['noext', ''], ['../../../../repo/README.md', ''],
        ['<base>/repo/docs/Guide.MD', ''], ['<base>/repo/src/index.ts', ''], ['gh.md', '.github/tasks'], ['gh.md', '<base>/repo/.github/tasks'],
        ['e.md', '<base>/extra'], ['../extra/e.md', '<base>/repo'], ['secret.md', '<base>/outside'], ['<base>/outside/secret.md', ''],
        ['<base>/home/.copilot/log.md', ''], ['<base>/home/private.md', ''], ['<base>/tmp/out.txt', ''], ['<base>/data/state.json', ''],
        ['src/index.ts', 'src/..'],
    ].map(([p, root]) => ['read', ['ws-a', p, root]]),
    ['read', ['ws-a', 'one.md/x', ''], U],
    ['read', ['ws-a', 'big.md', ''], false, { [`${T}big.md`]: { repeat: 4 * 1024 * 1024 + 1 } }],
    ...[
        ['one.md', 'new\n', undefined, ''], ['one.md', 'new', MTIME, ''], ['one.md', 'new', MTIME + 0.4, ''], ['one.md', 'new', MTIME + 1, ''],
        ['', 'x', undefined, ''], ['nope.md', 'x', undefined, ''], ['feature', 'x', undefined, ''], ['gh.md', 'x', undefined, ''],
        ['one.md', 'x', undefined, '<base>/repo/.github/tasks'], ['nope.md', 'x', undefined, '<base>/repo/.github/tasks'],
        ['one.md', 'x', undefined, '<base>/elsewhere'], ['e.md', 'x', undefined, '<base>/extra'], ['README.md', 'x', undefined, ''],
        ['docs/Guide.MD', 'x', undefined, ''], ['<base>/repo/README.md', 'x', undefined, ''], ['src/index.ts', 'x', undefined, ''],
        ['<base>/outside/secret.md', 'x', undefined, ''], ['../../../../outside/secret.md', 'x', undefined, '<base>/extra'],
    ].map(([p, content, mtime, root]) => ['write', ['ws-a', p, content, mtime ?? null, root]]),
    ...[['', 'New'], ['feature', ' Trimmed '], ['', '  '], ['..', 'x'], ['', '../x'], ['', 'a/b'], ['', 'feature'], ['', '..'], ['missing/deep', 'x'], ['', 'noext']]
        .map(args => ['createFolder', ['ws-a', ...args]]),
    ['createFolder', ['ws-new', '', 'first']], ['createFolder', ['ws-a', 'noext', 'x'], U],
    ...[
        ['', 'New'], ['feature', ' New '], ['', 'one'], ['', 'New', 'plan'], ['', 'New', ''], ['', ' '], ['../..', 'x'], ['', '../x'],
        ['missing/deep', 'x'], ['', 'no/folder'], ['', 'feature/ok'],
    ].map(args => ['createTask', ['ws-a', ...args]]),
    ['createTask', ['ws-a', '', 'a "b" $1'], U],
    ['createTask', ['ws-a', 'noext', 'x'], U],
    ...[
        ['one.md', 'uno'], ['one.md', ' plain '], ['one.md', ''], ['one.md', ' '], ['one.md', 'a/b'], ['one.md', 'a:b'], ['one.md', '..'], ['', 'x'], ['nope.md', 'x'],
        ['group.plan.md', 'team'], ['group.test.v2.md', 'team'], ['group.plan.md', 'other'], ['group.plan.md', 'gro'], ['group.plan.md', 'a.b'], ['.hidden.md', 'shown'],
        ['noext', 'named'], ['feature', 'feat'], ['feature', 'archive'], ['feature/a.md', 'z'], ['feature/a.md', 'one'], ['../../../../repo/README.md', 'x'],
        ['<base>/repo/README.md', 'READ'], ['<base>/repo/docs/Guide.MD', 'G'], ['<base>/repo/src/index.ts', 'x'], ['<base>/outside/secret.md', 'x'],
    ].map(args => ['rename', ['ws-a', ...args]]),
    ['rename', ['ws-a', 'one.md', 'say "hi"']], ['rename', ['ws-a', 'one.md/x', 'y'], U],
    ...['one.md', 'plain.md', 'nostatus.md', 'odd.md', 'empty-fm.md', 'crlf.md', 'noext', 'feature', 'nope.md', '', '<base>/repo/README.md', '<base>/outside/secret.md']
        .map(p => ['setStatus', ['ws-a', p, 'in-progress']]),
    ['setStatus', ['ws-a', 'one.md', 'started']], ['setStatus', ['ws-a', 'one.md', '']],
    ...[['one.md', ''], ['feature', ''], ['', ''], ['nope.md', ''], ['../tasks-settings.json', ''], ['e.md', '<base>/extra'], ['e.md', '<base>/repo'], ['<base>/repo/README.md', '']]
        .map(args => ['remove', ['ws-a', ...args]]),
    ['remove', ['ws-a', 'linkdir', ''], U], ['remove', ['ws-a', 'one.md/x', ''], U],
    ...[
        ['one.md', 'archive/feature'], ['one.md', 'feature'], ['one.md', ''], ['feature/a.md', ''], ['feature', 'archive'], ['feature', 'feature/deep'], ['feature', 'feature'],
        ['feature/deep', ''], ['', 'feature'], ['nope.md', 'feature'], ['one.md', 'nope'], ['one.md', 'plain.md'], ['../x', ''], ['one.md', '../x'],
        ['one.md', '', 'ws-b'], ['one.md', 'nope', 'ws-b'], ['one.md', '', 'ws-new'], ['one.md', 'sub', 'ws-new'], ['feature', '', 'ws-b'], ['feature/a.md', '', 'ws-a'],
    ].map(args => ['move', ['ws-a', ...args]]),
    ['move', ['ws-b', 'b.md', 'archive', 'ws-a']], ['move', ['ws-a', 'one.md', 'noext/x'], U],
    ...[
        ['plain.md', true, ''], ['one.md', true, ''], ['feature/a.md', true, ''], ['feature', true, ''], ['nope.md', true, ''], ['', true, ''], ['../x', true, ''],
        ['e.md', true, '<base>/extra'], ['e.md', true, '<base>/repo'], ['archive/old.md', false, ''], ['archive/one.md', false, ''], ['archive/feature/c.md', false, ''],
        ['archive/feature', false, ''], ['one.md', false, ''], ['archive/gone.md', false, '<base>/repo/.github/tasks'],
    ].map(args => ['archive', ['ws-a', ...args]]),
    ['archive', ['ws-a', '.', true, ''], U],
    ...['ws-a', 'ws-b', 'ws-new'].map(ws => ['settings', [ws]]),
    ...['{"folderPaths":[]}', '{"folderPaths":["a",1]}', '{"folderPaths":"a"}', '{}', 'null', '[]', '{oops', '\ufeff{"folderPaths":["a"]}']
        .map(text => ['settings', ['ws-b'], false, { 'data/repos/ws-b/tasks-settings.json': text }]),
    ...[[], ['docs', '<base>/repo/new'], ['..'], ['<base>/outside'], ['<base>/tmp/x', '<base>/data/x', '<base>/home/.copilot'], ['docs', ' '], ['é "q" \\ \u0001 \u2028']]
        .map(list => ['setFolderPaths', ['ws-a', list]]),
    ['setFolderPaths', ['ws-new', ['x']]],
];

const PATHS = [
    'src/index.ts', 'src/blank.txt', 'src/newline.txt', 'src/data.zip', 'src/.gitignore', 'src/Makefile', 'src/crlf.txt', 'pic.PNG', 'page.html', 'src', 'src/', 'listing', '.', '', 'a\0b',
    'nope.ts', '../repo/README.md', '../outside/secret.md', '<base>/repo/src/index.ts', '<base>/repo-b/src/index.ts', '<base>/outside/secret.md', '<base>/tmp/out.txt',
    '<base>/home/.copilot/log.md', '<base>/home/private.md', '<base>/data/state.json', `<base>/${T}one.md`, '<base>/repo',
];
const LINKED = ['escape.md', 'inside.ts', 'linked', 'linked/index.ts', 'dangling.ts', 'src/index.ts/x'];
const HTML = [
    'page.html', 'page.HTM', './page.html?x=1#y', 'page.html#a', 'src/index.ts', 'nope.html', '../outside/page.html', '<base>/outside/page.html', '<base>/home/.codex/c.html',
    '<base>/home/.claude/c.html', '<base>/data/repos/ws-a/outputs/report.html', '<base>/data/x.html', '',
];
const PREVIEWS = [
    ...PATHS.map(p => ['preview', ['ws-a', p]]), ...PATHS.map(p => ['resolve', ['ws-a', p]]), ...PATHS.map(p => ['target', ['ws-a', p]]),
    ...[0, 1, 2, 3, 500, 501, 619, 620, 1e9, -1, 1.5].map(n => ['preview', ['ws-a', 'many.txt', n]]),
    ...[0, 1].flatMap(n => ['src/index.ts', 'src/blank.txt', 'src/newline.txt', 'src/crlf.txt', 'listing'].map(p => ['preview', ['ws-a', p, n]])),
    ...['src/index.ts', 'only-b.ts', 'inner.ts', 'nested/inner.ts', 'nope.ts', '../repo-b/only-b.ts', '../outside/secret.md', '<base>/repo-b/nested/inner.ts', '<base>/repo-b/only-b.ts', '<base>/outside/secret.md', '<base>/tmp/out.txt']
        .map(p => ['target', ['group-p', p]]),
    ...['x.ts', '../../../repo/README.md', '<base>/repo/README.md'].map(p => ['target', ['group-none', p]]),
    ...['src/x.ts', 'y.ts', 'root.ts', 'first/src/x.ts', 'nope.ts', '../outside/secret.md', '<base>/box/second/y.ts'].map(p => ['target', ['sandbox-1', p]]),
    ...HTML.map(p => ['resolveHtml', ['ws-a', p]]),
    ...LINKED.flatMap(p => [['preview', ['ws-a', p], U], ['resolve', ['ws-a', p], U]]),
    ...['escape.html', 'as-text.html'].map(p => ['resolveHtml', ['ws-a', p], U]),
    ['preview', ['ws-a', 'huge.png'], false, { 'repo/huge.png': { repeat: 2 * 1024 * 1024 + 1 } }],
    ['preview', ['ws-a', 'huge.txt'], false, { 'repo/huge.txt': { repeat: 16 * 1024 * 1024 + 1 } }],
];

function add(extra) {
    for (const [file, text] of Object.entries(extra ?? {})) {
        fs.mkdirSync(path.dirname(at(file)), { recursive: true });
        fs.writeFileSync(at(file), typeof text === 'string' ? text : 'x'.repeat(text.repeat));
    }
}

const SHARE = '\\\\wsl$\\Ubuntu\\home\\dev';
const requested = [
    ['src/foo.ts', '/tmp/proj', false], ['/tmp/proj/src/foo.ts', '/tmp/proj', false], ['/etc/passwd', '/tmp/proj', false], ['../x', '/tmp/proj', false],
    ['python/main.py', `${SHARE}\\proj`, true], ['/home/dev/proj/a.py', `${SHARE}\\proj`, true], ['//wsl$/Ubuntu/home/dev/proj/a.py', `${SHARE}\\proj`, true],
    ['/home/../etc/passwd', `${SHARE}\\proj`, true], ['/home/dev/a.py', `${SHARE}\\proj`, false], ['/x/y', 'C:\\repo', true], ['D:\\x', 'C:\\repo', true], ['src/a.ts', 'C:\\repo', true],
].map(([p, root, win32]) => ({ path: p, root, win32, result: resolveRequestedFilePath(p, root, win32) }));
const member = (workspaceId, rootPath) => ({ workspaceId, rootPath });
const candidates = [
    ...['wsl$', 'wsl.localhost'].map(host => ['../3FS/src/a.cc', [member('other', `\\\\${host}\\Ubuntu\\opt\\other`), member('source', `\\\\${host}\\Ubuntu\\home\\dev\\fuse`), member('target', `\\\\${host}\\Ubuntu\\home\\dev\\3FS`)]]),
    ['../unregistered/secret', [member('m', `${SHARE}\\repo`)]], ['../repo-other/secret', [member('m', `${SHARE}\\repo`)]],
    ['../target/a.cc', [member('source', `${SHARE}\\source`), member('target', '\\\\wsl$\\Debian\\home\\dev\\target')]],
].map(([p, roots]) => ({ path: p, roots, win32: true, result: resolveRepoGroupRelativeFileTargets(p, roots, true) }));

(async () => {
    const run = async (list, call, tracked) => {
        const recorded = [];
        for (const [op, args, unix, extra] of list) {
            if (tracked || unix || extra || !recorded.length || recorded.at(-1).unix || recorded.at(-1).extra) {seed(unix); add(extra);}
            const before = tracked ? snapshot() : {};
            const result = await answer(() => call(op, args.map(a => typeof a === 'string' ? real(a) : Array.isArray(a) ? a.map(real) : a ?? undefined)));
            recorded.push({ op, args, ...(unix ? { unix } : {}), ...(extra ? { extra } : {}), ...plain(result), ...(tracked ? { changed: changes(before, snapshot()) } : {}) });
        }
        return recorded;
    };
    const golden = {
        files: FILES, links: LINKS, workspaces: WORKSPACES, mtime: MTIME, requested, candidates,
        ops: await run(OPS, async (op, args) => {
            const { taskCache } = old('tasks/task-cache.js');
            taskCache.clear();
            const value = await ops[op](...args);
            return op === 'tree' ? shape(value) : op === 'write' ? { mtime: typeof value.mtime } : value;
        }, true),
        previews: await run(PREVIEWS, async (op, args) => {
            const value = await previews[op](...args);
            return value.type === 'image' ? { ...value, content: value.content.toString('utf8') } : value;
        }, false),
    };
    fs.rmSync(base, { recursive: true, force: true });
    fs.writeFileSync(out, `${JSON.stringify(golden, null, 1)}\n`);
    process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });

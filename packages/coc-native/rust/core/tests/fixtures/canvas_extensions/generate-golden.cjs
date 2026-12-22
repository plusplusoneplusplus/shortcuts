#!/usr/bin/env node
// Records what coc's pre-port canvas-extension storage and planning
// (`server/canvas-extensions/session-workspace`, `discovery`,
// `instance-records`, `generated-packages` and `mcp-server-list`) answered,
// as golden.json.
//
// Pure path helpers are recorded twice: once with Node's host `path`
// (posix here) and once in a child process whose `path` module is
// `path.win32`, so the Windows flavour is pinned on any host. Filesystem
// helpers are recorded as scenarios: each one builds a tree under a fresh
// temp root, runs its steps and records every step's result. The temp root
// becomes `<root>` and generated revision UUIDs become `<rev>` in every
// recorded string, and every replay normalizes the same way.
//
// Run against an esbuild bundle of the pre-port sources:
//   esbuild entry.ts --bundle --platform=node --format=cjs --packages=external --outfile=pre-port.cjs
// where entry.ts re-exports the five modules above and
// `workspaces/workspace-mcp-resolver`'s resolveWorkspaceMcp; then
//   NODE_PATH=<repo>/node_modules node generate-golden.cjs pre-port.cjs
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const bundle = process.argv[2];
if (!bundle) throw new Error('usage: generate-golden.cjs <pre-port bundle>');

function failure(error) {
    return { class: error.constructor.name, ...(error.code ? { code: error.code } : {}), message: error.message };
}
function attempt(fn) {
    try { return { ok: fn() }; } catch (error) { return { error: failure(error) }; }
}

// ---------------------------------------------------------------------------
// Path helpers (also run under path.win32)
// ---------------------------------------------------------------------------

const POSIX_DATA = ['/data', '/data/', '/var/coc data', 'rel/data', '/'];
const WIN32_DATA = ['C:\\data', 'C:/Users/x/.coc', 'C:\\data\\', '\\\\server\\share\\coc', 'D:\\'];
const WORKSPACES = ['ws1', 'ws-1_a', '', '.', '..', 'a/b', 'a\\b', 'a:b', '...', ' ', 'ü'];
const PROCESSES = ['p1', 'queue_123-abc', '', 'é😀', 'a/b', '\ud800', 'x'.repeat(40)];
const IDS = [
    '0f8fad5b-d9cb-469f-a165-70867728950e', '0F8FAD5B-D9CB-469F-A165-70867728950E',
    '0f8fad5b-d9cb-169f-a165-70867728950e', '0f8fad5b-d9cb-469f-c165-70867728950e',
    '0f8fad5b-d9cb-469f-a165-70867728950', '', '../x', '0f8fad5b-d9cb-469f-a165-70867728950e\n',
];

function pathCases(m, dataDirs) {
    const out = [];
    for (const dataDir of dataDirs) {
        for (const workspaceId of WORKSPACES) {
            for (const processId of PROCESSES) {
                const owner = { workspaceId, processId };
                out.push({ fn: 'sessionWorkspacePath', dataDir, owner, result: attempt(() => m.sessionWorkspacePath(dataDir, owner)) });
                out.push({ fn: 'generatedOwnerRoot', dataDir, owner, result: attempt(() => m.generatedOwnerRoot(dataDir, owner)) });
            }
        }
        for (const id of IDS) {
            const owner = { workspaceId: 'ws1', processId: 'p1' };
            out.push({ fn: 'generatedPackageRoot', dataDir, owner, id, result: attempt(() => m.generatedPackageRoot(dataDir, owner, id)) });
        }
    }
    for (const id of IDS) {
        for (const owner of [{ workspaceId: 'ws1', processId: 'p1' }, { workspaceId: 'w/x', processId: 'é' }, { workspaceId: '', processId: '' }]) {
            out.push({ fn: 'generatedExtensionKey', owner, id, result: attempt(() => m.generatedExtensionKey(owner, id)) });
        }
    }
    return out;
}

if (process.env.CANVAS_EXT_GOLDEN_FLAVOR === 'win32') {
    const Module = require('module');
    const load = Module._load;
    const target = path.resolve(bundle);
    // Only the pre-port module itself sees path.win32; its dependencies keep the host's.
    Module._load = function (request, parent, ...rest) {
        if ((request === 'path' || request === 'node:path') && parent && parent.filename === target) return path.win32;
        return load.call(this, request, parent, ...rest);
    };
    const m = require(path.resolve(bundle));
    fs.writeSync(1, JSON.stringify(pathCases(m, WIN32_DATA)));
    process.exit(0);
}

const m = require(path.resolve(bundle));

// ---------------------------------------------------------------------------
// Scenario plumbing
// ---------------------------------------------------------------------------

let root;
function norm(value) {
    if (typeof value === 'string') {
        return value.split(root).join('<root>')
            .replace(/(revisions[\\/]|"revision":")[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g, '$1<rev>');
    }
    if (Array.isArray(value)) return value.map(norm);
    if (value && typeof value === 'object') {
        const out = {};
        for (const [key, item] of Object.entries(value)) {
            out[key] = key === 'revision' && typeof item === 'string' ? '<rev>' : norm(item);
        }
        return out;
    }
    return value;
}
function abs(p) { return p.replace(/^<root>/, root); }
function absDeep(value) {
    if (typeof value === 'string') return abs(value);
    if (Array.isArray(value)) return value.map(absDeep);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, absDeep(v)]));
    return value;
}
/** Every file and directory below root, sorted, files up to 1 KiB with their utf8 text. */
function tree(dir = root, prefix = '') {
    const out = [];
    for (const name of fs.readdirSync(dir).sort()) {
        const full = path.join(dir, name);
        const rel = prefix ? `${prefix}/${name}` : name;
        const stat = fs.lstatSync(full);
        if (stat.isSymbolicLink()) out.push({ path: rel, link: true });
        else if (stat.isDirectory()) { out.push({ path: rel, dir: true }); out.push(...tree(full, rel)); }
        else {
            const bytes = fs.readFileSync(full);
            out.push(bytes.length <= 1024 ? { path: rel, text: bytes.toString('utf8') } : { path: rel, size: bytes.length });
        }
    }
    return out;
}
/** Setup entries: {path, text} | {path, dir: true} | {path, link: target} | {path, size, fill}. */
function build(files) {
    for (const file of files) {
        const full = path.join(root, file.path);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        if (file.dir) fs.mkdirSync(full, { recursive: true });
        else if (file.link !== undefined) fs.symlinkSync(abs(file.link), full);
        else if (file.size !== undefined) fs.writeFileSync(full, Buffer.alloc(file.size, file.fill ?? 'a'));
        else fs.writeFileSync(full, file.text);
    }
}
function withRoot(fn) {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cext-golden-')));
    try { return fn(); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

// ---------------------------------------------------------------------------
// Session workspaces
// ---------------------------------------------------------------------------

const sessionScenarios = [
    { name: 'missing repos', files: [] },
    {
        name: 'state and generated owners',
        files: [
            { path: 'data/repos/ws1/canvas-ext/session-state/p-7031', dir: true },
            { path: 'data/repos/ws1/canvas-ext/session-state/p-c3a9', dir: true },
            { path: 'data/repos/ws1/canvas-ext/generated/p-7031', dir: true },
            { path: 'data/repos/ws1/canvas-ext/generated/p-7032', dir: true },
            { path: 'data/repos/ws1/canvas-ext/session-state/p-ZZ', dir: true },
            { path: 'data/repos/ws1/canvas-ext/session-state/p-', dir: true },
            { path: 'data/repos/ws1/canvas-ext/session-state/p-703', dir: true },
            { path: 'data/repos/ws1/canvas-ext/session-state/p-ff', dir: true },
            { path: 'data/repos/ws1/canvas-ext/session-state/p-7033', text: 'file' },
            { path: 'data/repos/ws1/canvas-ext/session-state/x-7031', dir: true },
            { path: 'data/repos/ws2/canvas-ext/generated/p-6162', dir: true },
            { path: 'data/repos/ws3/other', dir: true },
            { path: 'data/repos/notadir', text: 'x' },
            { path: 'data/repos/...', dir: true },
        ],
    },
];

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

const discoveryScenarios = [
    { name: 'no extension folders', files: [{ path: 'repo/README.md', text: 'x' }, { path: 'home/.keep', text: '' }] },
    {
        name: 'entries, metadata and ordering',
        files: [
            { path: 'repo/.github/extensions/beta/extension.mjs', text: 'export default 1;\n' },
            { path: 'repo/.github/extensions/Alpha/extension.cjs', text: 'module.exports = 1;' },
            { path: 'repo/.github/extensions/Alpha/extension.js', text: 'ignored' },
            { path: 'repo/.github/extensions/_under/extension.js', text: 'js' },
            { path: 'repo/.github/extensions/Z10/extension.mjs', text: 'ten' },
            { path: 'repo/.github/extensions/Z9/extension.mjs', text: 'nine' },
            { path: 'repo/.github/extensions/étoile/extension.mjs', text: 'é' },
            { path: 'repo/.github/extensions/eagle/extension.mjs', text: 'e' },
            { path: 'repo/.github/extensions/described/extension.mjs', text: 'd' },
            { path: 'repo/.github/extensions/described/package.json', text: '{"description":"  A tool \\u00a0\\n"}' },
            { path: 'repo/.github/extensions/blank-desc/extension.mjs', text: 'b' },
            { path: 'repo/.github/extensions/blank-desc/package.json', text: '{"description":" \\t "}' },
            { path: 'repo/.github/extensions/bad-json/extension.mjs', text: 'b' },
            { path: 'repo/.github/extensions/bad-json/package.json', text: '{nope' },
            { path: 'repo/.github/extensions/num-desc/extension.mjs', text: 'n' },
            { path: 'repo/.github/extensions/num-desc/package.json', text: '{"description":5}' },
            { path: 'repo/.github/extensions/null-json/extension.mjs', text: 'n' },
            { path: 'repo/.github/extensions/null-json/package.json', text: 'null' },
            { path: 'repo/.github/extensions/bom/extension.mjs', text: 'b' },
            { path: 'repo/.github/extensions/bom/package.json', text: '\ufeff{"description":"bom"}' },
            { path: 'repo/.github/extensions/feff/extension.mjs', text: 'f' },
            { path: 'repo/.github/extensions/feff/package.json', text: '{"description":"\\ufeffx\\ufeff"}' },
            { path: 'repo/.github/extensions/no-entry/readme.md', text: 'x' },
            { path: 'repo/.github/extensions/dir-entry/extension.mjs/inner', text: 'x' },
            { path: 'repo/.github/extensions/dir-entry/extension.cjs', text: 'fallback' },
            { path: 'repo/.github/extensions/loose-file.mjs', text: 'x' },
            { path: 'repo/.github/extensions/unicode/extension.mjs', text: '😀 multi-byte' },
            { path: 'home/.copilot/extensions/user-ext/extension.mjs', text: 'user' },
            { path: 'home/.copilot/extensions/user-ext/package.json', text: '{"description":"User scoped"}' },
        ],
    },
    {
        name: 'symlinked extension folders',
        unixOnly: true,
        files: [
            { path: 'shared/linked/extension.mjs', text: 'linked' },
            { path: 'repo/.github/extensions/linked', link: '<root>/shared/linked' },
            { path: 'repo/.github/extensions/to-file', link: '<root>/shared/linked/extension.mjs' },
            { path: 'repo/.github/extensions/dangling', link: '<root>/missing' },
        ],
    },
    { name: 'extensions path is a file', files: [{ path: 'repo/.github/extensions', text: 'x' }] },
];

async function recordDiscovery() {
    const out = [];
    for (const scenario of discoveryScenarios) {
        root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cext-golden-')));
        try {
            build(scenario.files);
            const home = process.env.HOME;
            process.env.HOME = path.join(root, 'home');
            const store = { getWorkspaces: async () => [{ id: 'ws1', rootPath: path.join(root, 'repo') }] };
            let result;
            try {
                result = { ok: await m.discoverCanvasExtensions({ config: { canvasExtensions: { enabled: true } }, store, dataDir: path.join(root, 'data'), workspaceId: 'ws1' }) };
            } catch (error) { result = { error: failure(error) }; }
            process.env.HOME = home;
            out.push({ name: scenario.name, ...(scenario.unixOnly ? { unixOnly: true } : {}), files: scenario.files, result: norm(result) });
        } finally { fs.rmSync(root, { recursive: true, force: true }); }
    }
    return out;
}

// ---------------------------------------------------------------------------
// Instance records
// ---------------------------------------------------------------------------

const instanceContents = [
    '{"extensionKey":"ws1:demo","canvasId":"board","instanceId":"i1","title":"Board"}',
    '{"title":"T","instanceId":"i1","canvasId":"c","extensionKey":"k","input":{"a":[1,2]},"closed":true,"runtimeReload":{"id":"r","error":"boom"},"extra":1}',
    '{"extensionKey":"k","canvasId":"c","instanceId":"i","title":""}',
    '{"extensionKey":"","canvasId":"c","instanceId":"i","title":"t"}',
    '{"extensionKey":"k","canvasId":"","instanceId":"i","title":"t"}',
    '{"extensionKey":"k","canvasId":"c","instanceId":"","title":"t"}',
    '{"extensionKey":"k","canvasId":"c","instanceId":"i"}',
    '{"extensionKey":"k","canvasId":"c","instanceId":"i","title":5}',
    '{"extensionKey":"k","canvasId":"c","instanceId":"i","title":"t","closed":"yes"}',
    '{"extensionKey":"k","canvasId":"c","instanceId":"i","title":"t","closed":false}',
    '{"extensionKey":"k","canvasId":"c","instanceId":"i","title":"t","closed":null}',
    '{"extensionKey":"k","canvasId":"c","instanceId":"i","title":"t","runtimeReload":null}',
    '{"extensionKey":"k","canvasId":"c","instanceId":"i","title":"t","runtimeReload":{"id":""}}',
    '{"extensionKey":"k","canvasId":"c","instanceId":"i","title":"t","runtimeReload":{"id":"r","error":3}}',
    '{"extensionKey":"k","canvasId":"c","instanceId":"i","title":"t","runtimeReload":{"id":"r","error":null}}',
    '{"extensionKey":"k","canvasId":"c","instanceId":"i","title":"t","runtimeReload":[]}',
    '{"extensionKey":"k","canvasId":"c","instanceId":"i","title":"t","input":null}',
    '{"extensionKey":"k","canvasId":"c","instanceId":"i","title":"t","input":[]}',
    '{"extensionKey":"k","canvasId":"c","instanceId":"i","title":"t","input":"s"}',
    '{"extensionKey":"k","canvasId":"c","instanceId":"i","title":"t","input":{}}',
    '{"extensionKey":"k","extensionKey":"k2","canvasId":"c","instanceId":"i","title":"t"}',
    'null', '[]', '5', '"s"', 'true', '{}',
    '{bad json', '', '{"extensionKey":"k",}',
];

function recordInstances() {
    const reads = [];
    for (const content of instanceContents) {
        reads.push({ type: 'copilot-extension', content, result: attempt(() => m.readCanvasExtensionInstance({ id: 'rec', type: 'copilot-extension', content })) });
    }
    reads.push({ type: 'markdown', content: instanceContents[0], result: attempt(() => m.readCanvasExtensionInstance({ id: 'rec', type: 'markdown', content: instanceContents[0] })) });

    const hex = Buffer.from('p1').toString('hex');
    const records = [
        { id: 'a', workspaceId: 'ws1', processId: 'p1', type: 'copilot-extension', content: JSON.stringify({ extensionKey: 'ws1:demo', canvasId: 'board', instanceId: 'i1', title: 'A', input: { x: 1 } }) },
        { id: 'b', workspaceId: 'ws1', processId: 'p1', type: 'copilot-extension', content: JSON.stringify({ extensionKey: 'ws1:demo', canvasId: 'board', instanceId: 'i2', title: 'B', closed: true }) },
        { id: 'c', workspaceId: 'ws1', processId: 'p1', type: 'markdown', content: '# x' },
        { id: 'd', workspaceId: 'ws1', processId: 'p1', type: 'copilot-extension', content: JSON.stringify({ extensionKey: `generated/ws1/${hex}/0f8fad5b-d9cb-469f-a165-70867728950e`, canvasId: 'gen', instanceId: 'i3', title: 'G' }) },
        { id: 'e', workspaceId: 'ws1', processId: 'p2', type: 'copilot-extension', content: JSON.stringify({ extensionKey: `generated/ws1/${hex}/0f8fad5b-d9cb-469f-a165-70867728950e`, canvasId: 'gen', instanceId: 'i4', title: 'Other' }) },
        { id: 'f', workspaceId: 'ws1', processId: 'p1', type: 'copilot-extension', content: JSON.stringify({ extensionKey: 'ws1:other', canvasId: 'x', instanceId: 'i5', title: 'F', input: {} }) },
        { id: 'g', workspaceId: 'ws1', processId: 'p1', type: 'copilot-extension', content: JSON.stringify({ extensionKey: `generated/ws1/${hex}x/1`, canvasId: 'g', instanceId: 'i6', title: 'Near miss' }) },
    ];
    const fakeStore = (list) => {
        const deleted = [];
        return {
            deleted,
            listCanvases: (workspaceId, filter) => list.filter(r => r.workspaceId === workspaceId && r.processId === filter.processId && !deleted.includes(r.id)).map(({ content, ...d }) => d),
            getCanvas: (workspaceId, id) => list.find(r => r.workspaceId === workspaceId && r.id === id && !deleted.includes(r.id)),
            deleteCanvas: (_workspaceId, id) => { deleted.push(id); return true; },
        };
    };
    const owner = { workspaceId: 'ws1', processId: 'p1' };
    const loads = ['ws1:demo', 'ws1:other', `generated/ws1/${hex}/0f8fad5b-d9cb-469f-a165-70867728950e`, 'missing'].map(key => ({
        extensionKey: key, result: attempt(() => m.loadCanvasExtensionInstances(fakeStore(records), owner, key)),
    }));
    const store = fakeStore(records);
    const deletion = attempt(() => m.deleteGeneratedCanvasRecords(store, owner));
    const broken = [...records, { id: 'z', workspaceId: 'ws1', processId: 'p1', type: 'copilot-extension', content: '{"title":"x"}' }];
    const brokenList = attempt(() => m.listCanvasExtensionInstances(fakeStore(broken), owner));
    return { reads, records, loads, deletion: { result: deletion, deleted: store.deleted }, brokenList };
}

// ---------------------------------------------------------------------------
// Generated packages
// ---------------------------------------------------------------------------

const ID1 = '0f8fad5b-d9cb-469f-a165-70867728950e';
const ID2 = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const OWNER = { workspaceId: 'ws1', processId: 'p1' };
const OWNER_DIR = `data/repos/ws1/canvas-ext/generated/p-${Buffer.from('p1').toString('hex')}`;
const CTX = { cwd: '<root>/ws', roots: ['<root>/ws', '<root>/trusted'] };
const SRC = '<root>/ws/src';

const generatedScenarios = [
    {
        name: 'stage, publish, read and list',
        files: [
            { path: 'ws/src/extension.mjs', text: 'export default {};\n' },
            { path: 'ws/src/logo.svg', text: '<svg/>' },
            { path: 'ws/src/data/table.json', text: '[1,2,3]' },
            { path: 'trusted/shared.css', text: 'body{}' },
        ],
        steps: [
            { op: 'stage', args: { sourcePath: `${SRC}/extension.mjs`, assets: [{ path: 'logo.svg', sourcePath: `${SRC}/logo.svg` }, { path: 'data/Table.json', sourcePath: `${SRC}/data/table.json` }, { path: 'css/shared.css', sourcePath: '<root>/trusted/shared.css' }] }, id: ID1 },
            { op: 'stage', args: { sourcePath: `${SRC}/extension.mjs` }, id: ID2 },
            { op: 'list' },
            { op: 'read', id: ID1 },
            { op: 'writeFromStage', index: 0, status: 'committed' },
            { op: 'read', id: ID1 },
            { op: 'writeFromStage', index: 1, status: 'deleting' },
            { op: 'list' },
            { op: 'tree' },
        ],
    },
    {
        name: 'asset validation',
        files: [
            { path: 'ws/src/extension.mjs', text: 'export default 1;' },
            { path: 'ws/src/a.txt', text: 'a' },
        ],
        steps: [
            ...[
                [{ path: 'ok/a.txt', sourcePath: `${SRC}/a.txt` }],
                [{ path: 'a.txt', sourcePath: `${SRC}/a.txt` }, { path: 'A.TXT', sourcePath: `${SRC}/a.txt` }],
                [{ path: 'extension.mjs', sourcePath: `${SRC}/a.txt` }],
                [{ path: 'x/Package.JSON', sourcePath: `${SRC}/a.txt` }],
                [{ path: 'node_modules/a.txt', sourcePath: `${SRC}/a.txt` }],
                [{ path: 'revisions/a.txt', sourcePath: `${SRC}/a.txt` }],
                [{ path: '.tmp-x/a.txt', sourcePath: `${SRC}/a.txt` }],
                [{ path: '.tmpfile', sourcePath: `${SRC}/a.txt` }],
                [{ path: 'publication.json', sourcePath: `${SRC}/a.txt` }],
                [{ path: 'a\\b.txt', sourcePath: `${SRC}/a.txt` }],
                [{ path: 'a:b.txt', sourcePath: `${SRC}/a.txt` }],
                [{ path: 'a?.txt', sourcePath: `${SRC}/a.txt` }],
                [{ path: 'trail.', sourcePath: `${SRC}/a.txt` }],
                [{ path: 'trail /x', sourcePath: `${SRC}/a.txt` }],
                [{ path: 'CON', sourcePath: `${SRC}/a.txt` }],
                [{ path: 'dir/lpt1.txt', sourcePath: `${SRC}/a.txt` }],
                [{ path: 'com10.txt', sourcePath: `${SRC}/a.txt` }],
                [{ path: 'nul-ish.txt', sourcePath: `${SRC}/a.txt` }],
                [{ path: '../a.txt', sourcePath: `${SRC}/a.txt` }],
                [{ path: '/a.txt', sourcePath: `${SRC}/a.txt` }],
                [{ path: '', sourcePath: `${SRC}/a.txt` }],
                [{ path: 'a.txt', sourcePath: `${SRC}/a.txt`, extra: 1 }],
                [{ path: 5, sourcePath: `${SRC}/a.txt` }],
                [null],
                [{ path: 'a.txt', sourcePath: 'relative/a.txt' }],
                [{ path: 'a.txt', sourcePath: 7 }],
                [{ path: 'a.txt', sourcePath: `${SRC}/missing.txt` }],
                Array.from({ length: 21 }, (_, i) => ({ path: `f${i}.txt`, sourcePath: `${SRC}/a.txt` })),
                Array.from({ length: 20 }, (_, i) => ({ path: `f${i}.txt`, sourcePath: `${SRC}/a.txt` })),
                'not-an-array',
            ].map(assets => ({ op: 'stage', args: { sourcePath: `${SRC}/extension.mjs`, assets }, id: ID1, cleanup: true })),
            { op: 'tree' },
        ],
    },
    {
        name: 'source reads',
        files: [
            { path: 'ws/src/extension.mjs', text: 'export default 1;' },
            { path: 'ws/big.mjs', size: 512 * 1024 + 1 },
            { path: 'ws/exact.mjs', size: 512 * 1024, fill: 'b' },
            { path: 'ws/dir.mjs', dir: true },
            { path: 'outside/x.mjs', text: 'x' },
            { path: 'ws/asset-big.bin', size: 8 * 1024 * 1024 + 1 },
        ],
        steps: [
            { op: 'readSource', source: '<root>/ws/src/extension.mjs', roots: ['<root>/ws'], limit: 100 },
            { op: 'readSource', source: '<root>/ws/src/extension.mjs', roots: ['<root>/ws'], limit: 5 },
            { op: 'readSource', source: '<root>/ws/src/extension.mjs', roots: ['<root>/ws'], limit: 17 },
            { op: 'readSource', source: '<root>/ws/src/extension.mjs', roots: ['<root>/ws'], limit: 16 },
            { op: 'readSource', source: '<root>/outside/x.mjs', roots: ['<root>/ws'], limit: 100 },
            { op: 'readSource', source: '<root>/ws/../outside/x.mjs', roots: ['<root>/ws'], limit: 100 },
            { op: 'readSource', source: '<root>/ws/dir.mjs', roots: ['<root>/ws'], limit: 100 },
            { op: 'readSource', source: '<root>/ws/missing.mjs', roots: ['<root>/ws'], limit: 100 },
            { op: 'readSource', source: 'ws/src/extension.mjs', roots: ['<root>/ws'], limit: 100 },
            { op: 'readSource', source: '<root>/ws/src/extension.mjs', roots: [], limit: 100 },
            { op: 'readSource', source: '<root>/ws/src/extension.mjs', roots: ['<root>/missing-root', '<root>/ws'], limit: 100 },
            { op: 'readSource', source: '<root>/ws/src/extension.mjs', roots: ['<root>/missing-root'], limit: 100 },
            { op: 'stage', args: { sourcePath: '<root>/ws/big.mjs' }, id: ID1 },
            { op: 'stage', args: { sourcePath: '<root>/ws/exact.mjs' }, id: ID1, cleanup: true },
            { op: 'stage', args: { sourcePath: '<root>/ws/src/extension.mjs', assets: [{ path: 'big.bin', sourcePath: '<root>/ws/asset-big.bin' }] }, id: ID1 },
            { op: 'stage', args: { sourcePath: '<root>/ws/src/extension.mjs' }, id: 'not-a-uuid' },
            { op: 'tree' },
        ],
    },
    {
        name: 'symlinked sources',
        unixOnly: true,
        files: [
            { path: 'ws/src/extension.mjs', text: 'export default 1;' },
            { path: 'outside/secret.txt', text: 'secret' },
            { path: 'ws/link-out', link: '<root>/outside/secret.txt' },
            { path: 'ws/link-in', link: '<root>/ws/src/extension.mjs' },
            { path: 'alias', link: '<root>/ws' },
        ],
        steps: [
            { op: 'readSource', source: '<root>/ws/link-out', roots: ['<root>/ws'], limit: 100 },
            { op: 'readSource', source: '<root>/ws/link-in', roots: ['<root>/ws'], limit: 100 },
            { op: 'readSource', source: '<root>/alias/src/extension.mjs', roots: ['<root>/alias'], limit: 100 },
            { op: 'readSource', source: '<root>/alias/src/extension.mjs', roots: ['<root>/ws'], limit: 100 },
            { op: 'readSource', source: '<root>/ws/src/extension.mjs', roots: ['<root>/alias'], limit: 100 },
        ],
    },
    {
        name: 'managed paths',
        files: [
            { path: `${OWNER_DIR}/${ID1}/revisions/r1/extension.mjs`, text: 'x' },
            { path: 'data/other/file.txt', text: 'x' },
        ],
        steps: [
            { op: 'assert', target: '<root>/data' },
            { op: 'assert', target: '<root>/data/' },
            { op: 'assert', target: '<root>' },
            { op: 'assert', target: '<root>/elsewhere' },
            { op: 'assert', target: '<root>/data/../data2' },
            { op: 'assert', target: `<root>/${OWNER_DIR}/${ID1}` },
            { op: 'assert', target: `<root>/${OWNER_DIR}/${ID1}/missing/deeper` },
            { op: 'assert', target: '<root>/data/other/file.txt/below' },
            { op: 'remove', target: '<root>/data/other' },
            { op: 'remove', target: '<root>/data/never-existed' },
            { op: 'remove', target: '<root>/data' },
            { op: 'tree' },
        ],
    },
    {
        name: 'managed symlinks',
        unixOnly: true,
        files: [
            { path: 'outside/keep.txt', text: 'keep' },
            { path: 'data/repos/ws1/canvas-ext', link: '<root>/outside' },
            { path: 'data/plain/file', text: 'x' },
            { path: 'data/plain/link', link: '<root>/outside/keep.txt' },
        ],
        steps: [
            { op: 'assert', target: '<root>/data/repos/ws1/canvas-ext/generated' },
            { op: 'assert', target: '<root>/data/plain/link' },
            { op: 'assert', target: '<root>/data/plain/link/x' },
            { op: 'remove', target: '<root>/data/repos/ws1/canvas-ext/generated' },
            { op: 'list' },
            { op: 'remove', target: '<root>/data/plain' },
            { op: 'tree' },
        ],
    },
    {
        name: 'publication validation',
        files: [
            { path: `${OWNER_DIR}/${ID1}/revisions/${ID2}/extension.mjs`, text: 'export default 1;' },
            { path: `${OWNER_DIR}/not-a-package/publication.json`, text: '{}' },
            { path: `${OWNER_DIR}/7C9E6679-7425-40DE-944B-E07FC1F90AE7`, dir: true },
        ],
        steps: [
            ...[
                { id: ID1, revision: ID2, contentHash: 'h', cwd: '<root>/ws', assets: [], status: 'committed' },
                { id: ID1, revision: ID2, contentHash: 'h', cwd: '<root>/ws', assets: ['a.txt', 'dir/b.png'], status: 'failed' },
                { status: 'committed', assets: [], cwd: '<root>/ws', contentHash: 'h', revision: ID2, id: ID1, extra: true },
                { id: ID2, revision: ID2, contentHash: 'h', cwd: '<root>/ws', assets: [], status: 'committed' },
                { id: ID1, revision: 'r1', contentHash: 'h', cwd: '<root>/ws', assets: [], status: 'committed' },
                { id: ID1, revision: ID2, contentHash: 'h', cwd: 'relative', assets: [], status: 'committed' },
                { id: ID1, revision: ID2, contentHash: 'h', cwd: 5, assets: [], status: 'committed' },
                { id: ID1, revision: ID2, contentHash: 'h', cwd: '<root>/ws', assets: 'x', status: 'committed' },
                { id: ID1, revision: ID2, contentHash: 'h', cwd: '<root>/ws', assets: ['../x'], status: 'committed' },
                { id: ID1, revision: ID2, contentHash: 'h', cwd: '<root>/ws', assets: [3], status: 'committed' },
                { id: ID1, revision: ID2, contentHash: 'h', cwd: '<root>/ws', assets: [], status: 'pending' },
                { id: ID1, revision: ID1, contentHash: 'h', cwd: '<root>/ws', assets: [], status: 'committed' },
                { id: ID1, revision: ID1, contentHash: 'h', cwd: '<root>/ws', assets: [], status: 'deleting' },
                { id: ID1, revision: ID2, cwd: '<root>/ws', assets: [], status: 'committed' },
            ].flatMap(raw => [{ op: 'rawPublication', id: ID1, text: JSON.stringify(raw) }, { op: 'read', id: ID1 }, { op: 'list' }]),
            { op: 'rawPublication', id: ID1, text: '{broken' },
            { op: 'read', id: ID1 },
            { op: 'rawPublication', id: ID1, text: '"str"' },
            { op: 'read', id: ID1 },
            { op: 'read', id: ID2 },
            { op: 'read', id: 'bad' },
            { op: 'write', publication: { id: ID2, revision: ID1, contentHash: 'abc', cwd: '<root>/ws', assets: ['z'], status: 'deleting' } },
            { op: 'write', publication: { id: 'bad', revision: ID1, contentHash: 'abc', cwd: '<root>/ws', assets: [], status: 'committed' } },
            { op: 'read', id: ID2 },
            { op: 'tree' },
        ],
    },
];

function runGeneratedStep(step, staged) {
    const dataDir = path.join(root, 'data');
    switch (step.op) {
        case 'stage': {
            const result = attempt(() => m.stageGeneratedPackage(dataDir, OWNER, absDeep(CTX), absDeep(step.args), step.id));
            if (result.ok) staged.push(result.ok);
            if (step.cleanup && result.ok) fs.rmSync(path.join(root, OWNER_DIR), { recursive: true, force: true });
            return result;
        }
        case 'list': return attempt(() => m.listGeneratedPackages(dataDir, OWNER));
        case 'read': return attempt(() => m.readGeneratedPackage(dataDir, OWNER, step.id) ?? null);
        case 'writeFromStage': return attempt(() => { m.writeGeneratedPublication(dataDir, OWNER, { ...staged[step.index], status: step.status }); return null; });
        case 'write': return attempt(() => { m.writeGeneratedPublication(dataDir, OWNER, absDeep(step.publication)); return null; });
        case 'rawPublication': {
            const file = path.join(root, OWNER_DIR, step.id, 'publication.json');
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, abs(step.text).split('"<root>').join(`"${root}`));
            return { ok: null };
        }
        case 'assert': return attempt(() => { m.assertManagedPath(dataDir, abs(step.target)); return null; });
        case 'remove': return attempt(() => { m.removeManagedPath(dataDir, abs(step.target)); return null; });
        case 'readSource': return attempt(() => {
            const bytes = m.readSource(abs(step.source), step.roots.map(abs), step.limit);
            return { length: bytes.length, text: bytes.length <= 64 ? bytes.toString('utf8') : undefined };
        });
        case 'tree': return { ok: tree() };
        default: throw new Error(`unknown step ${step.op}`);
    }
}

function recordGenerated() {
    return generatedScenarios.map(scenario => withRoot(() => {
        build(scenario.files);
        const staged = [];
        const results = scenario.steps.map(step => norm(runGeneratedStep(step, staged)));
        return { name: scenario.name, ...(scenario.unixOnly ? { unixOnly: true } : {}), files: scenario.files, steps: scenario.steps, results };
    }));
}

// ---------------------------------------------------------------------------
// MCP server list
// ---------------------------------------------------------------------------

const mcpScenarios = [
    { name: 'no workspace', workspaces: [], global: null, local: null },
    { name: 'workspace without root', workspaces: [{ id: 'ws1', rootPath: '' }], global: null, local: null },
    {
        name: 'global and workspace, all enabled',
        workspaces: [{ id: 'ws1', rootPath: '<root>/repo' }],
        global: { mcpServers: { github: { command: 'gh' }, shared: { command: 'a' }, '10': { command: 'n' } } },
        local: { servers: { local: { command: 'l' }, shared: { command: 'b' }, '2': { command: 'm' } } },
    },
    {
        name: 'enabled allow-list',
        workspaces: [{ id: 'ws1', rootPath: '<root>/repo', enabledMcpServers: ['github', 'local'] }],
        global: { mcpServers: { github: { command: 'gh' }, other: { command: 'o' } } },
        local: { servers: { local: { command: 'l' }, off: { command: 'x' } } },
    },
    {
        name: 'empty allow-list',
        workspaces: [{ id: 'ws1', rootPath: '<root>/repo', enabledMcpServers: [] }],
        global: { mcpServers: { github: { command: 'gh' } } },
        local: null,
    },
    {
        name: 'null allow-list',
        workspaces: [{ id: 'ws1', rootPath: '<root>/repo', enabledMcpServers: null }],
        global: null,
        local: { servers: { local: { command: 'l' } } },
    },
];

async function recordMcp() {
    const { setHomeDirectoryOverride } = m;
    const out = [];
    for (const scenario of mcpScenarios) {
        root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cext-golden-')));
        const home = process.env.HOME;
        try {
            process.env.HOME = path.join(root, 'home');
            fs.mkdirSync(path.join(root, 'home', '.copilot'), { recursive: true });
            fs.mkdirSync(path.join(root, 'repo', '.vscode'), { recursive: true });
            fs.mkdirSync(path.join(root, 'data'), { recursive: true });
            if (scenario.global) fs.writeFileSync(path.join(root, 'home', '.copilot', 'mcp-config.json'), JSON.stringify(scenario.global));
            if (scenario.local) fs.writeFileSync(path.join(root, 'repo', '.vscode', 'mcp.json'), JSON.stringify(scenario.local));
            const workspaces = absDeep(scenario.workspaces);
            const store = { getWorkspaces: async () => workspaces };
            const dataDir = path.join(root, 'data');
            const result = await m.listCanvasMcpServers({ store, dataDir, workspaceId: 'ws1' });
            const ws = workspaces.find(w => w.id === 'ws1');
            const resolution = ws?.rootPath
                ? Object.entries((await m.resolveWorkspaceMcp({ store, dataDir, workspace: { id: ws.id, rootPath: ws.rootPath } })).servers).map(([name, server]) => ({ name, source: server.source }))
                : null;
            out.push({ name: scenario.name, enabled: ws ? ws.enabledMcpServers ?? null : null, hasRoot: Boolean(ws?.rootPath), resolution, result });
        } finally {
            process.env.HOME = home;
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
    void setHomeDirectoryOverride;
    return out;
}

// ---------------------------------------------------------------------------

(async () => {
    const posix = pathCases(m, POSIX_DATA);
    const child = spawnSync(process.execPath, [__filename, bundle], {
        env: { ...process.env, CANVAS_EXT_GOLDEN_FLAVOR: 'win32' }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    });
    if (child.status !== 0) throw new Error(`win32 child failed: ${child.stderr}`);
    const win32 = JSON.parse(child.stdout);

    const sessions = [];
    for (const scenario of sessionScenarios) {
        root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cext-golden-')));
        try {
            build(scenario.files);
            let result;
            try { result = { ok: await m.listSessionWorkspaceOwners(path.join(root, 'data')) }; }
            catch (error) { result = { error: failure(error) }; }
            sessions.push({ name: scenario.name, files: scenario.files, result: norm(result) });
        } finally { fs.rmSync(root, { recursive: true, force: true }); }
    }

    const golden = {
        cwd: process.cwd(),
        paths: { posix, win32 },
        sessions,
        discovery: await recordDiscovery(),
        instances: recordInstances(),
        generated: recordGenerated(),
        mcp: await recordMcp(),
    };
    fs.writeFileSync(path.join(__dirname, 'golden.json'), `${JSON.stringify(golden, null, 1)}\n`);
})().catch(error => { console.error(error); process.exit(1); });

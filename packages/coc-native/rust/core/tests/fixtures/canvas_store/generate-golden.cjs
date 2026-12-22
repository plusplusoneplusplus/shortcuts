#!/usr/bin/env node
// Records what coc's pre-port canvas persistence (`server/canvas/canvas-store`,
// its record/comment repositories, write queue, atomic writes and layout,
// `excalidraw-scene`, `kusto-state` and `canvas-file-sandbox`) answered, as
// golden.json.
//
// Pure helpers are recorded case by case. The store is recorded as scenarios:
// each one runs a list of steps against a fresh data directory and records
// every step's result, the corruption reports it logged, and (for `tree`
// steps) every file under the data directory. Volatile parts are normalized
// the same way by every replay (see `normalize` below): timestamps the store
// stamped become `<now>`, the data directory becomes `<data>`, and the random
// suffix of a staging file becomes `<rand>`.
//
// Run against an esbuild bundle of the pre-port sources:
//   esbuild entry.ts --bundle --platform=node --format=cjs --packages=external --outfile=pre-port.cjs
// where entry.ts re-exports canvas-store, canvas-record-repository's
// readVersionMeta, excalidraw-scene, kusto-state, and server-logger's
// setServerLogger; then
//   NODE_PATH=<repo>/node_modules node generate-golden.cjs pre-port.cjs
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

if (!process.argv[2]) throw new Error('usage: generate-golden.cjs <pre-port bundle>');
const m = require(path.resolve(process.argv[2]));
const pino = require('pino');

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

const ids = [
    'abc', 'a', '0', '-abc', 'abc-', 'a-b-c', 'A', 'aBc', 'a_b', 'a.b', 'a..b', 'a/b', 'a\\b', '', ' ',
    'x'.repeat(128), 'x'.repeat(129), 'café', 'abc\n', '.locks', 'hello-world-1a2b3c', '9-lives',
];
const languages = [
    'typescript', '  TypeScript  ', 'c++', 'C#', 'objective-c', 'a'.repeat(32), 'a'.repeat(33), '', '   ',
    'py thon', 'ÉCOLE', 'go\u00a0', 'shell\u0085', '\ufeffrust', 'x/y', 'v1.2', 'K\u212a',
];
const titles = [
    'Hello World!', '  Spaces  ', '---', '', 'Ünïcödé Tïtle', 'İstanbul', 'ΑΣ', 'Kelvin \u212a', '😀 emoji 😀',
    'a'.repeat(60), 'Release v1.2.3 / notes', 'tab\tand\nnewline', '123', 'already-slug-form',
];
const encoded = [
    'a%2e%2eb', 'a%2Fb', 'a%5cb', 'a%00b', 'a%25b', '%2E', 'a%20b', 'plain', 'a%2', '%41',
];
const filePaths = [
    'data.csv', 'dir/data.csv', '../x', 'a/../b', 'a..b', '/abs', 'C:/x', 'c:x', 'a\\b', 'a//b', 'a/./b', './a',
    'a/', '', 'x'.repeat(1024), 'x'.repeat(1025), 'a\u0000b', 'a\u001fb', 'a\u007fb', '50% off.csv', 'a%41b',
    'a%2gb', 'é/ü.txt', '😀'.repeat(512), '😀'.repeat(513), 'a/b/c.json', '.hidden', 'a/.b',
];

const scenes = [
    { raw: 'not json' },
    { raw: '[]' },
    { raw: 'null' },
    { raw: '5' },
    { raw: '"str"' },
    { raw: '{}' },
    { raw: '{"elements":{}}' },
    { raw: '{"elements":null}' },
    { raw: '{"appState":[]}' },
    { raw: '{"appState":null}' },
    { raw: '{"appState":"x"}' },
    { raw: '{"type":3,"elements":[],"appState":{"a":1}}' },
    { raw: '{"appState":{"viewBackgroundColor":"#fff"},"extra":true,"type":"custom","elements":[]}' },
    {
        raw: JSON.stringify({
            elements: [
                { id: 'r', type: 'rectangle', x: 10.5, y: -3, width: 100, height: 40.25, strokeColor: '#f00' },
                { type: 'text', text: 'hello', x: 1 },
                { type: 'text', text: 'keep', originalText: 'orig', fontSize: 30 },
                { type: 'text' },
                { type: 'arrow', width: 50, height: 0 },
                { type: 'arrow', width: null, height: 7, points: [[0, 0], [1, 1]] },
                { type: 'line', x: 0.1, y: 0.2, endArrowhead: 'dot' },
                null, 5, 'str', [1, 2], { },
                { type: 'ellipse', seed: 0, version: null, groupIds: undefined },
                { type: 'diamond', '10': 'ten', '2': 'two', b: 1, a: 2 },
            ],
        }),
    },
    { raw: JSON.stringify({ elements: Array.from({ length: 3 }, (_, i) => ({ type: 'rectangle', id: `e${i}`, x: i * 1e21, y: 1e-7 * i })) }) },
    { raw: '{"elements":[],"appState":{},"files":{"f2":{"id":"f2"},"1":{"id":"1"}},"type":"excalidraw"}' },
    { raw: '{"elements":[{"type":"text","text":"dup","text":"last"}]}' },
    { object: { elements: [{ type: 'rectangle' }], appState: { zoom: { value: 1 } } } },
    { object: null },
    { object: [] },
    { object: 7 },
];

const kustoContents = [
    undefined, null, '', 'not json', '5', '"x"', '[]', 'null', 'true', '{}',
    JSON.stringify({ query: 'T | take 1', clusterUrl: 'https://c', database: 'db', columns: [{ name: 'a', type: 'int' }, { name: 'b' }, { type: 'x' }, null, 5, [], { name: 3 }], rows: [[1, 'x', null], 'bad', [true], {}], truncated: false }),
    JSON.stringify({ query: 5, clusterUrl: null, database: [], columns: 'x', rows: 'y', truncated: 'yes' }),
    JSON.stringify({ truncated: true, chartConfig: { type: 'bar', x: 'a', extra: [1] } }),
    JSON.stringify({ chartConfig: { type: 'donut' } }),
    JSON.stringify({ chartConfig: [] }),
    JSON.stringify({ lastRun: { timestamp: 't', status: 'success', error: 'e', rowCount: 3, extra: 1 } }),
    JSON.stringify({ lastRun: { timestamp: 't', status: 'weird', error: 5, rowCount: '3' } }),
    JSON.stringify({ lastRun: { status: 'success' } }),
    JSON.stringify({ lastRun: [] }),
    JSON.stringify({ lastRun: null }),
    JSON.stringify({ rows: Array.from({ length: 10005 }, (_, i) => [i]) }),
    JSON.stringify({ rows: Array.from({ length: 10000 }, (_, i) => [i]) }),
    JSON.stringify({ columns: [{ name: 'x', type: 'real' }], rows: [[1.5, 1e21, -0, 0.1]] }),
];
const kustoSeeds = [
    undefined, {}, { query: 'q' }, { clusterUrl: 'c', database: 'd' },
    { chartConfig: { type: 'line', x: 'a' } }, { query: 'q', clusterUrl: 'c', database: 'd', chartConfig: { type: 'pie' } },
];

const versionHeads = [
    // stageCommit's own layout: metadata, then content last.
    JSON.stringify({ revision: 3, title: 'T', editor: 'ai', updatedAt: 'u', content: 'body' }, null, 2),
    // Content first: falls back to a full parse.
    JSON.stringify({ content: 'body', revision: 4, title: 'T4', editor: 'user', updatedAt: 'u4' }, null, 2),
    // Compact: no content key at two-space indent.
    JSON.stringify({ revision: 5, title: 'T5', editor: 'ai', updatedAt: 'u5', content: 'x' }),
    // Large content: only the head is read.
    JSON.stringify({ revision: 6, title: 'Big', editor: 'ai', updatedAt: 'u6', content: 'y'.repeat(40000) }, null, 2),
    // A title longer than the head: the fallback parses the whole file.
    JSON.stringify({ revision: 7, title: 'é'.repeat(9000), editor: 'ai', updatedAt: 'u7', content: 'z' }, null, 2),
    // Extra fields are kept.
    JSON.stringify({ revision: 8, title: 'T8', editor: 'ai', updatedAt: 'u8', extra: { a: [1, 2] }, content: 'w' }, null, 2),
    // Not JSON at all.
    'garbage',
    // Head parses only through the fallback, which then fails.
    '{\n  "revision": 9,\n  "content": broken',
];

// ---------------------------------------------------------------------------
// Store scenarios
// ---------------------------------------------------------------------------

const WS = 'ws-one';
const scene = (box) => JSON.stringify({ type: 'excalidraw', elements: [{ id: box, type: 'rectangle', x: 0, y: 0, width: 100, height: 40 }], appState: {} });
const comment = (id, status = 'open', extra = {}) => ({ id, selectedText: 'alpha', comment: 'note', status, createdAt: '2020-01-01T00:00:00.000Z', updatedAt: '2020-01-01T00:00:00.000Z', ...extra });
const canvasRel = (ws, root, id, file) => ['repos', ws, root, id, ...(file ? [file] : [])].join('/');

const scenarios = [
    {
        name: 'create-read-list',
        steps: [
            { op: 'create', input: { id: 'plan-aaaaaa', workspaceId: WS, title: 'Plan', content: '# Plan\n' } },
            { op: 'create', input: { id: 'code-bbbbbb', workspaceId: WS, title: 'Code', content: 'let x = 1;', type: 'code', language: '  TypeScript ', processId: 'p1', editor: 'user', purpose: '  plan  ' } },
            { op: 'create', input: { id: 'kql-cccccc', workspaceId: WS, title: 'Query', content: '{}', type: 'kusto', processId: 'p2', purpose: '   ' } },
            { op: 'create', input: { id: 'md-dddddd', workspaceId: WS, title: 'Md', content: 'x', type: 'markdown', language: 'python', mimeType: 'image/png' } },
            { op: 'create', input: { id: 'img-eeeeee', workspaceId: WS, title: 'Pic', content: 'aGVsbG8=', type: 'image', mimeType: 'image/png' } },
            { op: 'create', input: { id: 'img-ffffff', workspaceId: WS, title: 'Bad', content: 'x', type: 'image', mimeType: 'image/bmp' } },
            { op: 'create', input: { id: 'img-gggggg', workspaceId: WS, title: 'None', content: 'x', type: 'image' } },
            { op: 'create', input: { id: 'odd-hhhhhh', workspaceId: WS, title: 'Odd', content: 'x', type: 'nonsense' } },
            { op: 'create', input: { id: 'ext-iiiiii', workspaceId: WS, title: 'Ext', content: '{"extensionKey":"k"}', type: 'copilot-extension' } },
            { op: 'create', input: { id: 'plan-aaaaaa', workspaceId: WS, title: 'Again', content: 'dup' } },
            { op: 'create', input: { id: 'kql-cccccc', workspaceId: WS, title: 'Again', content: 'dup', type: 'markdown' } },
            { op: 'create', input: { id: 'Bad ID', workspaceId: WS, title: 'x', content: 'x' } },
            { op: 'create', input: { id: '../escape', workspaceId: WS, title: 'x', content: 'x' } },
            { op: 'create', input: { workspaceId: WS, title: 'Generated Title!', content: 'g' } },
            { op: 'get', ws: WS, id: 'plan-aaaaaa' },
            { op: 'get', ws: WS, id: 'code-bbbbbb' },
            { op: 'get', ws: WS, id: 'missing-000000' },
            { op: 'get', ws: WS, id: '../escape' },
            { op: 'get', ws: 'other-ws', id: 'plan-aaaaaa' },
            { op: 'list', ws: WS },
            { op: 'list', ws: WS, processId: 'p1' },
            { op: 'list', ws: WS, processId: 'nope' },
            { op: 'listArtifacts', ws: WS },
            { op: 'listArtifactsAsync', ws: WS },
            { op: 'listArtifactsAsync', ws: WS, processId: 'p1' },
            { op: 'list', ws: 'empty-ws' },
            { op: 'find', id: 'plan-aaaaaa' },
            { op: 'find', id: 'kql-cccccc' },
            { op: 'find', id: 'missing-000000' },
            { op: 'find', id: '../x' },
            { op: 'tree' },
        ],
    },
    {
        name: 'updates-and-edits',
        steps: [
            { op: 'create', input: { id: 'doc-aaaaaa', workspaceId: WS, title: 'Doc', content: 'alpha beta gamma beta', processId: 'p1' } },
            { op: 'update', ws: WS, id: 'doc-aaaaaa', input: { content: 'replaced', editor: 'user' } },
            { op: 'update', ws: WS, id: 'doc-aaaaaa', input: { content: 'stale', expectedRevision: 1, editor: 'ai' } },
            { op: 'update', ws: WS, id: 'doc-aaaaaa', input: { content: 'alpha beta gamma beta', expectedRevision: 2, editor: 'ai' } },
            { op: 'update', ws: WS, id: 'doc-aaaaaa', input: { edits: [{ oldText: 'alpha', newText: 'ALPHA' }, { oldText: 'gamma', newText: 'G' }], editor: 'ai' } },
            { op: 'update', ws: WS, id: 'doc-aaaaaa', input: { edits: [{ oldText: 'beta', newText: 'B' }], editor: 'ai' } },
            { op: 'update', ws: WS, id: 'doc-aaaaaa', input: { edits: [{ oldText: 'missing   text\n\twith  spaces', newText: 'x' }], editor: 'ai' } },
            { op: 'update', ws: WS, id: 'doc-aaaaaa', input: { edits: [{ oldText: 'zz '.repeat(40), newText: 'x' }], editor: 'ai' } },
            { op: 'update', ws: WS, id: 'doc-aaaaaa', input: { edits: [{ oldText: '', newText: 'x' }], editor: 'ai' } },
            { op: 'update', ws: WS, id: 'doc-aaaaaa', input: { edits: [{ oldText: 'ALPHA' }], editor: 'ai' } },
            { op: 'update', ws: WS, id: 'doc-aaaaaa', input: { edits: [5], editor: 'ai' } },
            { op: 'update', ws: WS, id: 'doc-aaaaaa', input: { edits: [], content: 'via content', editor: 'ai' } },
            { op: 'update', ws: WS, id: 'doc-aaaaaa', input: { edits: [], editor: 'ai' } },
            { op: 'update', ws: WS, id: 'doc-aaaaaa', input: { editor: 'ai' } },
            { op: 'update', ws: WS, id: 'doc-aaaaaa', input: { title: 'Renamed', editor: 'user' } },
            { op: 'update', ws: WS, id: 'doc-aaaaaa', input: { title: null, editor: 'user' } },
            { op: 'update', ws: WS, id: 'doc-aaaaaa', input: { content: '', title: '', editor: 'user', expectedRevision: 8 } },
            { op: 'update', ws: WS, id: 'doc-aaaaaa', input: { content: 'x', editor: 'ai', expectedRevision: null } },
            { op: 'update', ws: WS, id: 'missing-000000', input: { content: 'x', editor: 'ai' } },
            { op: 'update', ws: WS, id: 'Bad', input: { content: 'x', editor: 'ai' } },
            { op: 'update', ws: WS, id: 'doc-aaaaaa', input: { edits: [{ oldText: '😀', newText: 'x' }], editor: 'ai' } },
            { op: 'update', ws: WS, id: 'doc-aaaaaa', input: { content: 'é😀 tail é😀', editor: 'ai' } },
            { op: 'update', ws: WS, id: 'doc-aaaaaa', input: { edits: [{ oldText: 'é😀', newText: '' }], editor: 'ai' } },
            { op: 'update', ws: WS, id: 'doc-aaaaaa', input: { edits: [{ oldText: 'é😀 tail', newText: '[$&]' }], editor: 'ai' } },
            { op: 'get', ws: WS, id: 'doc-aaaaaa' },
            { op: 'versions', ws: WS, id: 'doc-aaaaaa' },
            { op: 'version', ws: WS, id: 'doc-aaaaaa', revision: 1 },
            { op: 'version', ws: WS, id: 'doc-aaaaaa', revision: 3 },
            { op: 'version', ws: WS, id: 'doc-aaaaaa', revision: 0 },
            { op: 'version', ws: WS, id: 'doc-aaaaaa', revision: 1.5 },
            { op: 'version', ws: WS, id: 'doc-aaaaaa', revision: 99 },
            { op: 'version', ws: WS, id: 'Bad', revision: 1 },
            { op: 'versions', ws: WS, id: 'missing-000000' },
            { op: 'list', ws: WS },
            { op: 'tree' },
        ],
    },
    {
        name: 'pruning',
        steps: [
            { op: 'create', input: { id: 'many-aaaaaa', workspaceId: WS, title: 'Many', content: 'v1' } },
            ...Array.from({ length: 53 }, (_, i) => ({ op: 'update', ws: WS, id: 'many-aaaaaa', input: { content: `v${i + 2}`, editor: 'ai' }, quiet: true })),
            { op: 'versions', ws: WS, id: 'many-aaaaaa' },
            { op: 'create', input: { id: 'pic-aaaaaa', workspaceId: WS, title: 'Pic', content: 'AAAA', type: 'image', mimeType: 'image/gif' } },
            ...Array.from({ length: 12 }, (_, i) => ({ op: 'update', ws: WS, id: 'pic-aaaaaa', input: { title: `t${i}`, editor: 'ai' }, quiet: true })),
            { op: 'versions', ws: WS, id: 'pic-aaaaaa' },
            { op: 'list', ws: WS },
        ],
    },
    {
        name: 'comments',
        steps: [
            { op: 'create', input: { id: 'doc-aaaaaa', workspaceId: WS, title: 'Doc', content: 'alpha' } },
            { op: 'comments', ws: WS, id: 'doc-aaaaaa' },
            { op: 'setComments', ws: WS, id: 'doc-aaaaaa', comments: [comment('11111111-1111-4111-8111-111111111111'), comment('22222222-2222-4222-8222-222222222222', 'sent', { replies: [{ id: 'r', author: 'AI', text: 't', createdAt: 'c', isAI: true }] })] },
            { op: 'comments', ws: WS, id: 'doc-aaaaaa' },
            { op: 'setComments', ws: WS, id: 'doc-aaaaaa', comments: null },
            { op: 'setComments', ws: WS, id: 'missing-000000', comments: [] },
            { op: 'setComments', ws: WS, id: 'Bad', comments: [] },
            { op: 'comments', ws: WS, id: 'missing-000000' },
            { op: 'comments', ws: WS, id: '../escape' },
            { op: 'write', path: canvasRel(WS, 'artifacts', 'doc-aaaaaa', 'comments.json'), content: JSON.stringify([
                { id: 'abcdef012345', anchorText: 'text', body: 'fix', status: 'sent', createdAt: 'a', updatedAt: 'b' },
                { anchorText: 'kept', id: 'ABCDEF01-2345-4678-9ABC-DEF012345678', selectedText: 'wins', body: 'b', comment: 'c', status: 'open' },
                { id: '33333333-3333-4333-8333-333333333333', selectedText: 's', comment: 'c', status: 'resolved', extra: [1] },
                { id: 5, selectedText: 's', comment: 'c', status: 'open' },
                { id: 'x', selectedText: 's', comment: 'c', status: 'closed' },
                { id: 'x', selectedText: 5, comment: 'c', status: 'open' },
                { id: 'x', selectedText: 's', status: 'open' },
                null, 'str', [1],
                { id: 'x', selectedText: null, anchorText: 'fallback', comment: 'c', status: 'open' },
            ]) },
            { op: 'comments', ws: WS, id: 'doc-aaaaaa' },
            { op: 'setComments', ws: WS, id: 'doc-aaaaaa', comments: 'seen' },
            { op: 'tree' },
            { op: 'write', path: canvasRel(WS, 'artifacts', 'doc-aaaaaa', 'comments.json'), content: '{"not":"array"}' },
            { op: 'comments', ws: WS, id: 'doc-aaaaaa' },
            { op: 'write', path: canvasRel(WS, 'artifacts', 'doc-aaaaaa', 'comments.json'), content: '[1,' },
            { op: 'comments', ws: WS, id: 'doc-aaaaaa' },
            { op: 'setComments', ws: WS, id: 'doc-aaaaaa', comments: [] },
            { op: 'comments', ws: WS, id: 'doc-aaaaaa' },
            { op: 'tree' },
        ],
    },
    {
        name: 'corruption',
        steps: [
            { op: 'create', input: { id: 'doc-aaaaaa', workspaceId: WS, title: 'Doc', content: 'one' } },
            { op: 'update', ws: WS, id: 'doc-aaaaaa', input: { content: 'two', editor: 'user' } },
            { op: 'create', input: { id: 'kql-aaaaaa', workspaceId: WS, title: 'K', content: '{}', type: 'kusto' } },
            { op: 'rm', path: canvasRel(WS, 'artifacts', 'doc-aaaaaa', 'artifact.md') },
            { op: 'get', ws: WS, id: 'doc-aaaaaa' },
            { op: 'rm', path: canvasRel(WS, 'artifacts', 'doc-aaaaaa', 'versions/2.json') },
            { op: 'get', ws: WS, id: 'doc-aaaaaa' },
            { op: 'write', path: canvasRel(WS, 'artifacts', 'doc-aaaaaa', 'versions/2.json'), content: '{"content": 42}' },
            { op: 'get', ws: WS, id: 'doc-aaaaaa' },
            { op: 'write', path: canvasRel(WS, 'artifacts', 'doc-aaaaaa', 'versions/2.json'), content: 'null' },
            { op: 'get', ws: WS, id: 'doc-aaaaaa' },
            { op: 'write', path: canvasRel(WS, 'artifacts', 'doc-aaaaaa', 'versions/7.json'), content: 'garbage' },
            { op: 'write', path: canvasRel(WS, 'artifacts', 'doc-aaaaaa', 'versions/.tmp-3.json-deadbeef'), content: 'partial' },
            { op: 'write', path: canvasRel(WS, 'artifacts', 'doc-aaaaaa', 'versions/notes.txt'), content: 'x' },
            { op: 'write', path: canvasRel(WS, 'artifacts', 'doc-aaaaaa', 'versions/01.json'), content: JSON.stringify({ revision: 1, title: 'zero-padded', editor: 'ai', updatedAt: 'z' }) },
            { op: 'versions', ws: WS, id: 'doc-aaaaaa' },
            { op: 'version', ws: WS, id: 'doc-aaaaaa', revision: 7 },
            { op: 'write', path: canvasRel(WS, 'canvases', 'kql-aaaaaa', 'canvas.json'), content: '{' },
            { op: 'list', ws: WS },
            { op: 'get', ws: WS, id: 'kql-aaaaaa' },
            { op: 'write', path: canvasRel(WS, 'canvases', 'kql-aaaaaa', 'canvas.json'), content: 'null' },
            { op: 'list', ws: WS },
            { op: 'write', path: canvasRel(WS, 'canvases', 'kql-aaaaaa', 'canvas.json'), content: '[1]' },
            { op: 'list', ws: WS },
            { op: 'write', path: canvasRel(WS, 'canvases', 'kql-aaaaaa', 'canvas.json'), content: '{"id":"kql-aaaaaa","type":"unknown"}' },
            { op: 'list', ws: WS },
            { op: 'listArtifactsAsync', ws: WS },
            { op: 'write', path: canvasRel(WS, 'canvases', 'kql-aaaaaa', 'canvas.json'), content: JSON.stringify({ id: 'kql-aaaaaa', workspaceId: WS, title: 'Legacy', type: 'kusto', revision: 4, createdAt: '2020-01-01T00:00:00.000Z', updatedAt: '2020-01-02T00:00:00.000Z', lastEditor: 'ai', note: 'kept' }, null, 2) },
            { op: 'list', ws: WS },
            { op: 'update', ws: WS, id: 'kql-aaaaaa', input: { content: 'after legacy', editor: 'user' } },
            { op: 'get', ws: WS, id: 'kql-aaaaaa' },
            { op: 'write', path: canvasRel(WS, 'canvases', 'kql-aaaaaa', 'canvas.json'), content: JSON.stringify({ id: 'kql-aaaaaa', workspaceId: WS, title: 'Str', type: 'kusto', revision: '9', createdAt: 'c', updatedAt: 'u', lastEditor: 'ai' }) },
            { op: 'get', ws: WS, id: 'kql-aaaaaa' },
            { op: 'update', ws: WS, id: 'kql-aaaaaa', input: { content: 'string revision', editor: 'user', expectedRevision: '9' } },
            { op: 'versions', ws: WS, id: 'kql-aaaaaa' },
            { op: 'mkdir', path: 'repos/ws-one/artifacts/Not-Valid' },
            { op: 'mkdir', path: 'repos/ws-one/artifacts/no-descriptor' },
            { op: 'write', path: 'repos/ws-one/artifacts/stray-file', content: 'x' },
            { op: 'list', ws: WS },
            { op: 'tree' },
        ],
    },
    {
        name: 'legacy-artifact-move',
        steps: [
            { op: 'write', path: canvasRel(WS, 'canvases', 'old-md-aaaaaa', 'canvas.json'), content: JSON.stringify({ id: 'old-md-aaaaaa', workspaceId: WS, title: 'Old', type: 'markdown', revision: 1, createdAt: '2020-01-01T00:00:00.000Z', updatedAt: '2020-01-01T00:00:00.000Z', lastEditor: 'ai' }, null, 2) },
            { op: 'write', path: canvasRel(WS, 'canvases', 'old-md-aaaaaa', 'artifact.md'), content: 'old body' },
            { op: 'write', path: canvasRel(WS, 'canvases', 'old-md-aaaaaa', 'comments.json'), content: JSON.stringify([comment('44444444-4444-4444-8444-444444444444')]) },
            { op: 'write', path: canvasRel(WS, 'canvases', 'old-svg-bbbbbb', 'canvas.json'), content: JSON.stringify({ id: 'old-svg-bbbbbb', workspaceId: WS, title: 'Old2', type: 'html', revision: 2, createdAt: '2020-01-01T00:00:00.000Z', updatedAt: '2020-01-03T00:00:00.000Z', lastEditor: 'user', processId: 'p9' }, null, 2) },
            { op: 'write', path: canvasRel(WS, 'canvases', 'old-svg-bbbbbb', 'artifact.md'), content: '<b>x</b>' },
            { op: 'write', path: canvasRel(WS, 'canvases', 'clash-cccccc', 'canvas.json'), content: JSON.stringify({ id: 'clash-cccccc', workspaceId: WS, title: 'Clash', type: 'code', revision: 1, createdAt: '2020-01-01T00:00:00.000Z', updatedAt: '2020-01-01T00:00:00.000Z', lastEditor: 'ai' }) },
            { op: 'write', path: canvasRel(WS, 'canvases', 'clash-cccccc', 'artifact.md'), content: 'runtime copy' },
            { op: 'write', path: canvasRel(WS, 'artifacts', 'clash-cccccc', 'canvas.json'), content: JSON.stringify({ id: 'clash-cccccc', workspaceId: WS, title: 'Clash artifact', type: 'code', revision: 1, createdAt: '2020-01-01T00:00:00.000Z', updatedAt: '2020-01-01T00:00:00.000Z', lastEditor: 'ai' }) },
            { op: 'write', path: canvasRel(WS, 'artifacts', 'clash-cccccc', 'artifact.md'), content: 'artifact copy' },
            { op: 'write', path: canvasRel(WS, 'canvases', 'ext-dddddd', 'canvas.json'), content: JSON.stringify({ id: 'ext-dddddd', workspaceId: WS, title: 'Raw ext', type: 'extension', revision: 1 }) },
            { op: 'write', path: canvasRel(WS, 'canvases', 'ext-dddddd', 'extension/attached'), content: 'x' },
            { op: 'get', ws: WS, id: 'old-md-aaaaaa' },
            { op: 'comments', ws: WS, id: 'old-md-aaaaaa' },
            { op: 'list', ws: WS },
            { op: 'get', ws: WS, id: 'clash-cccccc' },
            { op: 'find', id: 'old-svg-bbbbbb' },
            { op: 'tree' },
            { op: 'delete', ws: WS, id: 'clash-cccccc' },
            { op: 'delete', ws: WS, id: 'clash-cccccc' },
            { op: 'delete', ws: WS, id: 'missing-000000' },
            { op: 'delete', ws: WS, id: 'Bad ID' },
            { op: 'list', ws: WS },
            { op: 'tree' },
        ],
    },
    {
        name: 'move-process-records',
        steps: [
            { op: 'create', input: { id: 'a-aaaaaa', workspaceId: WS, title: 'A', content: 'a', processId: 'p1' } },
            { op: 'create', input: { id: 'b-bbbbbb', workspaceId: WS, title: 'B', content: '{}', type: 'kusto', processId: 'p1' } },
            { op: 'create', input: { id: 'c-cccccc', workspaceId: WS, title: 'C', content: 'c', processId: 'p2' } },
            { op: 'create', input: { id: 'd-dddddd', workspaceId: WS, title: 'D', content: 'd' } },
            { op: 'create', input: { id: 'e-eeeeee', workspaceId: 'ws-two', title: 'E', content: 'e', processId: 'p1' } },
            { op: 'create', input: { id: 'e-eeeeee', workspaceId: WS, title: 'E clash', content: 'e', processId: 'p1' } },
            { op: 'setComments', ws: WS, id: 'a-aaaaaa', comments: [comment('55555555-5555-4555-8555-555555555555')] },
            { op: 'move', from: WS, to: WS, processIds: ['p1'] },
            { op: 'move', from: WS, to: 'ws-two', processIds: [] },
            { op: 'move', from: WS, to: 'ws-two', processIds: ['p1', 'p3'] },
            { op: 'list', ws: WS },
            { op: 'list', ws: 'ws-two' },
            { op: 'comments', ws: 'ws-two', id: 'a-aaaaaa' },
            { op: 'find', id: 'e-eeeeee' },
            { op: 'tree' },
        ],
    },
    {
        name: 'extension-runtime',
        steps: [
            { op: 'create', input: { id: 'ext-aaaaaa', workspaceId: WS, title: 'Ext', content: '{"a":1}', type: 'copilot-extension', processId: 'p1' } },
            { op: 'update', ws: WS, id: 'ext-aaaaaa', input: { content: '{"a":2}', editor: 'ai' } },
            { op: 'versions', ws: WS, id: 'ext-aaaaaa' },
            { op: 'version', ws: WS, id: 'ext-aaaaaa', revision: 1 },
            { op: 'listArtifacts', ws: WS },
            { op: 'list', ws: WS },
        ],
    },
    {
        name: 'version-meta',
        steps: versionHeads.map((content, i) => ({ op: 'versionMeta', content, index: i })),
    },
    {
        name: 'unix-io-failures',
        unixOnly: true,
        steps: [
            { op: 'create', input: { id: 'doc-aaaaaa', workspaceId: WS, title: 'Doc', content: 'one' } },
            { op: 'rm', path: canvasRel(WS, 'artifacts', 'doc-aaaaaa', 'artifact.md') },
            { op: 'mkdir', path: canvasRel(WS, 'artifacts', 'doc-aaaaaa', 'artifact.md') },
            { op: 'get', ws: WS, id: 'doc-aaaaaa' },
            { op: 'mkdir', path: canvasRel(WS, 'artifacts', 'doc-aaaaaa', 'versions/5.json') },
            { op: 'versions', ws: WS, id: 'doc-aaaaaa' },
            { op: 'rm', path: canvasRel(WS, 'artifacts', 'doc-aaaaaa', 'comments.json') },
            { op: 'mkdir', path: canvasRel(WS, 'artifacts', 'doc-aaaaaa', 'comments.json') },
            { op: 'comments', ws: WS, id: 'doc-aaaaaa' },
            { op: 'update', ws: WS, id: 'doc-aaaaaa', input: { content: 'two', editor: 'ai' } },
            { op: 'tree' },
            { op: 'symlink', target: 'outside', path: 'repos/ws-one/artifacts/link-aaaaaa' },
            { op: 'write', path: 'outside/canvas.json', content: JSON.stringify({ id: 'link-aaaaaa', workspaceId: WS, title: 'L', type: 'markdown', revision: 1, createdAt: 'c', updatedAt: 'u', lastEditor: 'ai' }) },
            { op: 'delete', ws: WS, id: 'link-aaaaaa' },
            { op: 'write', path: 'repos/ws-one/canvases/ext-bbbbbb/canvas.json', content: JSON.stringify({ id: 'ext-bbbbbb', type: 'extension' }) },
            { op: 'rm', path: 'repos/ws-one/canvases/ext-bbbbbb' },
            { op: 'mkdir', path: 'ext-real' },
            { op: 'write', path: 'ext-real/canvas.json', content: JSON.stringify({ id: 'ext-bbbbbb', type: 'extension' }) },
            { op: 'symlink', target: 'ext-real', path: 'repos/ws-one/canvases/ext-bbbbbb' },
            { op: 'list', ws: WS },
            { op: 'rm', path: 'repos/ws-one/canvases/ext-bbbbbb' },
            { op: 'rename', from: 'ext-real', path: 'repos/ws-one/canvases/ext-bbbbbb' },
            { op: 'list', ws: WS },
            { op: 'tree' },
        ],
    },
];

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

const logs = [];
m.setServerLogger(pino({ level: 'warn' }, { write: (line) => { logs.push(JSON.parse(line)); } }));

function takeReports() {
    const out = logs.splice(0).filter(e => e.component === 'canvas-store').map(e => {
        const r = { workspaceId: e.workspaceId, role: e.role, errorClass: e.errorClass };
        if (e.canvasId) r.canvasId = e.canvasId;
        if (e.file) r.file = e.file;
        if (e.errorCode) r.errorCode = e.errorCode;
        return r;
    });
    return out;
}

let dataDir = '';
const ISO = /\b(20[2-9]\d)-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\b/g;
function normalize(value) {
    if (typeof value === 'string') {
        let s = value.split(dataDir).join('<data>').replace(/\\/g, '/');
        s = s.replace(/(\.tmp-[^'/]*-)[0-9a-f]{8}/g, '$1<rand>');
        s = s.replace(/(generated-title-)[0-9a-f]{6}/g, '$1<rand>');
        s = s.replace(ISO, (all, year) => (Number(year) >= 2025 ? '<now>' : all));
        return s;
    }
    if (Array.isArray(value)) return value.map(normalize);
    if (value && typeof value === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(value)) out[k] = normalize(v);
        return out;
    }
    return value;
}

function tree(dir, prefix = '') {
    const out = [];
    for (const name of fs.readdirSync(dir).sort()) {
        const full = path.join(dir, name);
        const rel = prefix ? `${prefix}/${name}` : name;
        const stat = fs.lstatSync(full);
        if (stat.isSymbolicLink()) out.push([rel, '<link>']);
        else if (stat.isDirectory()) { out.push([`${rel}/`, null]); out.push(...tree(full, rel)); }
        else out.push([rel, fs.readFileSync(full, 'utf8')]);
    }
    return out;
}

function errorOf(fn) {
    try { return { value: fn() }; } catch (error) { return { error: error.message }; }
}

async function runStep(store, step) {
    const abs = (rel) => path.join(dataDir, ...rel.split('/'));
    switch (step.op) {
        case 'create': {
            return errorOf(() => store.createCanvas(step.input));
        }
        case 'update': return errorOf(() => store.updateCanvas(step.ws, step.id, step.input));
        case 'get': return { value: store.getCanvas(step.ws, step.id) };
        case 'list': return { value: store.listCanvases(step.ws, step.processId ? { processId: step.processId } : undefined) };
        case 'listArtifacts': return { value: store.listArtifacts(step.ws, step.processId ? { processId: step.processId } : undefined) };
        case 'listArtifactsAsync': return { value: await store.listArtifactsAsync(step.ws, step.processId ? { processId: step.processId } : undefined) };
        case 'versions': return { value: store.listVersions(step.ws, step.id) };
        case 'version': return { value: store.getVersion(step.ws, step.id, step.revision) };
        case 'comments': return { value: store.readComments(step.ws, step.id) };
        case 'setComments': {
            let seen = null;
            const value = store.updateComments(step.ws, step.id, (comments) => {
                seen = comments;
                return step.comments === 'seen' ? comments : step.comments;
            });
            return { value, seen };
        }
        case 'delete': return errorOf(() => { store.deleteCanvas(step.ws, step.id); return null; });
        case 'move': return errorOf(() => store.moveProcessRecords(step.from, step.to, new Set(step.processIds)));
        case 'find': return { value: store.findWorkspaceIds(step.id) };
        case 'write': fs.mkdirSync(path.dirname(abs(step.path)), { recursive: true }); fs.writeFileSync(abs(step.path), step.content); return {};
        case 'mkdir': fs.mkdirSync(abs(step.path), { recursive: true }); return {};
        case 'rm': fs.rmSync(abs(step.path), { recursive: true, force: true }); return {};
        case 'rename': fs.renameSync(abs(step.from), abs(step.path)); return {};
        case 'symlink': fs.mkdirSync(abs(step.target), { recursive: true }); fs.mkdirSync(path.dirname(abs(step.path)), { recursive: true }); fs.symlinkSync(abs(step.target), abs(step.path)); return {};
        case 'tree': return { value: tree(dataDir) };
        case 'versionMeta': {
            const file = path.join(dataDir, `${step.index}.json`);
            fs.writeFileSync(file, step.content);
            // V8's JSON.parse wording is not part of the contract; its class is.
            try { return { value: m.readVersionMeta(file) }; } catch (error) { return { error: error.constructor.name }; }
        }
        default: throw new Error(`unknown op ${step.op}`);
    }
}

/** Indented JSON, with arrays of plain values (Kusto rows) kept on one line. */
function write(value, indent) {
    const flat = (v) => v === null || typeof v !== 'object' || (Array.isArray(v) && v.every(x => x === null || typeof x !== 'object'));
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    const inner = `${indent} `;
    if (Array.isArray(value)) {
        if (value.length === 0) return '[]';
        if (value.every(flat)) return JSON.stringify(value);
        return `[\n${value.map(v => inner + write(v, inner)).join(',\n')}\n${indent}]`;
    }
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return '{}';
    return `{\n${entries.map(([k, v]) => `${inner}${JSON.stringify(k)}: ${write(v, inner)}`).join(',\n')}\n${indent}}`;
}

async function main() {
    const golden = {
        isValidCanvasId: ids.map(id => [id, m.isValidCanvasId(id)]),
        normalizeCanvasLanguage: languages.map(l => [l, m.normalizeCanvasLanguage(l) ?? null]),
        generateCanvasIdPrefix: titles.map(t => [t, m.generateCanvasId(t).slice(0, -6)]),
        hasEncodedPathEscape: encoded.map(p => [p, m.hasEncodedPathEscape(p)]),
        isSafeCanvasFilePath: filePaths.map(p => [p, m.isSafeCanvasFilePath(p)]),
        normaliseExcalidrawScene: scenes.map(s => ({ ...s, result: m.normaliseExcalidrawScene('raw' in s ? s.raw : s.object) })),
        parseKustoState: kustoContents.map(c => ({ content: c ?? null, state: m.parseKustoState(c) })),
        createEmptyKustoState: kustoSeeds.map(seed => ({ seed: seed ?? null, state: m.createEmptyKustoState(seed) })),
        scenarios: [],
    };
    for (const scenario of scenarios) {
        dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-golden-')));
        const store = new m.CanvasStore(dataDir);
        takeReports();
        const steps = [];
        for (const step of scenario.steps) {
            const result = await runStep(store, step);
            const reports = takeReports();
            if (step.quiet && !result.error && reports.length === 0) { steps.push({ ...step, quiet: true }); continue; }
            steps.push(normalize({ ...step, ...result, reports }));
        }
        fs.rmSync(dataDir, { recursive: true, force: true });
        golden.scenarios.push({ name: scenario.name, ...(scenario.unixOnly ? { unixOnly: true } : {}), steps });
    }
    fs.writeFileSync(path.join(__dirname, 'golden.json'), `${write(golden, '')}\n`);
}

main().catch(error => { console.error(error); process.exit(1); });

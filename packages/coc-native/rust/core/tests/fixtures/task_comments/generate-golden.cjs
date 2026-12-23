#!/usr/bin/env node
// Records what coc's pre-port task and diff comment code answered, as
// golden.json: `packages/coc/src/server/tasks/comments/*.ts` at commit
// 9231ba25, before the Rust port. Build that commit's coc server, then:
//   NODE_PATH=<repo>/node_modules node generate-golden.cjs golden.json <built server dir>
// Ids and clocks are fixed so the records are stable. Every step of a store
// scenario records its answer; the documents rows are recorded at the end.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const out = path.resolve(process.argv[2] || 'golden.json');
const server = path.resolve(process.argv[3]);

const NOW = '2026-01-02T03:04:05.678Z';
let uuids = 0;
crypto.randomUUID = () => `uuid-${++uuids}`;
const RealDate = Date;
global.Date = class extends RealDate {
    constructor(...args) { if (args.length === 0) super(NOW); else super(...args); }
};

const { NativeDatabase, createAnchorData, resolveTaskRoot } = require('@plusplusoneplusplus/coc-native');
const load = name => require(path.join(server, 'tasks/comments', name));
const { isValidWorkspaceId } = load('base-comments-manager.js');
const { isValidStorageKey, hashDiffContext, DiffCommentsManager } = load('diff-comments-manager.js');
const { TaskCommentsManager } = load('task-comments-manager.js');
const { createTaskCommentKind } = load('task-comments-handler.js');
const { createDiffCommentKind } = load('diff-comments-handler.js');
const { relocateCommentsIfNeeded } = load('task-comments-relocation.js');

const golden = { now: NOW };

// --------------------------------------------------------------------------
// Keys
// --------------------------------------------------------------------------
const hex = 'a1'.repeat(32);
golden.workspaceId = ['ws1', 'ws-kss_6A', '', '..', 'a..b', '../etc', 'ws/bad', 'ws\\bad', 'ws id', 'é', 'ws\n', '-', '_'].map(input => ({ input, output: isValidWorkspaceId(input) }));
golden.diffKey = [hex, hex.toUpperCase(), hex.slice(1), hex + '0', '', 'g'.repeat(64), hex + '\n'].map(input => ({ input, output: isValidStorageKey(input) }));
const context = (over = {}) => ({ repositoryId: 'repo', oldRef: 'aaa', newRef: 'bbb', filePath: 'src/a.ts', ...over });
golden.diffHash = [context(), context({ newRef: 'working-tree' }), context({ oldRef: 'x', newRef: 'working-tree' }), context({ filePath: 'src/ünï 文.ts' }), context({ repositoryId: '', oldRef: '', newRef: '', filePath: '' })]
    .map(input => ({ input, output: hashDiffContext(input) }));

// --------------------------------------------------------------------------
// Ask AI prompts
// --------------------------------------------------------------------------
const taskKind = createTaskCommentKind('/data', undefined, { getDatabase: () => new NativeDatabase(':memory:') });
const diffKind = createDiffCommentKind(undefined, { getDatabase: () => new NativeDatabase(':memory:') });
const docComments = [
    { selectedText: 'some text', filePath: 'plan/a.md', comment: 'why?' },
    { selectedText: '', comment: '' },
    { selectedText: 'has {{braces}} and "quotes"', filePath: 'b.md', comment: 'line\nbreak 文 😀' },
];
const diffComments = [
    { selectedText: 'const a = 1;', comment: 'rename', context: context() },
    { selectedText: '', scope: 'file', comment: '', context: context({ newRef: 'working-tree' }) },
    { selectedText: 'x {{file}}', comment: 'c', context: context({ filePath: 'ü.ts' }) },
];
const documentContext = { surroundingLines: 'before\nafter', nearestHeading: '## Heading', allHeadings: ['# One', '## Two'], filePath: 'ctx.md' };
const bodies = [
    { question: 'What is this?' },
    { question: 'Default', customQuestion: 'Mine?' },
    { question: 'Default', customQuestion: '' },
    { commandId: 'nope', question: 'Q' },
    { commandId: '', question: 'Q' },
    ...['clarify', 'go-deeper', 'custom'].flatMap(commandId => [
        { commandId, question: 'Q' },
        { commandId, question: 'Q', customQuestion: 'Is {{selection}} in {{file}} right?' },
        { commandId, question: 'Q', customQuestion: 'Plain ask', documentContext },
        { commandId, question: 'Q', customQuestion: '{{heading}}|{{context}}|{{headings}}|{{unknown}}|{{file}}|{{ not }}', documentContext },
        { commandId, question: 'Q', customQuestion: '{{heading}}|{{context}}|{{headings}}', documentContext: { nearestHeading: null, allHeadings: [] } },
    ]),
];
golden.ask = [];
for (const [diff, kind, comments] of [[false, taskKind, docComments], [true, diffKind, diffComments]]) {
    for (const comment of comments) for (const body of bodies) golden.ask.push({ diff, comment, body, output: kind.askAIPrompt(comment, body) });
}

// --------------------------------------------------------------------------
// Store scenarios
// --------------------------------------------------------------------------
const q = params => new URLSearchParams(params ?? {});
const plain = v => (v === undefined ? null : JSON.parse(JSON.stringify(v)));

async function scenario(diff, name, rows, steps) {
    const db = new NativeDatabase(':memory:');
    const enqueued = [];
    const bridge = {
        getOrCreateBridge: () => {},
        registry: { getQueueForRepo: () => ({ enqueue: input => { enqueued.push(input); return 'task-1'; } }) },
    };
    const store = { getDatabase: () => db, getWorkspaces: async () => [{ id: 'ws', rootPath: '/repo' }] };
    const kind = diff ? createDiffCommentKind(bridge, store) : createTaskCommentKind('/data', bridge, store);
    const manager = diff ? new DiffCommentsManager(db) : new TaskCommentsManager(db);
    const collection = diff ? 'diff-comments' : 'tasks-comments';
    for (const [ws, id, json] of rows) db.prepare('INSERT INTO documents (collection, workspace_id, id, json, updated_at) VALUES (?, ?, ?, ?, 1)').run(collection, ws, id, json);
    uuids = 0;
    const record = [];
    for (const step of steps) {
        const ws = step.ws ?? 'ws';
        const query = q(step.query);
        let output;
        switch (step.op) {
            case 'read': output = await kind.read({ wsId: ws, key: step.key, query }); break;
            case 'write': output = await kind.write({ wsId: ws, key: step.key, query }, step.comments); break;
            case 'create': output = await kind.create(ws, step.key, query, step.body); break;
            case 'add': output = await manager.addComment(ws, step.fields.context, step.fields); break;
            case 'update': output = await manager.updateComment(ws, step.key, step.id, step.updates); break;
            case 'listAll': output = await kind.listAll(ws, query); break;
            case 'counts': output = await kind.counts(ws, query); break;
            case 'totals': output = await kind.totals(ws, query); break;
            case 'resolve': {
                enqueued.length = 0;
                const answer = await kind.resolve(ws, step.key, query, step.body);
                output = enqueued.length ? { answer, input: enqueued[0] } : { answer };
                break;
            }
            default: throw new Error(step.op);
        }
        record.push({ ...step, output: plain(output) });
    }
    const documents = db.prepare('SELECT workspace_id, id, json FROM documents WHERE collection = ? ORDER BY workspace_id, id').all(collection)
        .map(r => [r.workspace_id, r.id, r.json]);
    db.close();
    const taskRoot = resolveTaskRoot({ dataDir: '/data', rootPath: '/repo', workspaceId: 'ws' }).absolutePath;
    return { diff, name, taskRoot, rows, steps: record, documents };
}

const selection = (line = 3) => ({ startLine: line, startColumn: 1, endLine: line, endColumn: 5 });
const taskBody = (over = {}) => ({ filePath: 'a.md', selection: selection(), selectedText: 'text', comment: 'fix', ...over });
const diffSelection = { diffLineStart: 4, diffLineEnd: 5, side: 'added', startColumn: 0, endColumn: 9 };
const diffBody = (over = {}, ctx = {}) => ({ context: context(ctx), selection: diffSelection, selectedText: 'code', comment: 'fix', ...over });
const without = (body, key) => { const copy = { ...body }; delete copy[key]; return copy; };
const sha = text => crypto.createHash('sha256').update(text).digest('hex');
const K = hashDiffContext(context());
const K2 = hashDiffContext(context({ filePath: 'src/b.ts' }));
const WT = hashDiffContext(context({ newRef: 'working-tree' }));

async function stores() {
    const scenarios = [];
    scenarios.push(await scenario(false, 'task create, update, counts', [
        ['ws', sha('.vscode/tasks/old.md'), JSON.stringify({ comments: [{ id: 'o1', filePath: 'old.md', status: 'open' }] })],
        ['ws', sha('nopath.md'), JSON.stringify({ comments: [{ id: 'n1' }] })],
        ['ws', sha('nolist.md'), '{}'],
        ['ws', sha('17'), JSON.stringify({ comments: [{ id: 's1', filePath: '17' }] })],
    ], [
        { op: 'create', body: taskBody() },
        { op: 'create', key: '', body: taskBody() },
        ...['filePath', 'selection', 'selectedText', 'comment'].flatMap(field => [
            { op: 'create', key: 'a.md', body: without(taskBody(), field) },
            { op: 'create', key: 'a.md', body: taskBody({ [field]: null }) },
        ]),
        { op: 'create', key: 'a.md', body: taskBody({ selectedText: '', comment: '' }) },
        { op: 'create', key: 'a.md', body: taskBody({ id: 'mine', status: 'resolved', extra: { 2: 'b', 1: 'a' }, tags: ['x'], author: 'Ana', category: 'bug' }) },
        { op: 'create', key: 'dir/ü 文.md', body: taskBody({ filePath: 'dir/ü 文.md', status: '' }) },
        { op: 'create', key: 'old.md', body: taskBody({ filePath: 'old.md' }) },
        { op: 'read', key: 'a.md' },
        { op: 'read', key: 'old.md' },
        { op: 'read', key: 'missing.md' },
        { op: 'read', key: 'nolist.md' },
        { op: 'read', ws: 'other', key: 'a.md' },
        { op: 'update', key: 'a.md', id: 'uuid-2', updates: { status: 'resolved', id: 'no', createdAt: 'no', updatedAt: 'no', extra: 1 } },
        { op: 'update', key: 'a.md', id: 'nope', updates: { status: 'resolved' } },
        { op: 'update', key: 'missing.md', id: 'uuid-1', updates: {} },
        { op: 'counts' },
        { op: 'counts', ws: 'other' },
        { op: 'write', key: 'dir/ü 文.md', comments: [] },
        { op: 'write', key: 'new.md', comments: [{ id: 'w1', filePath: 'new.md', n: 1.5, u: '\u2028' }] },
        { op: 'counts' },
    ]));

    const seeded = [
        { ...taskBody({ comment: 'late', selection: selection(9), author: ' Ana ', tags: ['a', ' '], category: 'bug', aiResponse: 'Earlier' }), id: 't1', status: 'open' },
        { ...taskBody({ comment: 'early', selection: selection(2), replies: [{ id: 'r', author: 'Bo', text: 'hm' }] }), id: 't2', status: 'open' },
        { ...taskBody({ comment: 'done' }), id: 't3', status: 'resolved' },
    ];
    scenarios.push(await scenario(false, 'task resolve', [
        ['ws', sha('plan/a.md'), JSON.stringify({ comments: seeded })],
        ['ws', sha('done.md'), JSON.stringify({ comments: [seeded[2]] })],
    ], [
        { op: 'resolve', body: { documentContent: '# doc' } },
        { op: 'resolve', key: '', body: { documentContent: '# doc' } },
        { op: 'resolve', key: 'plan/a.md', body: {} },
        { op: 'resolve', key: 'plan/a.md', body: { documentContent: '' } },
        { op: 'resolve', key: 'plan/a.md', body: { documentContent: 5 } },
        { op: 'resolve', key: 'done.md', body: { documentContent: '# doc' } },
        { op: 'resolve', key: 'plan/a.md', body: { documentContent: '# doc', commentId: 'nope' } },
        { op: 'resolve', key: 'plan/a.md', body: { documentContent: '# doc', commentId: '' } },
        { op: 'resolve', key: 'plan/a.md', body: { documentContent: '# doc' } },
        { op: 'resolve', key: 'plan/a.md', body: { documentContent: '# doc', commentId: 7 } },
        { op: 'resolve', key: 'plan/a.md', body: { documentContent: '# doc', commentId: 't3', userContext: ' Be brief ', skills: ['impl', 'draft'] } },
        { op: 'resolve', key: 'plan/a.md', body: { documentContent: '# doc', skills: 'impl', userContext: '' } },
        { op: 'resolve', key: 'plan/a.md', body: { documentContent: '# doc', skills: [] } },
    ]));

    scenarios.push(await scenario(true, 'diff create, list, counts, totals', [], [
        { op: 'create', body: {} },
        { op: 'create', body: { context: 'x' } },
        ...['repositoryId', 'oldRef', 'newRef', 'filePath'].map(field => ({ op: 'create', body: diffBody({}, { [field]: 5 }) })),
        { op: 'create', body: diffBody({ scope: 'line' }) },
        { op: 'create', body: diffBody({ scope: null }) },
        { op: 'create', body: diffBody({ scope: 'file' }) },
        ...['selection', 'selectedText', 'comment'].flatMap(field => [
            { op: 'create', body: without(diffBody(), field) },
            { op: 'create', body: diffBody({ [field]: null }) },
        ]),
        { op: 'create', body: diffBody() },
        { op: 'create', key: 'ignored', body: diffBody({ status: 'resolved', author: 'Ana', tags: ['t'], replies: [{ id: 'r1', text: 'x' }], aiResponse: 'A', extra: 'dropped', id: 'mine' }) },
        { op: 'create', body: { context: context({ filePath: 'src/b.ts' }), scope: 'file', selection: null, selectedText: 'dropped', comment: 'whole', tags: null } },
        { op: 'create', body: { context: context({ filePath: 'src/b.ts' }), scope: 'file', comment: '' } },
        { op: 'create', body: diffBody({}, { newRef: 'working-tree', extra: 1 }) },
        { op: 'create', body: diffBody({}, { oldRef: 'zzz', newRef: 'ccc' }) },
        { op: 'add', fields: diffBody({ status: 'open', author: 'AI' }) },
        { op: 'add', fields: diffBody({ status: 'open' }, { newRef: 'working-tree', filePath: 'w.ts' }) },
        { op: 'read', key: K },
        { op: 'read', key: WT },
        { op: 'read', key: 'f'.repeat(64) },
        { op: 'update', key: K, id: 'uuid-1', updates: { status: 'resolved' } },
        ...[{}, { oldRef: 'aaa' }, { newRef: 'bbb' }, { oldRef: 'aaa', newRef: 'bbb' }, { oldRef: 'zzz', newRef: 'bbb' }, { oldRef: '', newRef: 'bbb' }, { newRef: 'ccc' }].map(query => ({ op: 'listAll', query })),
        ...[{}, { oldRef: 'aaa' }, { newRef: 'bbb' }, { oldRef: 'aaa', newRef: 'bbb' }, { newRef: '' }, { status: 'open' }, { status: 'open, resolved,' }, { status: ',' }, { newRef: 'bbb', status: 'resolved' }].map(query => ({ op: 'counts', query })),
        ...[{}, { commits: '' }, { commits: 'bbb' }, { commits: 'bbb,ccc, working-tree,none' }, { commits: 'bbb,bbb', status: 'open' }].map(query => ({ op: 'totals', query })),
    ]));

    const diffSeed = (id, over = {}, ctx = {}) => ({ id, ...diffBody({ status: 'open', ...over }, ctx) });
    scenarios.push(await scenario(true, 'diff resolve', [
        ['ws', K, JSON.stringify({ comments: [diffSeed('d1', { author: 'Ana' }), diffSeed('d2', { status: 'resolved' }), diffSeed('d3', { selection: { diffLineStart: 1 } })] })],
        ['ws', K2, JSON.stringify({ comments: [{ ...without(diffSeed('d4', { scope: 'file', selectedText: '' }, { filePath: 'src/b.ts' }), 'selection') }] })],
        ['ws', WT, JSON.stringify({ comments: [diffSeed('d5', { ephemeral: true }, { newRef: 'working-tree' })] })],
    ], [
        { op: 'resolve', body: {} },
        { op: 'resolve', body: { oldRef: 'aaa' } },
        { op: 'resolve', body: { oldRef: '', newRef: 'bbb' } },
        { op: 'resolve', body: { oldRef: 'aaa', newRef: 'bbb' } },
        { op: 'resolve', body: { oldRef: 'aaa', newRef: 'bbb', filePath: 'src/a.ts', userContext: 'Keep it small', skills: ['impl'] } },
        { op: 'resolve', body: { oldRef: 'aaa', newRef: 'bbb', filePath: '' } },
        { op: 'resolve', body: { oldRef: 'aaa', newRef: 'bbb', filePath: 'none.ts' } },
        { op: 'resolve', body: { oldRef: 'aaa', newRef: 'bbb', commentId: 'd3' } },
        { op: 'resolve', body: { oldRef: 'aaa', newRef: 'bbb', commentId: 'd2' } },
        { op: 'resolve', body: { oldRef: 'aaa', newRef: 'bbb', commentId: 'd5' } },
        { op: 'resolve', body: { oldRef: 'aaa', newRef: 'bbb', commentId: 'nope' } },
        { op: 'resolve', body: { oldRef: 'aaa', newRef: 'working-tree' } },
    ]));
    return scenarios;
}

// --------------------------------------------------------------------------
// Relocation
// --------------------------------------------------------------------------
async function relocations() {
    const before = '# Title\n\nFirst paragraph with alpha beta.\nSecond line has gamma 文字 😀 delta.\n\n## End\nLast words here.\n';
    const at = (id, startLine, startColumn, endLine, endColumn, over = {}) => ({
        id, filePath: 'a.md', selection: { startLine, startColumn, endLine, endColumn }, selectedText: 'x', comment: 'c', status: 'open',
        anchor: createAnchorData(before, startLine, endLine, startColumn, endColumn), ...over,
    });
    const comments = [at('a', 3, 22, 3, 27), at('b', 4, 17, 4, 28), at('c', 3, 1, 4, 12), at('d', 7, 1, 7, 5), without(at('e', 3, 1, 3, 6), 'anchor'), at('f', 3, 1, 3, 6, { anchor: null })];
    const contents = [
        before,
        `intro\n\nmore\n${before}`,
        before.replace('alpha', 'ALPHA').replace('gamma', 'gemma'),
        before.replace('First paragraph with alpha beta.\n', ''),
        before.replace(/\n/g, '\r\n'),
        'alpha\nalpha\nFirst paragraph with alpha beta.\nalpha',
        '', '   \n', 'nothing alike',
    ];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-relocate-'));
    const records = [];
    for (const content of contents) {
        fs.writeFileSync(path.join(dir, 'a.md'), content);
        let written = null;
        await relocateCommentsIfNeeded({ writeComments: async (_ws, _path, list) => { written = plain(list); } }, 'ws', 'a.md', plain(comments), dir);
        records.push({ content, comments: plain(comments), output: written });
    }
    fs.rmSync(dir, { recursive: true });
    return records;
}

(async () => {
    golden.stores = await stores();
    golden.relocate = await relocations();
    fs.writeFileSync(out, JSON.stringify(golden, null, 1) + '\n');
})();

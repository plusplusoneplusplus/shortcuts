#!/usr/bin/env node
// Records what coc's pre-port storage stores answered: DocumentCollection,
// TurnPerformanceStore and ConversationToolInventoryStore, each driven by a
// list of steps over one database, and the rows they left behind.
//   node generate-golden.cjs <folder with the pre-port store files>
// The folder must sit in packages/coc/src/server (it imports '../../agents').
'use strict';
const fs = require('fs');
const path = require('path');
const { NativeDatabase } = require('@plusplusoneplusplus/coc-native');
const { initializeDatabase } = require('@plusplusoneplusplus/forge');

const folder = path.resolve(process.argv[2]);
const NOW = Date.parse('2026-06-10T00:00:00.000Z');

function load(name) {
    // Next to its source, so the packages it requires resolve from there.
    const out = path.join(folder, `${name}.cjs`);
    require('esbuild').buildSync({
        entryPoints: [path.join(folder, `${name}.ts`)], outfile: out, bundle: true, platform: 'node', format: 'cjs', packages: 'external',
    });
    return require(out);
}

/** Runs one call; keeps its answer (absent when undefined) or its message. */
function attempt(run) {
    try {
        const answer = run();
        return answer === undefined ? {} : { answer };
    } catch (error) {
        return { error: error.message };
    }
}

// Fixed pseudo-random numbers, so a rerun records the same steps.
let seed = 7;
const next = n => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
const pick = list => list[next(list.length)];

function documents() {
    const { DocumentCollection } = load('document-collection');
    const db = new NativeDatabase(':memory:');
    let now = 0;
    const collections = new Map(['things', 'others'].map(name => [name, new DocumentCollection(db, name, () => now)]));
    const values = [{ n: 1 }, { b: 1, a: 'é "q" \u2028' }, [], 'text', 0, null, { '2': 1, '1': { deep: [1.5, true] } }];
    const steps = [];
    const run = (collection, op, ...args) => {
        const target = collections.get(collection);
        if (op === 'put') now = args[3];
        const call = op === 'put' ? () => target.put(args[0], args[1], args[2]) : () => target[op](...args);
        steps.push({ collection, op, args, ...attempt(call) });
    };
    for (let i = 0; i < 400; i++) {
        const collection = pick(['things', 'others']);
        const [workspace, id] = [pick(['ws1', 'ws2', '']), pick(['a', 'b', 'B', '10', '9', 'é'])];
        const op = pick(['put', 'put', 'put', 'get', 'getCached', 'list', 'listCached', 'listCached', 'listIds', 'listWorkspaceIds', 'delete', 'deleteOlderThan']);
        if (op === 'put') run(collection, op, workspace, id, pick(values), next(1000));
        else if (op === 'deleteOlderThan') { if (next(6) === 0) run(collection, op, next(700)); }
        else if (op === 'listWorkspaceIds') run(collection, op);
        else if (op.startsWith('list')) run(collection, op, workspace);
        else run(collection, op, workspace, id);
    }
    return { steps, rows: db.prepare('SELECT * FROM documents ORDER BY collection, workspace_id, id').all() };
}

function turnPerformance() {
    const { TurnPerformanceStore } = load('turn-performance-store');
    const db = new NativeDatabase(':memory:');
    const store = new TurnPerformanceStore(db);
    const steps = [];
    const run = (op, ...args) => steps.push({ op, args, ...attempt(() => store[op](...args)) });
    const maybe = value => (next(3) === 0 ? null : value);
    for (let i = 0; i < 60; i++) {
        const processId = pick(['p1', 'p2', 'p3']);
        const turnIndex = next(4);
        run('record', {
            id: `${processId}:${turnIndex}`, processId, turnIndex,
            workspaceId: maybe('ws'), provider: maybe(pick(['claude', 'codex'])), model: maybe('m'), effortTier: maybe('high'),
            mode: maybe('ask'), kind: maybe('chat'), enqueuedAt: maybe('2026-06-01T00:00:00.000Z'),
            startedAt: new Date(NOW - next(20) * 43_200_000).toISOString(), firstOutputAt: maybe('2026-06-01T00:00:02.000Z'),
            endedAt: new Date(NOW).toISOString(), ttftMs: maybe(next(5000)), queueWaitMs: maybe(next(50)), generationMs: maybe(next(9000)),
            wallMs: next(20000), inputTokens: maybe(next(9000)), outputTokens: maybe(next(900)), totalTokens: maybe(next(9900)),
            tpsGeneration: maybe(next(1000) / 7), tpsWall: maybe(next(100)), status: pick(['completed', 'errored', 'cancelled']),
        });
        if (i % 4 === 0) {
            const query = { now: NOW };
            if (next(2)) query.days = pick([1, 2.5, 7, 0]);
            if (next(3) === 0) query.processId = pick(['p1', 'p2', 'nobody']);
            if (next(3) === 0) query.firstTurnOnly = true;
            if (next(3) === 0) query.statuses = pick([[], ['completed'], ['errored', 'cancelled']]);
            run('queryEvents', query);
        }
        if (i % 20 === 19) run('pruneOlderThan', new Date(NOW - 7 * 86_400_000).toISOString());
    }
    run('queryEvents', { now: NOW, days: 1e12 });
    run('queryEvents', { now: NOW });
    run('deleteAll');
    run('queryEvents', { now: NOW });
    return { steps };
}

function toolInventory() {
    const { ConversationToolInventoryStore } = load('conversation-tool-inventory-store');
    const db = new NativeDatabase(':memory:');
    initializeDatabase(db);
    for (const [id, workspace] of [['p1', 'ws1'], ['p2', 'ws2']]) {
        db.prepare("INSERT INTO processes (id, workspace_id, status, start_time) VALUES (?, ?, 'running', 'x')").run(id, workspace);
    }
    const store = new ConversationToolInventoryStore(db);
    const steps = [];
    const begin = (...args) => {
        const got = attempt(() => store.beginTurn(...args));
        steps.push({ op: 'begin', args, ...got });
        return got.answer;
    };
    const record = (turn, inventory) => steps.push({ op: 'record', args: [turn, inventory], ...attempt(() => store.record(turn, inventory)) });
    const get = (...args) => steps.push({ op: 'get', args, ...attempt(() => store.getForProcess(...args)) });

    const categories = [
        { source: 'builtin', status: 'complete' }, { source: 'coc', status: 'complete' },
        { source: 'mcp', status: 'partial', reason: 'Discovery incomplete.' },
    ];
    const base = {
        version: 1, provider: 'copilot', capturedAt: '2026-06-10T00:00:00.000Z', truncated: false, categories,
        tools: [
            { name: 'read', source: 'builtin', description: 'Read é.', inputSchema: { '2': 1, '1': 2, type: 'object' } },
            { name: 'list', source: 'coc', inputSchema: true, secret: 'dropped' },
            { name: 'search', source: 'mcp', serverName: 'docs' },
        ],
    };
    const all = status => categories.map(category => ({ ...category, status }));
    const tool = extra => ({ ...base, tools: [{ name: 'read', source: 'builtin', ...extra }] });
    const deep = depth => (depth === 0 ? {} : { a: deep(depth - 1) });
    const snapshots = [
        base, { ...base, tools: [] }, { ...base, truncated: true }, { ...base, version: 2 }, { ...base, version: '1' },
        { ...base, provider: 'claude' }, { ...base, provider: 'unsupported' }, { ...base, provider: 3 },
        { ...base, capturedAt: 'not-a-date' }, { ...base, capturedAt: 5 }, { ...base, capturedAt: '2026-06-10' }, { ...base, truncated: 'false' },
        { ...base, categories: [] }, { ...base, categories: [categories[0], categories[0], categories[2]] },
        { ...base, categories: all('invented') }, { ...base, categories: all('unavailable') }, { ...base, categories: all('complete'), truncated: true },
        { ...base, categories: categories.map(c => ({ ...c, reason: 'x'.repeat(2049) })) },
        { ...base, categories: categories.map(c => ({ ...c, reason: 'é'.repeat(2048) })) },
        { ...base, categories: categories.map(c => ({ ...c, reason: '' })) }, { ...base, categories: categories.map(c => ({ ...c, reason: null })) },
        { ...base, categories: [null, null, null] }, { ...base, categories: {} }, { ...base, tools: {} }, { ...base, tools: [null] },
        tool({ source: 'configured' }), tool({ source: 'mcp' }), tool({ source: 'mcp', serverName: '' }), tool({ description: {} }),
        tool({ inputSchema: [] }), tool({ inputSchema: null }), tool({ inputSchema: 'x' }), tool({ inputSchema: false }), tool({ name: '' }), tool({ name: 4 }),
        tool({ name: 'n'.repeat(513) }), tool({ description: 'd'.repeat(16385) }), tool({ inputSchema: deep(31) }), tool({ inputSchema: deep(40) }),
        tool({ inputSchema: JSON.parse('{"__proto__":{"private":"value"}}') }), tool({ serverName: 'dropped' }),
        { ...base, tools: Array.from({ length: 520 }, (_, i) => ({ name: `t${i}`, source: 'coc' })) },
        [], null, 'text',
    ];
    get('ws1', 'p1');
    get('ws2', 'p1');
    get('ws1', 'missing');
    for (const snapshot of snapshots) {
        const turn = begin('ws1', 'p1', 'copilot', next(9));
        if (snapshot && !Array.isArray(snapshot) && typeof snapshot === 'object') record(turn, snapshot);
        get('ws1', 'p1');
        const stored = JSON.stringify(snapshot);
        db.prepare('UPDATE conversation_tool_inventory SET snapshot = ?').run(stored);
        steps.push({ op: 'store', args: [stored] });
        get('ws1', 'p1');
    }
    const first = begin('ws1', 'p1', 'copilot', 0);
    const second = begin('ws1', 'p1', 'claude', 1);
    record(first, base);
    record({ ...second, workspaceId: 'ws2' }, { ...base, provider: 'claude' });
    record(second, { ...base, provider: 'claude' });
    record(second, { ...base, provider: 'claude' });
    get('ws1', 'p1');
    for (const args of [['ws1', 'p1', 'copilot', -1], ['ws1', 'p1', 'copilot', 0.5], ['ws1', 'p1', 'copilot', 2 ** 53], ['', 'p1', 'copilot', 0],
        ['ws1', '', 'copilot', 0], ['ws1', 'p1', 'other', 0], ['ws2', 'p1', 'copilot', 0], ['ws1', 'missing', 'copilot', 0]]) begin(...args);
    for (const stored of ['x'.repeat(1024 * 1024 + 1)]) {
        db.prepare('UPDATE conversation_tool_inventory SET snapshot = ?').run(stored);
        steps.push({ op: 'store', repeat: stored.length, args: [] });
        get('ws1', 'p1');
    }
    return { steps };
}

const golden = { documents: documents(), turnPerformance: turnPerformance(), toolInventory: toolInventory() };
fs.writeFileSync(path.join(__dirname, 'golden.json'), `${JSON.stringify(golden)}\n`);
console.log(Object.entries(golden).map(([name, part]) => `${name}: ${part.steps.length} steps`).join(', '));

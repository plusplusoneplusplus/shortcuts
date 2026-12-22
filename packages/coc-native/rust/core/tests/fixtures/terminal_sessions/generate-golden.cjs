#!/usr/bin/env node
// Records what coc's pre-port terminal session code (TerminalSessionManager,
// TerminalPersistence, appendToScrollback, restartSeparator) answered for the
// cases in this file, as golden.json. Run with the pre-port coc build:
//   node generate-golden.cjs <path to packages/coc/dist>
// The manager runs with mock PTYs and a fixed clock, so ids are relabelled
// (s0, s1, ... in creation order) and temp paths are replaced by <ROOT>.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const dist = process.argv[2];
if (!dist) throw new Error('usage: generate-golden.cjs <coc dist dir>');
process.env.SHELL = '/bin/bash';

// A controllable clock: Date.now() and `new Date()` both read `clock`.
let clock = 1_700_000_000_000;
const RealDate = Date;
global.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [clock])); }
    static now() { return clock; }
};

// The manager only needs coc-native for spawning and WSL shells, which the
// mock PTYs and the fixed platform never reach; persistence needs only
// forge's getRepoDataPath (copied verbatim), not the rest of forge.
const Module = require('module');
const realLoad = Module._load;
Module._load = function (request, ...rest) {
    if (request === '@plusplusoneplusplus/coc-native') {
        return { nativePtyStatus: () => ({ loaded: false, reason: 'stub' }), spawnPty() { throw new Error('stub'); } };
    }
    if (request === '@plusplusoneplusplus/forge') {
        return { getRepoDataPath: (dataDir, workspaceId, filename) => path.join(dataDir, 'repos', workspaceId, filename) };
    }
    return realLoad.call(this, request, ...rest);
};

const manager = require(path.resolve(dist, 'server/terminal/terminal-session-manager.js'));
const persistence = require(path.resolve(dist, 'server/terminal/terminal-persistence.js'));
const { TerminalSessionManager, appendToScrollback, restartSeparator, SCROLLBACK_MAX_BYTES } = manager;
const { TerminalPersistence } = persistence;

const MAX = SCROLLBACK_MAX_BYTES;

// ── Chunk specs: literal strings, or { repeat, count, tail } for big ones ──
function chunkText(spec) {
    if (typeof spec === 'string') return spec;
    return spec.repeat.repeat(spec.count) + (spec.tail ?? '');
}

/** Small results inline; big ones as length + both ends. */
function textSummary(buf) {
    if (buf.length <= 256) return { base64: buf.toString('base64') };
    return { length: buf.length, head: buf.subarray(0, 64).toString('base64'), tail: buf.subarray(buf.length - 64).toString('base64') };
}

const scrollbackCases = [
    ['ascii', ['hello ', 'world']],
    ['empty chunk ignored', ['', 'a', '']],
    ['multibyte', ['日本語', 'é', '🎉']],
    ['ansi', ['\x1b[31mred\x1b[0m\r\n', '\x1b[2J']],
    ['exactly at cap', [{ repeat: 'a', count: MAX }]],
    ['cap then one byte', [{ repeat: 'a', count: MAX }, 'b']],
    ['oversized single chunk keeps tail', [{ repeat: 'a', count: MAX + 100, tail: 'TAIL' }]],
    ['oversized after others', ['first', { repeat: 'b', count: MAX + 1 }, 'after']],
    ['oversized multibyte cut', [{ repeat: 'é', count: MAX / 2 + 3 }]],
    ['many medium chunks', Array.from({ length: 40 }, (_, i) => ({ repeat: String.fromCharCode(97 + (i % 26)), count: 30_000 }))],
    ['drop oldest whole', [{ repeat: 'x', count: MAX - 10 }, 'abcdefghij', 'k']],
];

const scrollback = scrollbackCases.map(([name, chunks]) => {
    const session = { buffer: [], bufferBytes: 0, truncated: false };
    for (const spec of chunks) appendToScrollback(session, chunkText(spec));
    const all = Buffer.concat(session.buffer);
    return {
        name,
        chunks,
        chunkLengths: session.buffer.map(b => b.length),
        bytes: session.bufferBytes,
        truncated: session.truncated,
        content: textSummary(all),
        text: textSummary(Buffer.from(all.toString('utf-8'), 'utf-8')),
    };
});

const separator = [0, 1_700_000_000_123, 951_782_400_000, -1, 253_402_300_799_999, 1_234.9].map(ms => ({
    ms,
    text: restartSeparator(new RealDate(ms)),
}));

// ── Persistence file layer ──
const tmpRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-terminal-golden-')));

const metaCases = [
    { id: 's1', workspaceId: 'ws', shell: '/bin/bash', cwd: '/tmp/p', title: 'bash', createdAt: 1, lastActivity: 2, status: 'running', truncated: false },
    { id: 's2', workspaceId: 'ws', shell: 'powershell.exe', cwd: 'C:\\work\\repo', title: 'tab "one"\n\t\u0001', createdAt: 1700000000000, lastActivity: 1700000000001.5, status: 'exited', exitedAt: 1e21, exitCode: -2, truncated: true },
    { id: 's3', workspaceId: 'ws', shell: '', cwd: '', title: 'ünïcødé ✓ 🎉', createdAt: 0, lastActivity: -0, status: 'exited', exitedAt: 0.000001, exitCode: 0, truncated: false },
    { id: 's4', workspaceId: 'ws', shell: 'zsh', cwd: '/x', title: 'z', createdAt: 123e-7, lastActivity: 5e-324, status: 'exited', exitCode: 255, truncated: false },
];
const metaJson = metaCases.map(meta => {
    const p = new TerminalPersistence(tmpRoot);
    p.save(meta, Buffer.from('log'));
    return { meta, json: fs.readFileSync(p.metaPath(meta.workspaceId, meta.id), 'utf-8') };
});

// Each load case: file name -> content (string, or { base64 }), `null` makes a directory.
const loadCases = [
    ['valid running and exited', {
        'a1.json': JSON.stringify({ id: 'a1', workspaceId: 'w', shell: '/bin/zsh', cwd: '/r', title: 't', createdAt: 5, lastActivity: 9, status: 'running', truncated: true }),
        'a1.log': 'hello\r\n',
        'b2.json': JSON.stringify({ id: 'b2', workspaceId: 'w', shell: '/bin/zsh', cwd: '/r', title: '', createdAt: 5, lastActivity: 9, status: 'exited', exitedAt: 7, exitCode: 1, truncated: false }),
    }],
    ['malformed entries skipped', {
        'broken.json': '{ not json',
        'string.json': '"a string"',
        'array.json': '[1,2]',
        'null.json': 'null',
        'nows.json': JSON.stringify({ id: 'nows' }),
        'emptyws.json': JSON.stringify({ workspaceId: '' }),
        'numws.json': JSON.stringify({ workspaceId: 5 }),
        'good.json': JSON.stringify({ workspaceId: 'w' }),
        'notes.txt': 'ignored',
        'good.log.tmp': 'ignored',
    }],
    ['field coercion', {
        'c1.json': JSON.stringify({ id: '', workspaceId: 'w', shell: 7, cwd: null, title: false, createdAt: '5', lastActivity: null, status: 'RUNNING', exitedAt: '3', exitCode: 'x', truncated: 'true' }),
        'c2.json': JSON.stringify({ id: 'other-id', workspaceId: 'w2', createdAt: 1.5, lastActivity: 2.25, exitCode: -0, truncated: 1 }),
        'c3.json': '{"workspaceId":"w","id":"dup","id":"c3","lastActivity":4,"lastActivity":8}',
        'c4.json': '  \n{"workspaceId":"w","exitedAt":0}\n',
    }],
    ['missing and odd logs', {
        'd1.json': JSON.stringify({ workspaceId: 'w', lastActivity: 3 }),
        'd2.json': JSON.stringify({ workspaceId: 'w' }),
        'd2.log': { base64: Buffer.from([0xff, 0xfe, 0x00, 0x1b, 0x5b, 0x41]).toString('base64') },
        'd3.json': JSON.stringify({ workspaceId: 'w' }),
        'd3.log': null,
        'd4.json': null,
        '.json': JSON.stringify({ workspaceId: 'w', title: 'no name' }),
    }],
    ['invalid utf-8 in json', {
        'e1.json': { base64: Buffer.concat([Buffer.from('{"workspaceId":"w","title":"'), Buffer.from([0xc3, 0x28]), Buffer.from('"}')]).toString('base64') },
        'e2.json': { base64: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"workspaceId":"w"}')]).toString('base64') },
    }],
];

function writeFiles(dir, files) {
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, content] of Object.entries(files)) {
        const file = path.join(dir, name);
        if (content === null) fs.mkdirSync(file);
        else if (typeof content === 'string') fs.writeFileSync(file, content);
        else fs.writeFileSync(file, Buffer.from(content.base64, 'base64'));
    }
}

const plain = (v) => JSON.parse(JSON.stringify(v));
const load = loadCases.map(([name, files], i) => {
    const ws = `load-${i}`;
    const p = new TerminalPersistence(tmpRoot);
    writeFiles(p.dirFor(ws), files);
    const loaded = p.load(ws).map(l => ({ meta: plain(l.meta), scrollback: l.scrollback.toString('base64') }));
    return { name, files, result: loaded };
});
load.push({ name: 'missing directory', files: undefined, result: new TerminalPersistence(tmpRoot).load('never-used') });

// ── Manager scenarios ──
// ops: ['create', ws, cwd, cols?, rows?] ['data', s, text] ['exit', s, code]
// ['destroy', s] ['destroyAll'] ['restart', s, fallback] ['flush', s] ['title', s, title]
// ['input', s] ['resize', s, cols, rows] ['tick', ms] ['reopen'] (fresh manager, same dataDir)
// ['list', ws] ['scrollback', s] ['hydrate', ws] ['state']
const scenarios = [
    ['create, output, exit, relist', { maxClosedSessions: 50 }, [
        ['create', 'ws-a', '<ROOT>'], ['tick', 10], ['data', 's0', 'hello\r\n'], ['tick', 10], ['data', 's0', 'world'],
        ['state'], ['flush', 's0'], ['state'], ['tick', 5], ['exit', 's0', 3], ['state'], ['list', 'ws-a'], ['scrollback', 's0'],
        ['input', 's0'], ['resize', 's0', 100, 30],
    ]],
    ['live input and resize', {}, [
        ['create', 'ws-a', '<ROOT>', 120, 40], ['tick', 7], ['input', 's0'], ['tick', 7], ['resize', 's0', 200, 50],
        ['input', 'nope'], ['resize', 'nope', 1, 1], ['state'],
    ]],
    ['destroy deletes files', {}, [
        ['create', 'ws-a', '<ROOT>'], ['data', 's0', 'x'], ['create', 'ws-a', '<ROOT>'], ['destroy', 's0'], ['destroy', 's0'], ['state'],
    ]],
    ['shutdown flush and rehydrate', {}, [
        ['create', 'ws-a', '<ROOT>'], ['data', 's0', 'from a\n'], ['tick', 3], ['create', 'ws-a', '<ROOT>'], ['data', 's1', 'from b\n'],
        ['create', 'ws-b', '/elsewhere'], ['tick', 3], ['exit', 's2', 0], ['tick', 3], ['destroyAll'], ['state'],
        ['reopen'], ['list', 'ws-a'], ['list', 'ws-a'], ['list', 'ws-b'], ['scrollback', 's0'], ['state'],
    ]],
    ['eviction keeps newest tombstones', { maxClosedSessions: 2 }, [
        ['create', 'ws-a', '<ROOT>'], ['create', 'ws-a', '<ROOT>'], ['create', 'ws-a', '<ROOT>'], ['create', 'ws-a', '<ROOT>'],
        ['tick', 10], ['exit', 's1', 0], ['tick', 10], ['exit', 's0', 0], ['tick', 10], ['exit', 's3', 0], ['state'],
    ]],
    ['eviction on hydrate', { maxClosedSessions: 2 }, [
        ['create', 'ws-a', '<ROOT>'], ['create', 'ws-a', '<ROOT>'], ['create', 'ws-a', '<ROOT>'],
        ['tick', 1], ['exit', 's2', 0], ['tick', 1], ['exit', 's0', 0], ['tick', 1], ['destroyAll'],
        ['reopen', { maxClosedSessions: 1 }], ['hydrate', 'ws-a'], ['state'],
    ]],
    ['live session wins over hydration', {}, [
        ['create', 'ws-a', '<ROOT>'], ['destroyAll'], ['reopen'], ['create', 'ws-a', '<ROOT>'], ['hydrate', 'ws-a'], ['state'],
    ]],
    ['restart carries scrollback and title', {}, [
        ['create', 'ws-a', '<ROOT>'], ['title', 's0', 'build'], ['data', 's0', 'old output\r\n'], ['tick', 1000], ['exit', 's0', 0],
        ['tick', 1000], ['restart', 's0', '/fallback'], ['data', 's1', 'new'], ['flush', 's1'], ['state'], ['scrollback', 's1'],
    ]],
    ['restart falls back when cwd is gone', {}, [
        ['create', 'ws-a', '<ROOT>/gone'], ['exit', 's0', 1], ['restart', 's0', '<ROOT>'], ['state'],
    ]],
    ['restart refusals', {}, [
        ['create', 'ws-a', '<ROOT>'], ['restart', 's0', '<ROOT>'], ['restart', 'nope', '<ROOT>'], ['state'],
    ]],
    ['restart re-trims a truncated carry-over', {}, [
        ['create', 'ws-a', '<ROOT>'], ['data', 's0', { repeat: 'q', count: MAX - 20 }], ['data', 's0', 'tail-of-old'], ['exit', 's0', 0],
        ['restart', 's0', '<ROOT>'], ['data', 's1', { repeat: 'n', count: 40 }], ['state'], ['scrollback', 's1'],
    ]],
    ['restart of a hydrated tombstone', {}, [
        ['create', 'ws-a', '<ROOT>'], ['data', 's0', 'persisted'], ['destroyAll'], ['reopen'], ['hydrate', 'ws-a'],
        ['restart', 's0', '<ROOT>'], ['state'], ['scrollback', 's1'],
    ]],
    ['no persistence', { noDataDir: true, maxClosedSessions: 1 }, [
        ['create', 'ws-a', '<ROOT>'], ['create', 'ws-a', '<ROOT>'], ['data', 's0', 'mem'], ['tick', 1], ['exit', 's0', 0], ['tick', 1], ['exit', 's1', 0], ['state'],
    ]],
];

function runScenario(name, options, ops) {
    clock = 1_700_000_000_000;
    const root = fs.mkdtempSync(path.join(tmpRoot, 'scenario-'));
    const dataDir = path.join(root, 'data');
    const ptys = new Map(); // label -> mock pty
    const labels = new Map(); // real id -> label
    const ids = new Map(); // label -> real id
    let nextLabel = 0;
    let pending = null;
    const spawn = () => {
        const listeners = { data: [], exit: [] };
        pending = {
            pid: 1, cols: 80, rows: 24,
            write() {}, resize() {}, kill() {},
            onData: cb => { listeners.data.push(cb); return { dispose() {} }; },
            onExit: cb => { listeners.exit.push(cb); return { dispose() {} }; },
            emitData: d => listeners.data.forEach(cb => cb(d)),
            emitExit: c => listeners.exit.forEach(cb => cb({ exitCode: c })),
        };
        return pending;
    };
    const make = (opts) => new TerminalSessionManager({
        platform: 'linux',
        ptyModule: { spawn },
        persistDebounceMs: 1_000_000,
        maxClosedSessions: opts.maxClosedSessions,
        ...(opts.noDataDir ? {} : { dataDir }),
    });
    let mgr = make(options);
    const sub = (s) => String(s).split('<ROOT>').join(root);
    const unsub = (s) => s.split(JSON.stringify(root).slice(1, -1)).join('<ROOT>').split(root).join('<ROOT>');
    const relabel = (s) => { let out = s; for (const [id, label] of labels) out = out.split(id).join(label); return out; };
    const label = (id) => {
        if (!labels.has(id)) { const l = `s${nextLabel++}`; labels.set(id, l); ids.set(l, id); }
        return labels.get(id);
    };
    const info = (s) => ({
        id: label(s.id), workspaceId: s.workspaceId, cols: s.cols, rows: s.rows, shell: s.shell, cwd: unsub(s.cwd), title: s.title,
        createdAt: s.createdAt, lastActivity: s.lastActivity, status: s.status, exitedAt: s.exitedAt ?? null, exitCode: s.exitCode ?? null,
        bufferBytes: s.bufferBytes, truncated: s.truncated, live: s.pty !== null,
    });
    const files = () => {
        const out = {};
        const repos = path.join(dataDir, 'repos');
        if (!fs.existsSync(repos)) return out;
        for (const ws of fs.readdirSync(repos).sort()) {
            const dir = path.join(repos, ws, 'terminals');
            if (!fs.existsSync(dir)) continue;
            for (const f of fs.readdirSync(dir).sort()) {
                const content = fs.readFileSync(path.join(dir, f));
                const text = f.endsWith('.json') ? unsub(relabel(content.toString('utf-8'))) : textSummary(content);
                out[`${ws}/${relabel(f)}`] = text;
            }
        }
        // Relabel file names that sort differently once relabelled.
        return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    };
    const steps = [];
    for (const op of ops) {
        const [kind, ...args] = op;
        const id = (l) => ids.get(l) ?? l;
        let result = null;
        try {
            switch (kind) {
                case 'create': {
                    const s = mgr.createSession(args[0], sub(args[1]), args[2], args[3]);
                    ptys.set(label(s.id), pending);
                    result = label(s.id);
                    break;
                }
                case 'data': ptys.get(args[0]).emitData(chunkText(args[1])); break;
                case 'exit': ptys.get(args[0]).emitExit(args[1]); break;
                case 'destroy': result = mgr.destroySession(id(args[0])); break;
                case 'destroyAll': mgr.destroyAll(); break;
                case 'restart': {
                    const r = mgr.restartSession(id(args[0]), sub(args[1]));
                    ptys.set(label(r.session.id), pending);
                    result = { session: label(r.session.id), cwdFallback: r.cwdFallback };
                    break;
                }
                case 'flush': mgr.flushSession(id(args[0])); break;
                case 'title': mgr.getSession(id(args[0])).title = args[1]; break;
                case 'input': mgr.writeToSession(id(args[0]), 'ls\n'); break;
                case 'resize': mgr.resizeSession(id(args[0]), args[1], args[2]); break;
                case 'tick': clock += args[0]; break;
                case 'reopen': mgr = make({ ...options, ...(args[0] ?? {}) }); break;
                case 'hydrate': mgr.hydrateWorkspace(args[0]); break;
                // Hydrated sessions come in file-name order, and ids are random, so
                // listings are compared as sets (the load cases pin the order).
                case 'list': result = mgr.getSessionsByWorkspace(args[0]).map(s => label(s.id)).sort(); break;
                case 'scrollback': {
                    const sb = mgr.getScrollback(id(args[0]));
                    result = sb ? { data: textSummary(Buffer.from(sb.data, 'utf-8')), truncated: sb.truncated } : null;
                    break;
                }
                case 'state':
                    result = {
                        sessions: mgr.sessionIds.map(i => info(mgr.getSession(i))).sort((a, b) => (a.id < b.id ? -1 : 1)),
                        size: mgr.size,
                        liveSize: mgr.liveSize,
                        files: files(),
                    };
                    break;
                default: throw new Error(`unknown op ${kind}`);
            }
            steps.push({ op, result });
        } catch (err) {
            steps.push({ op, error: relabel(String(err.message)), errorName: err.name });
        }
    }
    mgr.destroyAll();
    return { name, options, steps };
}

const managerScenarios = scenarios.map(([name, options, ops]) => runScenario(name, options, ops));

fs.rmSync(tmpRoot, { recursive: true, force: true });
const golden = { scrollbackMaxBytes: MAX, separator, scrollback, metaJson, load, scenarios: managerScenarios };
fs.writeFileSync(path.join(__dirname, 'golden.json'), `${JSON.stringify(golden, null, 1)}\n`);
console.log('wrote golden.json');

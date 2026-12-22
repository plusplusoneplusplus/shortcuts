/**
 * N-API boundary tests for terminal sessions.
 *
 * `rust/core/tests/terminal_sessions.rs` pins the Rust core against the
 * TypeScript it replaced (coc's `terminal-session-manager.ts` and
 * `terminal-persistence.ts`). This replays the same golden through the
 * wrapper: the manager with mock PTYs and the generator's clock, the
 * persistence file layer, and the restart separator.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    restartSeparator,
    SCROLLBACK_MAX_BYTES,
    TerminalPersistence,
    TerminalSessionManager,
    type IPty,
    type PersistedTerminalMeta,
} from '../src/terminal-sessions';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(
    fs.readFileSync(path.join(__dirname, '../rust/core/tests/fixtures/terminal_sessions/golden.json'), 'utf-8'),
);

function chunkText(spec: any): string {
    if (typeof spec === 'string') return spec;
    return spec.repeat.repeat(spec.count) + (spec.tail ?? '');
}

function textSummary(buf: Buffer): any {
    if (buf.length <= 256) return { base64: buf.toString('base64') };
    return { length: buf.length, head: buf.subarray(0, 64).toString('base64'), tail: buf.subarray(buf.length - 64).toString('base64') };
}

function tempRoot(tag: string): string {
    return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `coc-terminal-${tag}-`)));
}

interface MockPty extends IPty {
    emitData(data: string): void;
    emitExit(code: number): void;
}

function mockPty(): MockPty {
    const data: Array<(d: string) => void> = [];
    const exit: Array<(e: { exitCode: number }) => void> = [];
    return {
        pid: 1, cols: 80, rows: 24,
        write() {}, resize() {}, kill() {},
        onData: cb => { data.push(cb); return { dispose() {} }; },
        onExit: cb => { exit.push(cb); return { dispose() {} }; },
        emitData: d => data.forEach(cb => cb(d)),
        emitExit: c => exit.forEach(cb => cb({ exitCode: c })),
    };
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe('terminal sessions golden', () => {
    it('uses the recorded scrollback cap', () => {
        expect(SCROLLBACK_MAX_BYTES).toBe(golden.scrollbackMaxBytes);
    });

    it('formats the restart separator', () => {
        for (const { ms, text } of golden.separator) {
            expect(restartSeparator(new Date(ms))).toBe(text);
        }
    });

    it('buffers scrollback like the TypeScript did', () => {
        let pty!: MockPty;
        const manager = new TerminalSessionManager({ ptyModule: { spawn: () => (pty = mockPty()) }, maxSessions: 1000 });
        for (const c of golden.scrollback) {
            const session = manager.createSession('ws', '/tmp');
            for (const spec of c.chunks) pty.emitData(chunkText(spec));
            const scrollback = manager.getScrollback(session.id)!;
            expect(session.bufferBytes, c.name).toBe(c.bytes);
            expect(scrollback.truncated, c.name).toBe(c.truncated);
            expect(textSummary(Buffer.from(scrollback.data, 'utf-8')), c.name).toEqual(c.text);
        }
        manager.destroyAll();
    });

    it('keeps a lone surrogate as U+FFFD bytes', () => {
        let pty!: MockPty;
        const manager = new TerminalSessionManager({ ptyModule: { spawn: () => (pty = mockPty()) } });
        const session = manager.createSession('ws', '/tmp');
        pty.emitData('\ud800x');
        expect(session.bufferBytes).toBe(Buffer.from('\ud800x', 'utf-8').length);
        expect(manager.getScrollback(session.id)!.data).toBe('\ufffdx');
        manager.destroyAll();
    });

    it('writes metadata JSON byte for byte', () => {
        const root = tempRoot('meta');
        try {
            const p = new TerminalPersistence(root);
            for (const { meta, json } of golden.metaJson) {
                p.save(meta as PersistedTerminalMeta, Buffer.from('log'));
                expect(fs.readFileSync(p.metaPath(meta.workspaceId, meta.id), 'utf-8')).toBe(json);
                expect(fs.readFileSync(p.logPath(meta.workspaceId, meta.id), 'utf-8')).toBe('log');
            }
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    it('loads persisted sessions like the TypeScript did', () => {
        const root = tempRoot('load');
        try {
            const p = new TerminalPersistence(root);
            golden.load.forEach((c: any, index: number) => {
                let ws = 'never-used';
                if (c.files) {
                    ws = `load-${index}`;
                    const dir = p.dirFor(ws);
                    fs.mkdirSync(dir, { recursive: true });
                    for (const [name, content] of Object.entries<any>(c.files)) {
                        const file = path.join(dir, name);
                        if (content === null) fs.mkdirSync(file);
                        else if (typeof content === 'string') fs.writeFileSync(file, content);
                        else fs.writeFileSync(file, Buffer.from(content.base64, 'base64'));
                    }
                }
                const loaded = p.load(ws).map(l => ({ meta: l.meta, scrollback: l.scrollback.toString('base64') }));
                expect(loaded, c.name).toEqual(c.result);
            });
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    for (const scenario of golden.scenarios) {
        it(`manager scenario: ${scenario.name}`, () => {
            replay(scenario);
        });
    }
});

function replay(scenario: any): void {
    let clock = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const root = tempRoot('scenario');
    const dataDir = path.join(root, 'data');
    const ptys = new Map<string, MockPty>();
    const labels = new Map<string, string>();
    const ids = new Map<string, string>();
    let pending: MockPty | undefined;
    const options = scenario.options;
    const make = (opts: any) => new TerminalSessionManager({
        platform: 'linux',
        ptyModule: { spawn: () => (pending = mockPty()) },
        persistDebounceMs: 1_000_000,
        maxClosedSessions: opts.maxClosedSessions,
        ...(opts.noDataDir ? {} : { dataDir }),
    });
    const previousShell = process.env.SHELL;
    process.env.SHELL = '/bin/bash';
    let mgr = make(options);
    const sub = (s: string) => String(s).split('<ROOT>').join(root);
    const unsub = (s: string) => s.split(JSON.stringify(root).slice(1, -1)).join('<ROOT>').split(root).join('<ROOT>');
    const relabel = (s: string) => { let out = s; for (const [id, label] of labels) out = out.split(id).join(label); return out; };
    const label = (id: string) => {
        if (!labels.has(id)) { const l = `s${labels.size}`; labels.set(id, l); ids.set(l, id); }
        return labels.get(id)!;
    };
    const id = (l: string) => ids.get(l) ?? l;
    const info = (s: any) => ({
        id: label(s.id), workspaceId: s.workspaceId, cols: s.cols, rows: s.rows, shell: s.shell, cwd: unsub(s.cwd), title: s.title,
        createdAt: s.createdAt, lastActivity: s.lastActivity, status: s.status, exitedAt: s.exitedAt ?? null, exitCode: s.exitCode ?? null,
        bufferBytes: s.bufferBytes, truncated: s.truncated, live: s.pty !== null,
    });
    const files = () => {
        const out: Record<string, any> = {};
        const repos = path.join(dataDir, 'repos');
        if (!fs.existsSync(repos)) return out;
        for (const ws of fs.readdirSync(repos).sort()) {
            const dir = path.join(repos, ws, 'terminals');
            if (!fs.existsSync(dir)) continue;
            for (const f of fs.readdirSync(dir).sort()) {
                const content = fs.readFileSync(path.join(dir, f));
                out[`${ws}/${relabel(f)}`] = f.endsWith('.json') ? unsub(relabel(content.toString('utf-8'))) : textSummary(content);
            }
        }
        return out;
    };
    try {
        for (const step of scenario.steps) {
            const [kind, ...args] = step.op;
            let result: any = null;
            try {
                switch (kind) {
                    case 'create': {
                        const s = mgr.createSession(args[0], sub(args[1]), args[2], args[3]);
                        ptys.set(label(s.id), pending!);
                        result = label(s.id);
                        break;
                    }
                    case 'data': ptys.get(args[0])!.emitData(chunkText(args[1])); break;
                    case 'exit': ptys.get(args[0])!.emitExit(args[1]); break;
                    case 'destroy': result = mgr.destroySession(id(args[0])); break;
                    case 'destroyAll': mgr.destroyAll(); break;
                    case 'restart': {
                        const r = mgr.restartSession(id(args[0]), sub(args[1]));
                        ptys.set(label(r.session.id), pending!);
                        result = { session: label(r.session.id), cwdFallback: r.cwdFallback };
                        break;
                    }
                    case 'flush': mgr.flushSession(id(args[0])); break;
                    case 'title': mgr.getSession(id(args[0]))!.title = args[1]; break;
                    case 'input': mgr.writeToSession(id(args[0]), 'ls\n'); break;
                    case 'resize': mgr.resizeSession(id(args[0]), args[1], args[2]); break;
                    case 'tick': clock += args[0]; break;
                    case 'reopen': mgr = make({ ...options, ...(args[0] ?? {}) }); break;
                    case 'hydrate': mgr.hydrateWorkspace(args[0]); break;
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
                expect(step.error, `${scenario.name}: ${JSON.stringify(step.op)} should fail`).toBeUndefined();
                expect(result, `${scenario.name}: ${JSON.stringify(step.op)}`).toEqual(step.result);
            } catch (err: any) {
                if (step.error === undefined) throw err;
                expect(relabel(err.message), `${scenario.name}: ${JSON.stringify(step.op)}`).toBe(step.error);
                expect(err.name).toBe(step.errorName);
            }
        }
    } finally {
        mgr.destroyAll();
        if (previousShell === undefined) delete process.env.SHELL;
        else process.env.SHELL = previousShell;
        fs.rmSync(root, { recursive: true, force: true });
    }
}

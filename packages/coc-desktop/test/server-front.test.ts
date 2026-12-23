/**
 * Starting the server through coc-server, the Rust front (server-front.ts and
 * the front path of server-controller.ts): the gate, coc-server's arguments
 * and environment, readiness through the front, the stdin control channel,
 * shutdown, and the fallback to the direct fork when the front cannot start.
 */

import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import type { ChildProcess } from 'child_process';
import { describe, it, expect, vi } from 'vitest';
import { attachOrStart, DEFAULT_HOST } from '../src/server-controller';
import { shutdownServer } from '../src/lifecycle';
import {
    frontArgs,
    listenAddress,
    readControlLines,
    RUST_FRONT_ENV,
    rustFrontBinary,
    shutdownLine,
} from '../src/server-front';

/** A fake coc-server: a stdin that records writes, and emitted exits. */
class FakeFront extends EventEmitter {
    killed = false;
    stdin = new PassThrough();
    stdout: EventEmitter | null = null;
    stderr: EventEmitter | null = null;
    written = '';
    constructor(opts: { piped?: boolean } = {}) {
        super();
        this.stdin.on('data', (chunk) => { this.written += String(chunk); });
        if (opts.piped) {
            this.stdout = new EventEmitter();
            this.stderr = new EventEmitter();
        }
    }
    kill(): boolean {
        this.killed = true;
        return true;
    }
}

const asChild = (c: unknown) => c as ChildProcess;

describe('rustFrontBinary', () => {
    it('uses the bundled binary unless the kill switch is 0', () => {
        expect(rustFrontBinary({}, () => '/app/coc-server')).toBe('/app/coc-server');
        expect(rustFrontBinary({ [RUST_FRONT_ENV]: '1' }, () => '/app/coc-server')).toBe('/app/coc-server');
        expect(rustFrontBinary({ [RUST_FRONT_ENV]: '0' }, () => '/app/coc-server')).toBeUndefined();
        expect(rustFrontBinary({}, () => undefined)).toBeUndefined();
    });

    it('does not look for the binary when switched off', () => {
        const find = vi.fn(() => '/app/coc-server');
        rustFrontBinary({ [RUST_FRONT_ENV]: '0' }, find);
        expect(find).not.toHaveBeenCalled();
    });
});

describe('frontArgs', () => {
    it('binds host:port, runs the entry with the node binary, and forwards stdin', () => {
        expect(frontArgs({ host: '127.0.0.1', port: 4000, node: '/app/CoC', entry: '/app/server-entry.js', readyTimeoutMs: 120_000 })).toEqual([
            '--port', '4000', '--host', '127.0.0.1', '--node', '/app/CoC', '--entry', '/app/server-entry.js',
            '--ready-timeout', '120', '--forward-stdin',
        ]);
    });

    it('never asks for a zero-second readiness timeout', () => {
        const args = frontArgs({ host: 'h', port: 1, node: 'n', entry: 'e', readyTimeoutMs: 10 });
        expect(args[args.indexOf('--ready-timeout') + 1]).toBe('1');
    });
});

describe('listenAddress', () => {
    it('takes the front\'s serve arguments over the environment', () => {
        expect(listenAddress(['serve', '-p', '41234', '-H', '127.0.0.1', '--no-open'], { COC_DESKTOP_PORT: '4000', COC_DESKTOP_HOST: '0.0.0.0' }))
            .toEqual({ host: '127.0.0.1', port: 41234 });
    });

    it('falls back to the environment for a direct fork', () => {
        expect(listenAddress([], { COC_DESKTOP_PORT: '4000', COC_DESKTOP_HOST: '::1' })).toEqual({ host: '::1', port: 4000 });
        expect(listenAddress([], {})).toEqual({ host: '127.0.0.1', port: 0 });
    });
});

describe('readControlLines', () => {
    it('parses one JSON message per line, across chunks, and ignores junk', () => {
        const input = new PassThrough();
        const messages: unknown[] = [];
        const onEnd = vi.fn();
        readControlLines(input, (m) => messages.push(m), onEnd);
        input.write('{"type":"shu');
        input.write('tdown","drain":true}\nnot json\n\n{"type":"x"}\n');
        input.end();
        return new Promise<void>((resolve) => setImmediate(() => {
            expect(messages).toEqual([{ type: 'shutdown', drain: true }, { type: 'x' }]);
            expect(onEnd).toHaveBeenCalledTimes(1);
            resolve();
        }));
    });

    it('treats an error as the end, once', () => {
        const input = new PassThrough();
        const onEnd = vi.fn();
        readControlLines(input, () => undefined, onEnd);
        input.emit('error', new Error('EPIPE'));
        input.emit('end');
        expect(onEnd).toHaveBeenCalledTimes(1);
    });

    it('round-trips the shutdown line', () => {
        expect(JSON.parse(shutdownLine(true))).toEqual({ type: 'shutdown', drain: true });
        expect(shutdownLine(false).endsWith('\n')).toBe(true);
    });
});

describe('attachOrStart through the front', () => {
    it('starts coc-server on the preferred port with the server env, and is ready once health answers through it', async () => {
        const front = new FakeFront();
        let healthy = false;
        const probes: Array<[string, number]> = [];
        const spawnFront = vi.fn(() => asChild(front));
        const fork = vi.fn();
        const pending = attachOrStart({
            dataDir: '/data/.coc',
            serverEntryPath: '/app/server-entry.js',
            tunnelProfileFile: '/profiles/a.json',
            frontBinary: '/app/coc-server',
            deps: {
                probeHealth: async (host, port) => {
                    probes.push([host, port]);
                    // The first probe is the attach check; later ones are readiness.
                    return probes.length > 1 && healthy;
                },
                findFreePort: async (_host, preferred) => preferred ?? 0,
                spawnFront,
                fork,
                probeIntervalMs: 1,
            },
        });
        await vi.waitFor(() => expect(probes.length).toBeGreaterThan(2));
        healthy = true;
        const handle = await pending;

        expect(fork).not.toHaveBeenCalled();
        expect(spawnFront).toHaveBeenCalledTimes(1);
        const [binary, args, env] = spawnFront.mock.calls[0] as unknown as [string, string[], NodeJS.ProcessEnv];
        expect(binary).toBe('/app/coc-server');
        expect(args).toEqual(frontArgs({ host: DEFAULT_HOST, port: 4000, node: process.execPath, entry: '/app/server-entry.js', readyTimeoutMs: 120_000 }));
        expect(env).toMatchObject({
            ELECTRON_RUN_AS_NODE: '1',
            COC_DESKTOP_HOST: DEFAULT_HOST,
            COC_DESKTOP_PORT: '4000',
            COC_DESKTOP_DATA_DIR: '/data/.coc',
            COC_DESKTOP_STDIN_CONTROL: '1',
            SHORTCUTS_PROFILE: '/profiles/a.json',
        });
        expect(probes.slice(1).every(([host, port]) => host === DEFAULT_HOST && port === 4000)).toBe(true);
        expect(handle).toMatchObject({ host: DEFAULT_HOST, port: 4000, url: 'http://127.0.0.1:4000', started: true });
        expect(handle.child).toBe(front);

        handle.requestShutdown!(true);
        expect(JSON.parse(front.written)).toEqual({ type: 'shutdown', drain: true });
    });

    it('still attaches to a healthy external server without starting the front', async () => {
        const spawnFront = vi.fn();
        const handle = await attachOrStart({
            frontBinary: '/app/coc-server',
            deps: { probeHealth: async () => true, spawnFront, fork: vi.fn() },
        });
        expect(handle.started).toBe(false);
        expect(spawnFront).not.toHaveBeenCalled();
    });

    it('forwards coc-server\'s piped output to onServerOutput', async () => {
        const front = new FakeFront({ piped: true });
        const sink = vi.fn();
        let calls = 0;
        await attachOrStart({
            frontBinary: '/app/coc-server',
            onServerOutput: sink,
            deps: {
                probeHealth: async () => calls++ > 0,
                findFreePort: async () => 4000,
                spawnFront: () => asChild(front),
                fork: vi.fn(),
                probeIntervalMs: 1,
            },
        });
        front.stderr!.emit('data', '[coc-server] ready\n');
        expect(sink).toHaveBeenCalledWith('[coc-server] ready\n');
    });

    for (const [name, fail] of [
        ['exits before the server is ready', (f: FakeFront) => f.emit('exit', 1, null)],
        ['fails to spawn', (f: FakeFront) => f.emit('error', new Error('spawn EACCES'))],
    ] as const) {
        it(`forks the server directly when coc-server ${name}`, async () => {
            const front = new FakeFront();
            const fallback = vi.fn();
            const forked = new EventEmitter();
            const fork = vi.fn(() => {
                setImmediate(() => forked.emit('message', { type: 'listening', port: 4000 }));
                return asChild(forked);
            });
            const handle = await attachOrStart({
                frontBinary: '/app/coc-server',
                onFrontFallback: fallback,
                deps: {
                    probeHealth: async () => false,
                    findFreePort: async () => 4000,
                    spawnFront: () => { setImmediate(() => fail(front)); return asChild(front); },
                    fork,
                    probeIntervalMs: 1,
                },
            });
            expect(fallback).toHaveBeenCalledWith(expect.objectContaining({ name: 'FrontStartError' }));
            expect(front.killed).toBe(true);
            expect(fork).toHaveBeenCalledTimes(1);
            expect(handle.child).toBe(forked);
            expect(handle.requestShutdown).toBeUndefined();
        });
    }

    it('forks directly when spawning coc-server throws', async () => {
        const forked = new EventEmitter();
        const fork = vi.fn(() => {
            setImmediate(() => forked.emit('message', { type: 'listening', port: 4000 }));
            return asChild(forked);
        });
        const handle = await attachOrStart({
            frontBinary: '/app/coc-server',
            deps: {
                probeHealth: async () => false,
                findFreePort: async () => 4000,
                spawnFront: () => { throw new Error('EINVAL'); },
                fork,
            },
        });
        expect(handle.child).toBe(forked);
    });

    it('keeps server-owned stores and services in the directly forked server', async () => {
        const forked = new EventEmitter();
        const fork = vi.fn((_entry: string, _env: NodeJS.ProcessEnv) => {
            setImmediate(() => forked.emit('message', { type: 'listening', port: 4000 }));
            return asChild(forked);
        });
        vi.stubEnv('COC_STORE_OWNER_COMMENTS', 'server');
        vi.stubEnv('COC_SERVICE_OWNER_COMMENT_SERVICE', 'server');
        vi.stubEnv('COC_STORE_OWNER_SQLITE', 'node');
        try {
            await attachOrStart({
                frontBinary: '/app/coc-server',
                deps: {
                    probeHealth: async () => false,
                    findFreePort: async () => 4000,
                    spawnFront: () => { throw new Error('EINVAL'); },
                    fork,
                },
            });
        } finally {
            vi.unstubAllEnvs();
        }
        const env = fork.mock.calls[0][1];
        expect(env.COC_STORE_OWNER_COMMENTS).toBe('node');
        expect(env.COC_SERVICE_OWNER_COMMENT_SERVICE).toBe('node');
        expect(env.COC_STORE_OWNER_SQLITE).toBeUndefined();
    });

    it('rejects on a readiness timeout and stops coc-server, without a second start', async () => {
        const front = new FakeFront();
        const fork = vi.fn();
        await expect(attachOrStart({
            frontBinary: '/app/coc-server',
            startTimeoutMs: 50,
            deps: {
                probeHealth: async () => false,
                findFreePort: async () => 4000,
                spawnFront: () => asChild(front),
                fork,
                probeIntervalMs: 1,
            },
        })).rejects.toThrow(/Timed out after 50ms/);
        expect(front.killed).toBe(true);
        expect(fork).not.toHaveBeenCalled();
    });
});

describe('shutdownServer behind the front', () => {
    it('asks over stdin and resolves drained when coc-server exits', async () => {
        const front = new FakeFront();
        const handle = {
            host: DEFAULT_HOST, port: 4000, url: 'http://127.0.0.1:4000', started: true, child: asChild(front),
            requestShutdown: (drain: boolean) => { front.stdin.write(shutdownLine(drain)); },
        };
        const outcome = shutdownServer(handle, { timeoutMs: 1_000 });
        await new Promise((resolve) => setImmediate(resolve));
        expect(JSON.parse(front.written)).toEqual({ type: 'shutdown', drain: true });
        front.emit('exit', 0, null);
        expect(await outcome).toBe('drained');
    });

    it('kills coc-server when the drain overruns', async () => {
        const front = new FakeFront();
        const handle = {
            host: DEFAULT_HOST, port: 4000, url: 'http://127.0.0.1:4000', started: true, child: asChild(front),
            requestShutdown: () => undefined,
        };
        expect(await shutdownServer(handle, { timeoutMs: 5 })).toBe('killed');
        expect(front.killed).toBe(true);
    });
});

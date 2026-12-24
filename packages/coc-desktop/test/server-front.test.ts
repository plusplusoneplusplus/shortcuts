/**
 * Starting the server through coc-server, the Rust front (server-front.ts and
 * the front path of server-controller.ts): the gate, coc-server's arguments
 * and environment, readiness through the front, the stdin control channel,
 * shutdown, and the fallback to the direct fork when the front cannot start.
 */

import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import { PassThrough } from 'stream';
import type { ChildProcess } from 'child_process';
import { describe, it, expect, vi } from 'vitest';
import { attachOrStart, DEFAULT_HOST } from '../src/server-controller';
import { shutdownServer } from '../src/lifecycle';
import {
    DATABASE_MOVE_LIMIT_MS,
    frontArgs,
    frontStopError,
    listenAddress,
    oldServerEnv,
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
    });

    it('fails, and says what to do, when coc-server is not bundled, instead of forking the server', () => {
        expect(() => rustFrontBinary({}, () => undefined)).toThrow(/^coc-server can't start: it is not in this app\. Reinstall CoC, or set COC_DESKTOP_RUST_FRONT=0/);
    });

    it('fails with the kill switch when a store or service is set to the server', () => {
        const env = { [RUST_FRONT_ENV]: '0', COC_STORE_OWNER_COMMENTS: 'server', COC_STORE_OWNER_SQLITE: 'node' };
        expect(() => rustFrontBinary(env, () => '/app/coc-server')).toThrow(/COC_STORE_OWNER_COMMENTS need coc-server, but COC_DESKTOP_RUST_FRONT is 0/);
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

    it('says that the chats are being moved, and why coc-server stopped', async () => {
        const front = new FakeFront({ piped: true });
        const onDatabaseMove = vi.fn();
        const started = attachOrStart({
            frontBinary: '/app/coc-server',
            onDatabaseMove,
            deps: {
                probeHealth: async () => false,
                findFreePort: async () => 4000,
                spawnFront: () => asChild(front),
                probeIntervalMs: 1,
            },
        });
        const failed = expect(started).rejects.toThrow(/^your chat database could not move$/);
        await vi.waitFor(() => expect(front.stderr!.listenerCount('data')).toBeGreaterThan(0));
        front.stderr!.emit('data', '[coc-server] moving the chat database: backing up 2.7 GB\n[coc-server] moving the chat ');
        front.stderr!.emit('data', 'database: checking the backup\n');
        expect(onDatabaseMove).toHaveBeenCalledTimes(1);
        await vi.waitFor(() => expect(front.listenerCount('exit')).toBeGreaterThan(0));
        front.emit('exit', 78, null);
        // The last output can come after the exit.
        front.stderr!.emit('data', "[coc-server] CoC can't start: your chat database could not move\r\n");
        front.stderr!.emit('end');
        await failed;
    });

    it('offers the old server only where it can still open the chats', () => {
        const hint = 'To open CoC with the old server, start it with COC_STORE_OWNER_SQLITE=node.';
        expect(frontStopError(`the disk is full. Your chats are unchanged. ${hint}`))
            .toMatchObject({ name: 'ChatDatabaseError', message: 'the disk is full. Your chats are unchanged.' });
        expect(frontStopError('This CoC database uses schema v12')).toMatchObject({ name: 'Error' });
        // The words are coc-server's.
        const source = path.join(__dirname, '../../coc-native/rust/server/src/chat_database/taking_over.rs');
        expect(fs.readFileSync(source, 'utf8')).toContain(hint);
    });

    it('starts the old server with every part back on Node', async () => {
        const env = oldServerEnv({ PATH: '/bin', COC_STORE_OWNER_QUEUE: 'server', COC_SERVICE_OWNER_CHAT_SERVICE: 'server', COC_TURN_OWNER_ACP: 'server' });
        expect(env).toEqual({
            COC_STORE_OWNER_QUEUE: 'node', COC_SERVICE_OWNER_CHAT_SERVICE: 'node', COC_TURN_OWNER_ACP: 'node', COC_STORE_OWNER_SQLITE: 'node',
        });
        const spawnFront = vi.fn(() => asChild(new FakeFront()));
        let calls = 0;
        await attachOrStart({
            frontBinary: '/app/coc-server',
            env,
            deps: { probeHealth: async () => calls++ > 0, findFreePort: async () => 4000, spawnFront, probeIntervalMs: 1 },
        });
        expect(spawnFront).toHaveBeenCalledWith('/app/coc-server', expect.anything(), expect.objectContaining(env));
    });

    for (const [name, fail, reason] of [
        ['exits before the server is ready', (f: FakeFront) => f.emit('exit', 1, null), /it exited before the server was ready \(code=1/],
        ['fails to spawn', (f: FakeFront) => f.emit('error', new Error('spawn EACCES')), /it could not be started \(spawn EACCES\)/],
    ] as const) {
        it(`fails with a clear error, and never forks the server, when coc-server ${name}`, async () => {
            const front = new FakeFront();
            const fork = vi.fn();
            const started = attachOrStart({
                frontBinary: '/app/coc-server',
                deps: {
                    probeHealth: async () => false,
                    findFreePort: async () => 4000,
                    spawnFront: () => { setImmediate(() => fail(front)); return asChild(front); },
                    fork,
                    probeIntervalMs: 1,
                },
            });
            await expect(started).rejects.toThrow(reason);
            await expect(started).rejects.toThrow(/^coc-server can't start: .*Reinstall CoC/);
            await expect(started).rejects.toMatchObject({ name: 'FrontStartError' });
            expect(front.killed).toBe(true);
            expect(fork).not.toHaveBeenCalled();
        });
    }

    it('fails, and never forks the server, when spawning coc-server throws', async () => {
        const fork = vi.fn();
        await expect(attachOrStart({
            frontBinary: '/app/coc-server',
            deps: {
                probeHealth: async () => false,
                findFreePort: async () => 4000,
                spawnFront: () => { throw new Error('EINVAL'); },
                fork,
            },
        })).rejects.toThrow(/coc-server can't start: it could not be started \(EINVAL\)/);
        expect(fork).not.toHaveBeenCalled();
    });

    it('rejects on a readiness timeout and stops coc-server, without a second start', async () => {
        const front = new FakeFront();
        const fork = vi.fn();
        vi.useFakeTimers();
        const started = expect(attachOrStart({
            frontBinary: '/app/coc-server',
            startTimeoutMs: 50,
            deps: {
                probeHealth: async () => false,
                findFreePort: async () => 4000,
                spawnFront: () => asChild(front),
                fork,
                probeIntervalMs: 10_000,
            },
        })).rejects.toThrow(/Timed out after/);
        // Long enough for coc-server to move a large chat database.
        await vi.advanceTimersByTimeAsync(DATABASE_MOVE_LIMIT_MS);
        expect(front.killed).toBe(false);
        await vi.advanceTimersByTimeAsync(50);
        await started;
        vi.useRealTimers();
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

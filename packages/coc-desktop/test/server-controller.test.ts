/**
 * Unit tests for the AC-02 attach-or-start server controller.
 *
 * These exercise the pure orchestration + helpers without Electron: the fork,
 * health probe, and free-port lookup are injected so we can assert the
 * attach-vs-start decision, preferred-port fallback, the child env
 * (`ELECTRON_RUN_AS_NODE`, shared `~/.coc` dataDir), and the `listening`
 * handshake.
 */

import { EventEmitter } from 'events';
import * as http from 'http';
import * as path from 'path';
import { describe, it, expect, afterEach, vi } from 'vitest';
import type { ChildProcess } from 'child_process';
import {
    attachOrStart,
    restartOnRequest,
    probeHealth,
    findFreePort,
    formatUrl,
    defaultDataDir,
    forwardChildOutput,
    shouldCaptureChildOutput,
    CLI_DEFAULT_PORT,
    RESTART_EXIT_CODE,
    DEFAULT_HOST,
} from '../src/server-controller';

/** A fake forked child: an EventEmitter that records kill() and can be driven. */
class FakeChild extends EventEmitter {
    public killed = false;
    /** Optional piped streams (present only when the fork used `pipe` stdio). */
    public stdout: EventEmitter | null = null;
    public stderr: EventEmitter | null = null;
    constructor(opts: { piped?: boolean } = {}) {
        super();
        if (opts.piped) {
            this.stdout = new EventEmitter();
            this.stderr = new EventEmitter();
        }
    }
    kill(): boolean {
        this.killed = true;
        return true;
    }
    emitListening(port: number): void {
        // Emit after the caller has subscribed (next tick).
        setImmediate(() => this.emit('message', { type: 'listening', port }));
    }
}

const servers: http.Server[] = [];
afterEach(async () => {
    await Promise.all(
        servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
    );
});

/** Spin up a throwaway HTTP server with a given /api/health response. */
function startHealthServer(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<number> {
    return new Promise((resolve) => {
        const srv = http.createServer(handler);
        servers.push(srv);
        srv.listen(0, DEFAULT_HOST, () => {
            const addr = srv.address();
            resolve(typeof addr === 'object' && addr ? addr.port : 0);
        });
    });
}

describe('formatUrl', () => {
    it('builds a loopback http url', () => {
        expect(formatUrl('127.0.0.1', 4000)).toBe('http://127.0.0.1:4000');
    });
    it('brackets IPv6 hosts and rewrites wildcard binds', () => {
        expect(formatUrl('::1', 8080)).toBe('http://[::1]:8080');
        expect(formatUrl('0.0.0.0', 5000)).toBe('http://127.0.0.1:5000');
    });
});

describe('defaultDataDir', () => {
    it('resolves to ~/.coc (shared with the CLI)', () => {
        expect(defaultDataDir().endsWith(`${require('path').sep}.coc`)).toBe(true);
    });
});

describe('probeHealth', () => {
    it('is true when the server answers /api/health with status ok', async () => {
        const port = await startHealthServer((_req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'ok', uptime: 1, processCount: 0 }));
        });
        await expect(probeHealth(DEFAULT_HOST, port)).resolves.toBe(true);
    });

    it('is false on a non-200 status', async () => {
        const port = await startHealthServer((_req, res) => {
            res.writeHead(503);
            res.end('nope');
        });
        await expect(probeHealth(DEFAULT_HOST, port)).resolves.toBe(false);
    });

    it('is false when the body is not {status:"ok"}', async () => {
        const port = await startHealthServer((_req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'degraded' }));
        });
        await expect(probeHealth(DEFAULT_HOST, port)).resolves.toBe(false);
    });

    it('is false when nothing is listening', async () => {
        const free = await findFreePort();
        await expect(probeHealth(DEFAULT_HOST, free, 300)).resolves.toBe(false);
    });
});

describe('findFreePort', () => {
    it('returns the preferred port when it is available', async () => {
        const preferred = await findFreePort();
        await expect(findFreePort(DEFAULT_HOST, preferred)).resolves.toBe(preferred);
    });

    it('falls back to an ephemeral port when the preferred port is occupied', async () => {
        const occupied = await startHealthServer((_req, res) => res.end());
        const port = await findFreePort(DEFAULT_HOST, occupied);
        expect(port).toBeGreaterThan(0);
        expect(port).not.toBe(occupied);
    });

    it('returns a bindable ephemeral port', async () => {
        const port = await findFreePort();
        expect(port).toBeGreaterThan(0);
        // The port must actually be free to bind right now.
        await new Promise<void>((resolve, reject) => {
            const srv = http.createServer();
            srv.on('error', reject);
            srv.listen(port, DEFAULT_HOST, () => srv.close(() => resolve()));
        });
    });
});

describe('attachOrStart', () => {
    it('ATTACHES to an existing healthy server without forking', async () => {
        let forkCalled = false;
        const handle = await attachOrStart({
            deps: {
                probeHealth: async () => true,
                findFreePort: async () => 55555,
                fork: () => {
                    forkCalled = true;
                    return new FakeChild() as unknown as ChildProcess;
                },
            },
        });

        expect(forkCalled).toBe(false);
        expect(handle.started).toBe(false);
        expect(handle.port).toBe(CLI_DEFAULT_PORT);
        expect(handle.url).toBe(formatUrl(DEFAULT_HOST, CLI_DEFAULT_PORT));
        expect(handle.child).toBeUndefined();
    });

    it('STARTS a forked server on the preferred port with the right child env', async () => {
        const child = new FakeChild();
        let forkedPath = '';
        let forkedEnv: NodeJS.ProcessEnv = {};
        let requestedPreferredPort: number | undefined;
        const preferredPort = 56358;
        const handle = await attachOrStart({
            dataDir: '/tmp/shared-coc',
            serverEntryPath: '/abs/dist/server-entry.js',
            attachPort: preferredPort,
            deps: {
                probeHealth: async () => false,
                findFreePort: async (_host, requestedPort) => {
                    requestedPreferredPort = requestedPort;
                    return requestedPort!;
                },
                fork: (modulePath, env) => {
                    forkedPath = modulePath;
                    forkedEnv = env;
                    child.emitListening(preferredPort);
                    return child as unknown as ChildProcess;
                },
            },
        });

        expect(forkedPath).toBe('/abs/dist/server-entry.js');
        expect(forkedEnv.ELECTRON_RUN_AS_NODE).toBe('1');
        expect(forkedEnv.COC_DESKTOP_HOST).toBe(DEFAULT_HOST);
        expect(forkedEnv.COC_DESKTOP_PORT).toBe(String(preferredPort));
        expect(forkedEnv.COC_DESKTOP_DATA_DIR).toBe('/tmp/shared-coc');
        expect(forkedEnv).not.toHaveProperty('SHORTCUTS_PROFILE');
        expect(requestedPreferredPort).toBe(preferredPort);

        expect(handle.started).toBe(true);
        expect(handle.port).toBe(preferredPort);
        expect(handle.url).toBe(formatUrl(DEFAULT_HOST, preferredPort));
        expect(handle.child).toBe(child as unknown as ChildProcess);
    });

    it('forwards the startup-resolved JSON profile only to a server it forks', async () => {
        const child = new FakeChild();
        const profileFile = path.resolve('profiles', 'custom.json');
        const fork = vi.fn((_modulePath: string, env: NodeJS.ProcessEnv) => {
            expect(env.SHORTCUTS_PROFILE).toBe(profileFile);
            expect(Object.keys(env).sort()).toEqual([
                'COC_DESKTOP_DATA_DIR', 'COC_DESKTOP_HOST', 'COC_DESKTOP_PORT', 'ELECTRON_RUN_AS_NODE', 'SHORTCUTS_PROFILE',
            ]);
            child.emitListening(4000);
            return child as unknown as ChildProcess;
        });
        const deps = { probeHealth: vi.fn(async () => false), findFreePort: vi.fn(async () => 4000), fork };
        const owned = await attachOrStart({ tunnelProfileFile: profileFile, deps });
        expect(owned.started).toBe(true);
        expect(fork).toHaveBeenCalledTimes(1);

        fork.mockClear();
        deps.probeHealth.mockResolvedValue(true);
        deps.findFreePort.mockClear();
        const external = await attachOrStart({ tunnelProfileFile: profileFile, deps });
        expect(external.started).toBe(false);
        expect(fork).not.toHaveBeenCalled();
        expect(deps.findFreePort).not.toHaveBeenCalled();
    });

    it('uses the fallback port when the preferred port is occupied by another process', async () => {
        const child = new FakeChild();
        const handle = await attachOrStart({
            attachPort: 41000,
            deps: {
                probeHealth: async () => false,
                findFreePort: async (_host, preferredPort) => {
                    expect(preferredPort).toBe(41000);
                    return 49222;
                },
                fork: (_modulePath, env) => {
                    expect(env.COC_DESKTOP_PORT).toBe('49222');
                    child.emitListening(49222);
                    return child as unknown as ChildProcess;
                },
            },
        });

        expect(handle.started).toBe(true);
        expect(handle.port).toBe(49222);
    });

    it('trusts the port the child actually bound, even if it differs', async () => {
        const child = new FakeChild();
        const handle = await attachOrStart({
            deps: {
                probeHealth: async () => false,
                findFreePort: async () => 40000,
                fork: () => {
                    child.emitListening(40123); // bound a different port than requested
                    return child as unknown as ChildProcess;
                },
            },
        });
        expect(handle.port).toBe(40123);
    });

    it('rejects and kills the child when it reports an error', async () => {
        const child = new FakeChild();
        await expect(
            attachOrStart({
                deps: {
                    probeHealth: async () => false,
                    findFreePort: async () => 41000,
                    fork: () => {
                        setImmediate(() => child.emit('message', { type: 'error', message: 'boom' }));
                        return child as unknown as ChildProcess;
                    },
                },
            }),
        ).rejects.toThrow('boom');
        expect(child.killed).toBe(true);
    });

    it('rejects and kills the child when it exits before listening', async () => {
        const child = new FakeChild();
        await expect(
            attachOrStart({
                deps: {
                    probeHealth: async () => false,
                    findFreePort: async () => 42000,
                    fork: () => {
                        setImmediate(() => child.emit('exit', 1, null));
                        return child as unknown as ChildProcess;
                    },
                },
            }),
        ).rejects.toThrow(/exited before listening/);
        expect(child.killed).toBe(true);
    });

    it('rejects on start timeout', async () => {
        const child = new FakeChild(); // never emits listening
        await expect(
            attachOrStart({
                startTimeoutMs: 50,
                deps: {
                    probeHealth: async () => false,
                    findFreePort: async () => 43000,
                    fork: () => child as unknown as ChildProcess,
                },
            }),
        ).rejects.toThrow(/Timed out/);
        expect(child.killed).toBe(true);
    });

    describe('default start timeout (slow VM regression: was 30s)', () => {
        afterEach(() => { vi.useRealTimers(); });

        /** Start with the default timeout; resolves once the child has been forked. */
        async function startWithDefaultTimeout() {
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
            const child = new FakeChild();
            let forked!: () => void;
            const forkedPromise = new Promise<void>((resolve) => { forked = resolve; });
            const promise = attachOrStart({
                deps: {
                    probeHealth: async () => false,
                    findFreePort: async () => 44000,
                    fork: () => { forked(); return child as unknown as ChildProcess; },
                },
            });
            // Observe the outcome without leaving an unhandled rejection behind.
            const outcome = promise.then(
                (handle) => ({ handle, error: undefined as Error | undefined }),
                (error: Error) => ({ handle: undefined, error }),
            );
            await forkedPromise;
            return { child, outcome };
        }

        it('accepts a server that reports listening after 30s but before 120s', async () => {
            const { child, outcome } = await startWithDefaultTimeout();
            await vi.advanceTimersByTimeAsync(31_000);
            child.emit('message', { type: 'listening', port: 44000 });
            const { handle, error } = await outcome;
            expect(error).toBeUndefined();
            expect(handle).toMatchObject({ port: 44000, started: true });
            expect(child.killed).toBe(false);
        });

        it('times out at 120s and kills the child', async () => {
            const { child, outcome } = await startWithDefaultTimeout();
            let settled = false;
            void outcome.then(() => { settled = true; });
            await vi.advanceTimersByTimeAsync(119_999);
            expect(settled).toBe(false);
            expect(child.killed).toBe(false);
            await vi.advanceTimersByTimeAsync(1);
            const { error } = await outcome;
            expect(error?.message).toMatch(/Timed out after 120000ms/);
            expect(child.killed).toBe(true);
        });

        it('still propagates a child error reported after 30s', async () => {
            const { child, outcome } = await startWithDefaultTimeout();
            await vi.advanceTimersByTimeAsync(60_000);
            child.emit('message', { type: 'error', message: 'slow boom' });
            const { error } = await outcome;
            expect(error?.message).toBe('slow boom');
            expect(child.killed).toBe(true);
        });

        it('still propagates a child exit after 30s', async () => {
            const { child, outcome } = await startWithDefaultTimeout();
            await vi.advanceTimersByTimeAsync(60_000);
            child.emit('exit', 1, null);
            const { error } = await outcome;
            expect(error?.message).toMatch(/exited before listening/);
            expect(child.killed).toBe(true);
        });
    });

    it('forwards a started server\'s piped stdout/stderr to onServerOutput (Fix 2)', async () => {
        const child = new FakeChild({ piped: true });
        const captured: string[] = [];
        const handle = await attachOrStart({
            onServerOutput: (chunk) => captured.push(chunk.toString()),
            deps: {
                probeHealth: async () => false,
                findFreePort: async () => 44000,
                fork: () => {
                    child.emitListening(44000);
                    return child as unknown as ChildProcess;
                },
            },
        });
        expect(handle.started).toBe(true);
        // The pipe wiring is synchronous; child output now reaches the sink.
        child.stdout!.emit('data', Buffer.from('server up\n'));
        child.stderr!.emit('data', 'a warning\n');
        expect(captured).toEqual(['server up\n', 'a warning\n']);
    });

    it('does not forward when attaching to an external server (Fix 2)', async () => {
        const captured: string[] = [];
        const handle = await attachOrStart({
            onServerOutput: (chunk) => captured.push(chunk.toString()),
            deps: {
                probeHealth: async () => true,
                findFreePort: async () => 55555,
                fork: () => new FakeChild({ piped: true }) as unknown as ChildProcess,
            },
        });
        expect(handle.started).toBe(false);
        expect(captured).toEqual([]);
    });
});

describe('restartOnRequest', () => {
    /** A started server whose forks are recorded; each reports `listening` unless `next` says otherwise. */
    async function started(next: (child: FakeChild, port: number) => void = (child, port) => child.emitListening(port)) {
        const children: FakeChild[] = [];
        const envs: NodeJS.ProcessEnv[] = [];
        const probe = vi.fn(async () => false);
        const findPort = vi.fn(async () => 4321);
        const options = {
            dataDir: '/data', env: { COC_STORE_OWNER_SQLITE: 'server' }, tunnelProfileFile: 'profile.json',
            deps: {
                probeHealth: probe, findFreePort: findPort,
                fork: (_path: string, env: NodeJS.ProcessEnv) => {
                    const child = new FakeChild();
                    envs.push(env);
                    (children.length === 0 ? (c: FakeChild, p: number) => c.emitListening(p) : next)(child, Number(env.COC_DESKTOP_PORT));
                    children.push(child);
                    return child as unknown as ChildProcess;
                },
            },
        };
        const handle = await attachOrStart(options);
        const hooks = { isQuitting: vi.fn(() => false), onRestarted: vi.fn(), onFailed: vi.fn() };
        restartOnRequest(handle, options, hooks);
        return { handle, hooks, children, envs, probe, findPort };
    }
    const settle = () => new Promise(resolve => setTimeout(resolve, 20));

    it('starts the server again after exit code 75, every time, with the same environment and port', async () => {
        const { handle, hooks, children, envs, probe, findPort } = await started();
        for (const round of [1, 2]) {
            children[round - 1].emit('exit', RESTART_EXIT_CODE, null);
            expect(handle.child).toBeUndefined();
            await vi.waitFor(() => expect(hooks.onRestarted).toHaveBeenCalledTimes(round));
            expect(handle).toMatchObject({ started: true, port: 4321, url: 'http://127.0.0.1:4321' });
            expect(handle.child).toBe(children[round]);
            expect(envs[round]).toEqual(envs[0]);
        }
        expect(children).toHaveLength(3);
        expect(hooks.onFailed).not.toHaveBeenCalled();
        // Only the first start may attach to another server or pick a port.
        expect(probe).toHaveBeenCalledTimes(1);
        expect(findPort).toHaveBeenCalledTimes(1);
    });

    it.each([[0, null], [1, null], [null, 'SIGKILL']])('leaves a server that ends with code %s, signal %s stopped', async (code, signal) => {
        const { children, hooks } = await started();
        children[0].emit('exit', code, signal);
        await settle();
        expect(children).toHaveLength(1);
        expect(hooks.onRestarted).not.toHaveBeenCalled();
    });

    it('does not start it again while the app quits', async () => {
        const { children, hooks } = await started();
        hooks.isQuitting.mockReturnValue(true);
        children[0].emit('exit', RESTART_EXIT_CODE, null);
        await settle();
        expect(children).toHaveLength(1);
    });

    it('reports a failed start once and does not try again', async () => {
        const { children, hooks } = await started(child => {
            setImmediate(() => child.emit('message', { type: 'error', message: 'port 4321 is taken' }));
        });
        children[0].emit('exit', RESTART_EXIT_CODE, null);
        await vi.waitFor(() => expect(hooks.onFailed).toHaveBeenCalledTimes(1));
        expect(hooks.onFailed.mock.calls[0][0]).toMatchObject({ message: 'port 4321 is taken' });
        children[1].emit('exit', RESTART_EXIT_CODE, null);
        await settle();
        expect(children).toHaveLength(2);
        expect(hooks.onRestarted).not.toHaveBeenCalled();
    });

    it('ignores an attached server', () => {
        const child = new FakeChild();
        restartOnRequest(
            { host: DEFAULT_HOST, port: 4000, url: 'http://127.0.0.1:4000', started: false, child: child as unknown as ChildProcess },
            {}, { isQuitting: () => false, onRestarted: vi.fn(), onFailed: vi.fn() },
        );
        expect(child.listenerCount('exit')).toBe(0);
    });
});

describe('shouldCaptureChildOutput', () => {
    it('captures only when a sink is wired AND there is no TTY', () => {
        expect(shouldCaptureChildOutput(true, false)).toBe(true); // packaged: pipe+capture
        expect(shouldCaptureChildOutput(true, true)).toBe(false); // dev TTY: inherit
        expect(shouldCaptureChildOutput(false, false)).toBe(false); // no sink
        expect(shouldCaptureChildOutput(false, true)).toBe(false); // no sink
    });
});

describe('forwardChildOutput', () => {
    it('pipes stdout and stderr data into the sink', () => {
        const child = new FakeChild({ piped: true });
        const captured: string[] = [];
        forwardChildOutput(child as unknown as ChildProcess, (c) => captured.push(c.toString()));
        child.stdout!.emit('data', 'out\n');
        child.stderr!.emit('data', Buffer.from('err\n'));
        expect(captured).toEqual(['out\n', 'err\n']);
    });

    it('is a no-op when the child has no piped streams', () => {
        const child = new FakeChild(); // stdout/stderr are null (inherit mode)
        expect(() =>
            forwardChildOutput(child as unknown as ChildProcess, () => {
                throw new Error('should not be called');
            }),
        ).not.toThrow();
    });

    it('swallows sink errors so a logging failure never wedges the pipe', () => {
        const child = new FakeChild({ piped: true });
        forwardChildOutput(child as unknown as ChildProcess, () => {
            throw new Error('sink down');
        });
        expect(() => child.stdout!.emit('data', 'x\n')).not.toThrow();
    });
});

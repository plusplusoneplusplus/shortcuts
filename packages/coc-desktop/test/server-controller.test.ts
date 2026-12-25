/**
 * Unit tests for the AC-02 attach-or-start server controller.
 *
 * These exercise the pure orchestration + helpers without Electron: starting
 * coc-server, the health probe, and the free-port lookup are injected so we can
 * assert the attach-vs-start decision, preferred-port fallback and the child env
 * (`ELECTRON_RUN_AS_NODE`, shared `~/.coc` dataDir). `server-front.test.ts` has
 * readiness and the ways a start fails.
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

/** A fake coc-server: an EventEmitter that records kill() and can be driven. */
class FakeChild extends EventEmitter {
    public killed = false;
    /** Optional piped streams (present only with `pipe` stdio). */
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

const FRONT = '/app/coc-server';
const asChild = (child: FakeChild) => child as unknown as ChildProcess;

describe('attachOrStart', () => {
    /** Nothing to attach to; a started server is healthy at once. */
    const nothingRuns = () => {
        let probes = 0;
        return vi.fn(async () => probes++ > 0);
    };

    it('ATTACHES to an existing healthy server without starting one', async () => {
        const spawnFront = vi.fn(() => asChild(new FakeChild()));
        const handle = await attachOrStart({
            frontBinary: FRONT,
            deps: { probeHealth: async () => true, findFreePort: async () => 55555, spawnFront },
        });

        expect(spawnFront).not.toHaveBeenCalled();
        expect(handle.started).toBe(false);
        expect(handle.port).toBe(CLI_DEFAULT_PORT);
        expect(handle.url).toBe(formatUrl(DEFAULT_HOST, CLI_DEFAULT_PORT));
        expect(handle.child).toBeUndefined();
    });

    it('passes a server it starts only what it was given', async () => {
        const profileFile = path.resolve('profiles', 'custom.json');
        const envs: NodeJS.ProcessEnv[] = [];
        for (const tunnelProfileFile of [undefined, profileFile]) {
            const handle = await attachOrStart({
                frontBinary: FRONT,
                tunnelProfileFile,
                deps: {
                    probeHealth: nothingRuns(), findFreePort: async () => 4000,
                    spawnFront: (_binary, _args, env) => { envs.push(env); return asChild(new FakeChild()); },
                },
            });
            expect(handle.started).toBe(true);
        }
        const always = ['COC_DESKTOP_DATA_DIR', 'COC_DESKTOP_HOST', 'COC_DESKTOP_PORT', 'COC_DESKTOP_STDIN_CONTROL', 'ELECTRON_RUN_AS_NODE'];
        expect(envs.map(env => Object.keys(env).sort())).toEqual([always, [...always, 'SHORTCUTS_PROFILE']]);
        expect(envs[1].SHORTCUTS_PROFILE).toBe(profileFile);
    });

    it('uses the fallback port when the preferred port is occupied by another process', async () => {
        const findFreePort = vi.fn(async () => 49222);
        const spawnFront = vi.fn((_binary: string, _args: string[], _env: NodeJS.ProcessEnv) => asChild(new FakeChild()));
        const handle = await attachOrStart({ frontBinary: FRONT, attachPort: 41000, deps: { probeHealth: nothingRuns(), findFreePort, spawnFront } });

        expect(findFreePort).toHaveBeenCalledWith(DEFAULT_HOST, 41000);
        expect(spawnFront.mock.calls[0][1]).toEqual(expect.arrayContaining(['--port', '49222']));
        expect(spawnFront.mock.calls[0][2].COC_DESKTOP_PORT).toBe('49222');
        expect(handle).toMatchObject({ started: true, port: 49222, url: 'http://127.0.0.1:49222' });
    });

    describe('default start timeout (slow VM regression: was 30s)', () => {
        afterEach(() => { vi.useRealTimers(); });

        /** Start with the default timeout; resolves once coc-server runs. */
        async function startWithDefaultTimeout() {
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
            const child = new FakeChild();
            const state = { healthy: false };
            const spawnFront = vi.fn((_binary: string, _args: string[]) => asChild(child));
            const outcome = attachOrStart({
                frontBinary: FRONT,
                deps: { probeHealth: async () => state.healthy, findFreePort: async () => 44000, spawnFront },
            }).then(
                handle => ({ handle, error: undefined as Error | undefined }),
                (error: Error) => ({ handle: undefined, error }),
            );
            await vi.waitFor(() => expect(child.listenerCount('exit')).toBe(1));
            return { child, state, outcome, args: spawnFront.mock.calls[0][1] };
        }

        it('gives coc-server 120s, and accepts one that is ready after 30s', async () => {
            const { child, state, outcome, args } = await startWithDefaultTimeout();
            expect(args[args.indexOf('--ready-timeout') + 1]).toBe('120');
            await vi.advanceTimersByTimeAsync(31_000);
            state.healthy = true;
            await vi.advanceTimersByTimeAsync(250);
            const { handle, error } = await outcome;
            expect(error).toBeUndefined();
            expect(handle).toMatchObject({ port: 44000, started: true });
            expect(child.killed).toBe(false);
        });

        it('still hears of an exit after 30s', async () => {
            const { child, outcome } = await startWithDefaultTimeout();
            await vi.advanceTimersByTimeAsync(60_000);
            child.emit('exit', 1, null);
            const { error } = await outcome;
            expect(error?.message).toMatch(/exited before the server was ready/);
            expect(child.killed).toBe(true);
        });
    });

    it('does not forward the output of an external server (Fix 2)', async () => {
        const captured: string[] = [];
        const handle = await attachOrStart({
            frontBinary: FRONT,
            onServerOutput: (chunk) => captured.push(chunk.toString()),
            deps: { probeHealth: async () => true },
        });
        expect(handle.started).toBe(false);
        expect(captured).toEqual([]);
    });
});

describe('restartOnRequest', () => {
    /** A started server whose starts are recorded; each is healthy at once, unless `next` ends it. */
    async function started(next?: (child: FakeChild) => void) {
        const children: FakeChild[] = [];
        const envs: NodeJS.ProcessEnv[] = [];
        const attachProbe = vi.fn();
        const probe = async () => {
            if (children.length === 0) {attachProbe();}
            return children.length === 1 || (children.length > 1 && !next);
        };
        const findPort = vi.fn(async () => 4321);
        const options = {
            frontBinary: FRONT, dataDir: '/data', env: { COC_STORE_OWNER_SQLITE: 'server' }, tunnelProfileFile: 'profile.json',
            deps: {
                probeHealth: probe, findFreePort: findPort,
                spawnFront: (_binary: string, _args: string[], env: NodeJS.ProcessEnv) => {
                    const child = new FakeChild();
                    envs.push(env);
                    if (children.length > 0) {next?.(child);}
                    children.push(child);
                    return asChild(child);
                },
            },
        };
        const handle = await attachOrStart(options);
        const hooks = { isQuitting: vi.fn(() => false), onRestarted: vi.fn(), onFailed: vi.fn() };
        restartOnRequest(handle, options, hooks);
        return { handle, hooks, children, envs, attachProbe, findPort };
    }
    const settle = () => new Promise(resolve => setTimeout(resolve, 20));

    it('starts the server again after exit code 75, every time, with the same environment and port', async () => {
        const { handle, hooks, children, envs, attachProbe, findPort } = await started();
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
        expect(attachProbe).toHaveBeenCalledTimes(1);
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
            setImmediate(() => child.emit('error', new Error('port 4321 is taken')));
        });
        children[0].emit('exit', RESTART_EXIT_CODE, null);
        await vi.waitFor(() => expect(hooks.onFailed).toHaveBeenCalledTimes(1));
        expect(hooks.onFailed.mock.calls[0][0]).toMatchObject({ message: expect.stringContaining('port 4321 is taken') });
        children[1].emit('exit', RESTART_EXIT_CODE, null);
        await settle();
        expect(children).toHaveLength(2);
        expect(hooks.onRestarted).not.toHaveBeenCalled();
    });

    it('ignores an attached server', () => {
        const child = new FakeChild();
        restartOnRequest(
            { host: DEFAULT_HOST, port: 4000, url: 'http://127.0.0.1:4000', started: false, child: child as unknown as ChildProcess },
            { frontBinary: FRONT }, { isQuitting: () => false, onRestarted: vi.fn(), onFailed: vi.fn() },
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

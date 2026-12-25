/**
 * CoC Desktop — server controller (AC-02).
 *
 * Implements the "attach-or-start" lifecycle for the embedded CoC server:
 *
 *   1. Probe `GET /api/health` on the well-known CLI port (4000). If a healthy
 *      server is already running (e.g. a `coc serve` launched from a terminal),
 *      ATTACH to it — record that we did not start it so we never shut it down.
 *   2. Otherwise reuse that well-known port when it is free, falling back to a
 *      free ephemeral port only when another process already occupies it, then
 *      start coc-server (see server-front.ts) there. It runs `server-entry.js`
 *      as Electron's Node via `ELECTRON_RUN_AS_NODE`, which boots
 *      `createExecutionServer()` against the shared `~/.coc` data dir. It is
 *      ready when `GET /api/health` answers. If coc-server cannot start or
 *      exits before that, the start fails with a {@link FrontStartError} the
 *      app shows.
 *
 * A server we started that exits with {@link RESTART_EXIT_CODE} asked to be
 * started again; {@link restartOnRequest} does that.
 *
 * This module deliberately imports NOTHING from `electron` so it can be unit
 * tested under plain Node/vitest. The real `spawnFront`, `probeHealth`, and
 * `findFreePort` are injectable via {@link AttachOrStartOptions.deps}.
 */

import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { spawn, ChildProcess } from 'child_process';
import { augmentPathWithBundledAgents } from './agent-bin-path';
import { appendExecutableSearchPaths, pathEnvKey } from './executable-search-paths';
import { DATABASE_MOVE_LIMIT_MS, frontArgs, FRONT_STOP_HINT, readFrontStart, shutdownLine } from './server-front';

/** Default loopback bind address — the server is never exposed off-box. */
export const DEFAULT_HOST = '127.0.0.1';

/** The well-known port a CLI `coc serve` binds by default (attach target). */
export const CLI_DEFAULT_PORT = 4000;

/** Default wait for a server we start to be ready; slow VMs need minutes. */
export const DEFAULT_START_TIMEOUT_MS = 120_000;

/** What a server exits with to be started again: ServerService.RestartServer without coc-serve-loop.sh. */
export const RESTART_EXIT_CODE = 75;

/** Default shared data dir — the same `~/.coc` the CLI uses. */
export function defaultDataDir(): string {
    return path.join(os.homedir(), '.coc');
}

/** A running (or attached) CoC server, as seen by the Electron main process. */
export interface ServerHandle {
    host: string;
    port: number;
    url: string;
    /** true → this process started the server; false → we attached to an external one. */
    started: boolean;
    /** coc-server, present only when `started` is true. */
    child?: ChildProcess;
    /** Ask the server to shut down, present only when `started` is true. */
    requestShutdown?: (drain: boolean) => void;
}

/** Injectable seams (overridden in tests). */
export interface AttachOrStartDeps {
    probeHealth?: (host: string, port: number, timeoutMs?: number) => Promise<boolean>;
    findFreePort?: (host: string, preferredPort?: number) => Promise<number>;
    /** Start coc-server with these arguments and the server's environment. */
    spawnFront?: (binary: string, args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
    /** Pause between readiness probes through the front (default 250 ms). */
    probeIntervalMs?: number;
}

export interface AttachOrStartOptions {
    /** Shared data dir handed to the server we start (default `~/.coc`). */
    dataDir?: string;
    /** Bind address (default `127.0.0.1`). */
    host?: string;
    /** Port probed to detect an already-running CLI server (default `4000`). */
    attachPort?: number;
    /** Start on exactly this port: no attach, no other port when it is taken. */
    port?: number;
    /** Path to the compiled `server-entry.js` (default next to this file). */
    serverEntryPath?: string;
    /** How long to wait for the server we start to be ready (default {@link DEFAULT_START_TIMEOUT_MS}). */
    startTimeoutMs?: number;
    /**
     * Fix 2: sink for the started server's stdout/stderr. When provided (and there
     * is no TTY to inherit to), the child gets piped stdio and every
     * chunk is forwarded here so a Finder/Dock-launched app can capture the
     * server's output to a file. Only used for a server WE start — attach mode
     * never touches the external process. Absent → previous inherit behavior.
     */
    onServerOutput?: (chunk: string | Buffer) => void;
    /** coc-server is moving the chat database, which can take minutes. */
    onDatabaseMove?: () => void;
    /**
     * Installation-wide executable search paths (see `executable-search-paths.ts`)
     * appended to the PATH of a server we start. Never applied to an attached server.
     */
    executableSearchPaths?: readonly string[];
    /** Startup-resolved JSON profile path, forwarded only to a server we start. */
    tunnelProfileFile?: string;
    /** coc-server, which a server we start runs behind (see server-front.ts). */
    frontBinary: string;
    /** Added to the environment of a server we start. */
    env?: NodeJS.ProcessEnv;
    deps?: AttachOrStartDeps;
}

/** Build a browser-loadable URL, bracketing IPv6 hosts like the server does. */
export function formatUrl(host: string, port: number): string {
    const hostForUrl = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
    const needsBrackets = hostForUrl.includes(':') && !hostForUrl.startsWith('[');
    return `http://${needsBrackets ? `[${hostForUrl}]` : hostForUrl}:${port}`;
}

/**
 * Resolve true iff a CoC server answers `GET /api/health` with `{status:'ok'}`.
 * Any connection error, non-200 status, timeout, or unparseable body → false.
 */
export function probeHealth(host: string, port: number, timeoutMs = 1000): Promise<boolean> {
    return new Promise((resolve) => {
        const req = http.get({ host, port, path: '/api/health', timeout: timeoutMs }, (res) => {
            if (res.statusCode !== 200) {
                res.resume();
                resolve(false);
                return;
            }
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => { body += chunk; });
            res.on('end', () => {
                try {
                    resolve((JSON.parse(body) as { status?: string })?.status === 'ok');
                } catch {
                    resolve(false);
                }
            });
        });
        req.on('error', () => resolve(false));
        req.on('timeout', () => { req.destroy(); resolve(false); });
    });
}

/** Acquire `preferredPort` when available, otherwise return a free ephemeral port. */
export function findFreePort(host: string = DEFAULT_HOST, preferredPort = 0): Promise<number> {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.unref();
        let fellBack = preferredPort === 0;
        srv.on('error', (err: NodeJS.ErrnoException) => {
            if (!fellBack) {
                fellBack = true;
                srv.listen(0, host);
                return;
            }
            reject(err);
        });
        srv.listen(preferredPort, host, () => {
            const addr = srv.address();
            if (addr && typeof addr === 'object' && typeof addr.port === 'number') {
                const acquired = addr.port;
                srv.close(() => resolve(acquired));
            } else {
                srv.close(() => reject(new Error('Failed to acquire a free port')));
            }
        });
    });
}

/**
 * Decide whether the started child's stdout/stderr should be piped (captured) vs
 * inherited. Capture only when a sink is wired AND there is no TTY: with a
 * terminal (the `npm start` dev flow) we `inherit` so the child prints straight
 * to it exactly as before; without one (a packaged Finder/Dock launch) we pipe
 * so the output can be forwarded into the on-disk log. Pure for easy testing.
 */
export function shouldCaptureChildOutput(wantsSink: boolean, isTty: boolean): boolean {
    return wantsSink && !isTty;
}

/**
 * Forward a started child's piped stdout/stderr into `sink`. A no-op when the
 * streams are absent (inherit mode, or a test fake), and any sink error is
 * swallowed so logging can never crash the app or wedge the pipe.
 */
export function forwardChildOutput(
    child: Pick<ChildProcess, 'stdout' | 'stderr'>,
    sink: (chunk: string | Buffer) => void,
): void {
    const wire = (stream: NodeJS.ReadableStream | null | undefined): void => {
        if (!stream) {
            return;
        }
        stream.on('data', (chunk: string | Buffer) => {
            try {
                sink(chunk);
            } catch {
                /* logging must never crash the app */
            }
        });
    };
    wire(child.stdout);
    wire(child.stderr);
}

/**
 * PATH for a server this app starts: bundled agent folders first, then the
 * inherited PATH, then configured search paths that are not already present.
 * The PATH key keeps its inherited spelling (`Path` on Windows), so the child
 * never gets two PATH variables.
 */
export function buildServerEnv(
    baseEnv: NodeJS.ProcessEnv,
    searchPaths: readonly string[] = [],
    platform: NodeJS.Platform = process.platform,
    addBundled: (basePath: string) => string = (basePath) => augmentPathWithBundledAgents({ platform }, basePath),
): NodeJS.ProcessEnv {
    const key = pathEnvKey(baseEnv, platform);
    const withBundled = addBundled(baseEnv[key] ?? '');
    return { ...baseEnv, [key]: appendExecutableSearchPaths(withBundled, searchPaths, { platform }) };
}

/**
 * Default front spawn: coc-server with a stdin pipe (its control channel to
 * the server), output piped when capturing, and no console window on Windows.
 */
function defaultSpawnFront(binary: string, args: string[], env: NodeJS.ProcessEnv, capture: boolean, searchPaths: readonly string[]): ChildProcess {
    const merged = buildServerEnv({ ...process.env, ...env }, searchPaths);
    const output = capture ? 'pipe' : 'inherit';
    return spawn(binary, args, { env: merged, stdio: ['pipe', output, output], windowsHide: true });
}

/** coc-server failed before the server was ready. The app shows it; there is no other way to start. */
export class FrontStartError extends Error {
    override readonly name = 'FrontStartError';
    constructor(reason: string) {
        super(`coc-server can't start: ${reason}. ${FRONT_STOP_HINT}`);
    }
}

/**
 * Resolve once `GET /api/health` answers through the front on host:port.
 * Rejects with the reason the front gives when it exits first, with
 * {@link FrontStartError} when it gives none or fails to spawn, and with a
 * plain Error after `timeoutMs`.
 */
function waitForHealthy(
    child: ChildProcess,
    probe: (host: string, port: number, timeoutMs?: number) => Promise<boolean>,
    host: string,
    port: number,
    timeoutMs: number,
    intervalMs: number,
    reasonItStopped: () => Promise<string | undefined>,
): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        let settled = false;
        let poll: ReturnType<typeof setTimeout> | undefined;
        const finish = (fn: () => void) => {
            if (settled) { return; }
            settled = true;
            clearTimeout(timer);
            if (poll) { clearTimeout(poll); }
            child.removeListener('error', onError);
            child.removeListener('exit', onExit);
            fn();
        };
        const onError = (err: Error) => finish(() => reject(new FrontStartError(`it could not be started (${err.message})`)));
        const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
            finish(() => void reasonItStopped().then(reason => reject(reason
                ? new Error(reason)
                : new FrontStartError(`it exited before the server was ready (code=${code}, signal=${signal})`))));
        const timer = setTimeout(
            () => finish(() => reject(new Error(`Timed out after ${timeoutMs}ms waiting for the server behind coc-server`))),
            timeoutMs,
        );
        timer.unref();
        const check = () => {
            void probe(host, port).then((healthy) => {
                if (settled) { return; }
                if (healthy) { finish(resolve); return; }
                poll = setTimeout(check, intervalMs);
            });
        };
        child.on('error', onError);
        child.on('exit', onExit);
        check();
    });
}

/**
 * Attach to an already-running CoC server, or start our own.
 * See the module header for the full lifecycle.
 */
export async function attachOrStart(options: AttachOrStartOptions): Promise<ServerHandle> {
    const host = options.host ?? DEFAULT_HOST;
    const dataDir = options.dataDir ?? defaultDataDir();
    const attachPort = options.attachPort ?? CLI_DEFAULT_PORT;
    const startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
    const serverEntryPath = options.serverEntryPath ?? path.join(__dirname, 'server-entry.js');

    const deps = options.deps ?? {};
    const probe = deps.probeHealth ?? probeHealth;
    const findPort = deps.findFreePort ?? findFreePort;
    // Capture the started server's output only when a sink is wired and there's no
    // TTY to inherit to (see shouldCaptureChildOutput). Falls back to the previous
    // inherit behavior when no sink is provided.
    const wantsSink = typeof options.onServerOutput === 'function';
    const capture = shouldCaptureChildOutput(wantsSink, Boolean(process.stdout.isTTY));

    // 1) Attach if a healthy server is already listening on the CLI port.
    if (options.port === undefined && await probe(host, attachPort)) {
        return { host, port: attachPort, url: formatUrl(host, attachPort), started: false };
    }

    const serverEnv: NodeJS.ProcessEnv = {
        ...options.env,
        ELECTRON_RUN_AS_NODE: '1',
        COC_DESKTOP_HOST: host,
        COC_DESKTOP_DATA_DIR: dataDir,
        ...(options.tunnelProfileFile !== undefined ? { SHORTCUTS_PROFILE: options.tunnelProfileFile } : {}),
    };

    // 2) Otherwise start on the well-known port when it is free. If another
    // process occupies it but is not a healthy CoC server, fall back to an
    // ephemeral port so Desktop still starts.
    const port = options.port ?? await findPort(host, attachPort);
    const spawnFront = deps.spawnFront
        ?? ((binary, args, env) => defaultSpawnFront(binary, args, env, capture, options.executableSearchPaths ?? []));
    const args = frontArgs({ host, port, node: process.execPath, entry: serverEntryPath, readyTimeoutMs: startTimeoutMs });
    let front: ChildProcess;
    try {
        front = spawnFront(options.frontBinary, args, { ...serverEnv, COC_DESKTOP_PORT: String(port), COC_DESKTOP_STDIN_CONTROL: '1' });
    } catch (err) {
        throw new FrontStartError(`it could not be started (${err instanceof Error ? err.message : String(err)})`);
    }
    if (options.onServerOutput) {
        forwardChildOutput(front, options.onServerOutput);
    }
    const reasonItStopped = readFrontStart(front.stderr, options.onDatabaseMove);
    // The control pipe closing under a dead front must not crash the app.
    front.stdin?.on('error', () => { /* the front is gone; its exit is handled */ });
    try {
        // The front stops by itself after startTimeoutMs; this limit is for a front that hangs.
        await waitForHealthy(front, probe, host, port, startTimeoutMs + DATABASE_MOVE_LIMIT_MS, deps.probeIntervalMs ?? 250, reasonItStopped);
    } catch (err) {
        try { front.kill(); } catch { /* best-effort */ }
        throw err;
    }
    return {
        host, port, url: formatUrl(host, port), started: true, child: front,
        requestShutdown: (drain) => { front.stdin?.write(shutdownLine(drain)); },
    };
}

/**
 * Start the server behind `handle` again whenever it exits with
 * {@link RESTART_EXIT_CODE}: with the `options` it was started with, on the
 * same port, updating `handle` in place. While it is down `handle` has no child.
 * Does nothing for an attached server, whose own starter restarts it.
 */
export function restartOnRequest(
    handle: ServerHandle,
    options: AttachOrStartOptions,
    hooks: { isQuitting: () => boolean; onRestarted: () => void; onFailed: (err: unknown) => void },
): void {
    if (!handle.started) { return; }
    handle.child?.once('exit', (code) => {
        if (code !== RESTART_EXIT_CODE || hooks.isQuitting()) { return; }
        handle.child = undefined;
        handle.requestShutdown = undefined;
        attachOrStart({ ...options, host: handle.host, port: handle.port }).then((next) => {
            Object.assign(handle, next);
            restartOnRequest(handle, options, hooks);
            hooks.onRestarted();
        }).catch((err: unknown) => {
            if (!hooks.isQuitting()) { hooks.onFailed(err); }
        });
    });
}

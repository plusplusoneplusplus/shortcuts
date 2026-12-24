/**
 * `coc serve` through `coc-server`, the Rust front.
 *
 * The front (packages/coc-native/rust/server) owns the server's port and
 * proxies to a `coc serve` child it starts on a private loopback port; Rust
 * services answer there once their switch is on. The desktop app starts its
 * server this way already (coc-desktop/src/server-front.ts); this is the same
 * for the CLI:
 *
 *   coc serve (this launcher) ─ coc-server ─ node <this entry> serve -p 0 …
 *
 * The launcher only waits: it hands its options to the child, forwards
 * termination signals, and exits with the front's code, so the serve loop's
 * restart code (75) passes through unchanged.
 *
 * `COC_SERVE_RUST_FRONT=1` turns it on; anything else starts Node directly.
 * There is no fallback to Node: a missing binary, or a front that ends before
 * the server answers on its port (a cut-off file, one built for another
 * processor, a child that never got healthy), ends `coc serve` with
 * {@link FRONT_CANNOT_START_EXIT} after one last log line saying why and what
 * to do. A service manager lists that code as one not to restart on
 * (systemd: `RestartPreventExitStatus=`), so a broken coc-server stops the
 * service instead of looping. Server-owned stores or services without the
 * front fail the same way, rather than quietly staying in Node.
 */

import { spawn, type ChildProcess } from 'child_process';
import * as http from 'http';
// The subpath, not the package index: the index loads the native addon, which
// the launcher never needs (see serve-launcher.ts).
import { findCocServerBinary } from '@plusplusoneplusplus/coc-native/coc-server';

/** `1` starts `coc serve` through coc-server; anything else starts Node directly. */
export const SERVE_RUST_FRONT_ENV = 'COC_SERVE_RUST_FRONT';

/** Set by coc-server on the server it starts, so that server never starts another front. */
export const BEHIND_FRONT_ENV = 'COC_FRONT_SECRET';

/** The serve loop's pid (see server/admin/serve-loop-pid.ts). */
export const SERVE_LOOP_PID_ENV = 'COC_SERVE_LOOP_PID';

/**
 * The loop pid this launcher checked (its own parent), for the server behind
 * the front, whose parent is coc-server and not the loop.
 */
export const SERVE_LOOP_PID_VIA_FRONT_ENV = 'COC_SERVE_LOOP_PID_VIA_FRONT';

/**
 * `coc serve`'s exit code when it cannot start through coc-server as asked.
 * 78 is sysexits' EX_CONFIG: the setup is wrong, and restarting won't help.
 */
export const FRONT_CANNOT_START_EXIT = 78;

const STOP_HINT = 'Rebuild it on this machine (`npm run build:native -w packages/coc-native`), or remove COC_SERVE_RUST_FRONT and every COC_STORE_OWNER_* / COC_SERVICE_OWNER_* switch to serve without it.';

/** The last line `coc serve` logs before it exits with {@link FRONT_CANNOT_START_EXIT}. */
export function cannotStartLine(reason: string): string {
    return `coc serve: coc-server can't start: ${reason}. ${STOP_HINT}`;
}

/** Every switch in `env` that only coc-server can follow: `COC_STORE_OWNER_*` and `COC_SERVICE_OWNER_*` set to `server`, and `COC_SERVER_WITHOUT_NODE=1`; sorted. */
export function serverOwnedSwitches(env: NodeJS.ProcessEnv): string[] {
    return Object.keys(env)
        .filter(name => name === 'COC_SERVER_WITHOUT_NODE'
            ? env[name] === '1'
            : /^COC_(STORE|SERVICE)_OWNER_/i.test(name) && env[name]?.trim().toLowerCase() === 'server')
        .sort();
}

/**
 * How `coc serve` starts: undefined to start Node directly (the front is off,
 * or this is the server behind it), the coc-server binary to start through, or
 * an exit code after logging why it cannot start at all.
 */
export function serveStart(
    env: NodeJS.ProcessEnv,
    find: () => string | undefined = () => findCocServerBinary(env),
    log: (line: string) => void = line => process.stderr.write(`${line}\n`),
): undefined | { binary: string } | { exitCode: number } {
    if (env[BEHIND_FRONT_ENV]) {return undefined;}
    if (env[SERVE_RUST_FRONT_ENV] !== '1') {
        const owned = serverOwnedSwitches(env);
        if (owned.length === 0) {return undefined;}
        log(cannotStartLine(`${owned.join(', ')} need coc-server, but COC_SERVE_RUST_FRONT is not 1`));
        return { exitCode: FRONT_CANNOT_START_EXIT };
    }
    const binary = find();
    if (binary) {return { binary };}
    log(cannotStartLine('COC_SERVE_RUST_FRONT=1 but no coc-server binary was found (or set COC_SERVER_BIN)'));
    return { exitCode: FRONT_CANNOT_START_EXIT };
}

/** `serve` flags the front sets itself on its child: the address and `--no-open`. */
const FRONT_OWNED_FLAGS = new Set(['-p', '--port', '-H', '--host']);

/**
 * The `serve` arguments to hand to the child: everything after `serve`
 * except the address (the front listens there instead) and `--no-open`
 * (the child always gets it; nothing opens a browser behind the front yet).
 */
export function childServeArgs(argv: readonly string[]): string[] {
    const start = argv.indexOf('serve');
    const rest = start === -1 ? [] : argv.slice(start + 1);
    const kept: string[] = [];
    for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (arg === '--no-open') {continue;}
        if (FRONT_OWNED_FLAGS.has(arg)) { i++; continue; }
        const eq = arg.indexOf('=');
        if (eq > 0 && FRONT_OWNED_FLAGS.has(arg.slice(0, eq))) {continue;}
        if (/^-[pH]\S/.test(arg)) {continue;}
        kept.push(arg);
    }
    return kept;
}

/** coc-server's arguments to serve on host:port, running this CLI's own entry with this Node. */
export function serveFrontArgs(options: { host: string; port: number; node: string; entry: string; serveArgs: readonly string[] }): string[] {
    return [
        '--port', String(options.port),
        '--host', options.host,
        '--node', options.node,
        '--entry', options.entry,
        ...(options.serveArgs.length ? ['--', ...options.serveArgs] : []),
    ];
}

/**
 * The front's environment: the loop pid moves to
 * {@link SERVE_LOOP_PID_VIA_FRONT_ENV} only when the loop is this launcher's
 * parent, so no inherited or reused pid is ever trusted.
 */
export function serveFrontEnv(env: NodeJS.ProcessEnv, ppid: number, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
    const next: NodeJS.ProcessEnv = { ...env };
    const loop = Number(next[SERVE_LOOP_PID_ENV]);
    delete next[SERVE_LOOP_PID_ENV];
    delete next[SERVE_LOOP_PID_VIA_FRONT_ENV];
    if (platform !== 'win32' && Number.isInteger(loop) && loop > 1 && loop === ppid) {
        next[SERVE_LOOP_PID_VIA_FRONT_ENV] = String(loop);
    }
    return next;
}

const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

/** Exit code for a process that ended on a signal (128 + its number, as a shell reports it). */
export function signalExitCode(signal: NodeJS.Signals): number {
    const numbers: Partial<Record<NodeJS.Signals, number>> = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 };
    return 128 + (numbers[signal] ?? 0);
}

/** The address to probe for readiness: a wildcard bind answers on loopback. */
export function probeHost(host: string): string {
    if (host === '0.0.0.0' || host === '') {return '127.0.0.1';}
    if (host === '::' || host === '[::]') {return '::1';}
    return host;
}

/** One `GET /api/health` on host:port; true on a 2xx answer. */
export function healthAnswers(host: string, port: number, timeoutMs = 1_000): Promise<boolean> {
    return new Promise(resolve => {
        const req = http.get({ host: probeHost(host), port, path: '/api/health', timeout: timeoutMs }, res => {
            res.resume();
            resolve((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300);
        });
        req.on('timeout', () => { req.destroy(); resolve(false); });
        req.on('error', () => resolve(false));
    });
}

export interface ServeThroughFrontOptions {
    binary: string;
    host: string;
    port: number;
    argv?: readonly string[];
    env?: NodeJS.ProcessEnv;
    node?: string;
    entry?: string;
    /** Start the front (tests). */
    spawnFront?: (binary: string, args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
    log?: (line: string) => void;
    /** Whether the server answers on its port yet (tests). */
    isReady?: () => Promise<boolean>;
    /** Between readiness probes. */
    probeEveryMs?: number;
}

/**
 * Run `coc serve` through coc-server until it exits, and answer its exit code.
 * A front that cannot start, or ends before the server answers on its port,
 * answers {@link FRONT_CANNOT_START_EXIT} after logging why; Node is never
 * started in its place.
 */
export function serveThroughFront(options: ServeThroughFrontOptions): Promise<number> {
    const argv = options.argv ?? process.argv;
    const args = serveFrontArgs({
        host: options.host,
        port: options.port,
        node: options.node ?? process.execPath,
        entry: options.entry ?? argv[1],
        serveArgs: childServeArgs(argv),
    });
    return waitForFront({
        ...options,
        args,
        env: options.env ?? process.env,
        isReady: options.isReady ?? (() => healthAnswers(options.host, options.port)),
    });
}

export interface WaitForFrontOptions extends Pick<ServeThroughFrontOptions, 'binary' | 'spawnFront' | 'log' | 'probeEveryMs'> {
    args: string[];
    env: NodeJS.ProcessEnv;
    isReady: () => Promise<boolean>;
    /** coc-server says itself why it could not start, so its exit code is the answer. */
    explainsItself?: boolean;
}

/** Start coc-server with `args`, pass signals on, and answer the exit code of `coc serve`. */
export function waitForFront(options: WaitForFrontOptions): Promise<number> {
    const { args, isReady } = options;
    const env = serveFrontEnv(options.env, process.ppid);
    const log = options.log ?? (line => process.stderr.write(`${line}\n`));
    const probeEveryMs = options.probeEveryMs ?? 250;
    const start = options.spawnFront ?? ((binary, frontArgs, frontEnv) => spawn(binary, frontArgs, {
        env: frontEnv,
        stdio: 'inherit',
        // Its own process group on Unix, so a terminal Ctrl+C reaches it once,
        // through the forwarding below, and not twice.
        detached: process.platform !== 'win32',
    }));
    const cannotStart = (reason: string): number => {
        log(cannotStartLine(`${options.binary} ${reason}`));
        return FRONT_CANNOT_START_EXIT;
    };

    return new Promise(resolve => {
        let front: ChildProcess;
        try {
            front = start(options.binary, args, env);
        } catch (error) {
            resolve(cannotStart(`could not be started (${error instanceof Error ? error.message : String(error)})`));
            return;
        }
        let ready = false;
        let ended = false;
        // Asked to stop: the front's ending is then its own exit, not a failure to start.
        let stopping = false;
        const forward = (signal: NodeJS.Signals) => () => { stopping = true; front.kill(signal); };
        const handlers = FORWARDED_SIGNALS.map(signal => [signal, forward(signal)] as const);
        // Windows delivers Ctrl+C to every console process itself.
        if (process.platform !== 'win32') {
            for (const [signal, handler] of handlers) {process.on(signal, handler);}
        }
        const done = (answer: number) => {
            if (ended) {return;}
            ended = true;
            for (const [signal, handler] of handlers) {process.off(signal, handler);}
            resolve(answer);
        };
        const probe = async () => {
            while (!ended && !ready) {
                if (await isReady()) {
                    if (ended) {return;}
                    ready = true;
                    log(`coc serve: started through coc-server (${options.binary})`);
                    return;
                }
                await new Promise(r => setTimeout(r, probeEveryMs));
            }
        };
        front.once('spawn', () => { void probe(); });
        front.once('error', error => {
            if (ready || stopping) {
                done(1);
                return;
            }
            done(cannotStart(`could not be started (${error.message})`));
        });
        front.once('exit', (code, signal) => {
            if (ready || stopping || (options.explainsItself && code !== null)) {
                done(code ?? (signal ? signalExitCode(signal) : 1));
                return;
            }
            // It has logged the reason itself.
            if (code === FRONT_CANNOT_START_EXIT) {
                done(code);
                return;
            }
            done(cannotStart(`exited (${signal ? `signal ${signal}` : `code ${code}`}) before the server was ready`));
        });
    });
}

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
 * A missing binary, or one that cannot be started, also starts Node directly.
 */

import { spawn, type ChildProcess } from 'child_process';
import { findCocServerBinary } from '@plusplusoneplusplus/coc-native';

/** `1` starts `coc serve` through coc-server; anything else starts Node directly. */
export const SERVE_RUST_FRONT_ENV = 'COC_SERVE_RUST_FRONT';

/** Set by coc-server on the server it starts, so that server never starts another front. */
const BEHIND_FRONT_ENV = 'COC_FRONT_SECRET';

/** The serve loop's pid (see server/admin/serve-loop-pid.ts). */
export const SERVE_LOOP_PID_ENV = 'COC_SERVE_LOOP_PID';

/**
 * The loop pid this launcher checked (its own parent), for the server behind
 * the front, whose parent is coc-server and not the loop.
 */
export const SERVE_LOOP_PID_VIA_FRONT_ENV = 'COC_SERVE_LOOP_PID_VIA_FRONT';

/** The coc-server binary to start through, or undefined to start Node directly. */
export function serveFrontBinary(env: NodeJS.ProcessEnv, find: () => string | undefined = () => findCocServerBinary(env)): string | undefined {
    if (env[SERVE_RUST_FRONT_ENV] !== '1' || env[BEHIND_FRONT_ENV]) {return undefined;}
    return find();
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

/** Exit code for a front that ended on a signal (128 + its number, as a shell reports it). */
function signalExitCode(signal: NodeJS.Signals): number {
    const numbers: Partial<Record<NodeJS.Signals, number>> = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 };
    return 128 + (numbers[signal] ?? 0);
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
}

/**
 * Run `coc serve` through coc-server until it exits. Answers its exit code,
 * or undefined when it could not be started (start Node directly then).
 */
export function serveThroughFront(options: ServeThroughFrontOptions): Promise<number | undefined> {
    const argv = options.argv ?? process.argv;
    const args = serveFrontArgs({
        host: options.host,
        port: options.port,
        node: options.node ?? process.execPath,
        entry: options.entry ?? argv[1],
        serveArgs: childServeArgs(argv),
    });
    const env = serveFrontEnv(options.env ?? process.env, process.ppid);
    const log = options.log ?? (line => process.stderr.write(`${line}\n`));
    const start = options.spawnFront ?? ((binary, frontArgs, frontEnv) => spawn(binary, frontArgs, {
        env: frontEnv,
        stdio: 'inherit',
        // Its own process group on Unix, so a terminal Ctrl+C reaches it once,
        // through the forwarding below, and not twice.
        detached: process.platform !== 'win32',
    }));

    return new Promise(resolve => {
        let front: ChildProcess;
        try {
            front = start(options.binary, args, env);
        } catch (error) {
            log(`coc serve: could not start coc-server (${error instanceof Error ? error.message : String(error)}); starting the server directly`);
            resolve(undefined);
            return;
        }
        let spawned = false;
        const forward = (signal: NodeJS.Signals) => () => { front.kill(signal); };
        const handlers = FORWARDED_SIGNALS.map(signal => [signal, forward(signal)] as const);
        // Windows delivers Ctrl+C to every console process itself.
        if (process.platform !== 'win32') {
            for (const [signal, handler] of handlers) {process.on(signal, handler);}
        }
        const done = (code: number | undefined) => {
            for (const [signal, handler] of handlers) {process.off(signal, handler);}
            resolve(code);
        };
        front.once('spawn', () => {
            spawned = true;
            log(`coc serve: started through coc-server (${options.binary})`);
        });
        front.once('error', error => {
            if (spawned) {return;}
            log(`coc serve: could not start coc-server (${error.message}); starting the server directly`);
            done(undefined);
        });
        front.once('exit', (code, signal) => {
            if (!spawned) {return;}
            done(code ?? (signal ? signalExitCode(signal) : 1));
        });
    });
}

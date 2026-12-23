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
 * A missing binary, or a front that ends before the server answers on its
 * port (a cut-off file, one built for another processor, a child that never
 * got healthy), also starts Node directly, and says why. The server the front
 * started writes its pid to {@link SERVE_CHILD_PID_FILE_ENV}, so that Node is
 * gone before a second one opens the same data folder.
 */

import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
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

/** The server behind the front writes its pid here, so a fallback can wait for it to end. */
export const SERVE_CHILD_PID_FILE_ENV = 'COC_SERVE_CHILD_PID_FILE';

/** The coc-server binary to start through, or undefined to start Node directly. */
export function serveFrontBinary(
    env: NodeJS.ProcessEnv,
    find: () => string | undefined = () => findCocServerBinary(env),
    log: (line: string) => void = line => process.stderr.write(`${line}\n`),
): string | undefined {
    if (env[SERVE_RUST_FRONT_ENV] !== '1' || env[BEHIND_FRONT_ENV]) {return undefined;}
    const binary = find();
    if (!binary) {log('coc serve: COC_SERVE_RUST_FRONT=1 but no coc-server binary was found (build it with `npm run build:native -w packages/coc-native`, or set COC_SERVER_BIN); starting the server directly');}
    return binary;
}

/**
 * Before `coc serve` starts the Node server without coc-server: turn every
 * `COC_STORE_OWNER_*` and `COC_SERVICE_OWNER_*` set to `server` back to Node,
 * and say so. With no coc-server to own them, those stores would refuse every
 * call. Both servers keep their data in the same files, so Node reads what
 * coc-server wrote. Answers the variables it changed.
 */
export function dropServerOwners(
    env: NodeJS.ProcessEnv = process.env,
    log: (line: string) => void = line => process.stderr.write(`${line}\n`),
): string[] {
    if (env[BEHIND_FRONT_ENV]) {return [];}
    const dropped = Object.keys(env)
        .filter(name => /^COC_(STORE|SERVICE)_OWNER_/.test(name) && env[name]?.trim() === 'server')
        .sort();
    for (const name of dropped) {delete env[name];}
    if (dropped.length > 0) {
        log(`coc serve: not running through coc-server, so the Node server keeps ${dropped.join(', ')}`);
    }
    return dropped;
}

/**
 * Called by `coc serve` behind the front: record this process's pid where the
 * launcher asked (see {@link SERVE_CHILD_PID_FILE_ENV}). Best-effort.
 */
export function recordServeChildPid(env: NodeJS.ProcessEnv = process.env, pid: number = process.pid): void {
    const file = env[SERVE_CHILD_PID_FILE_ENV];
    delete env[SERVE_CHILD_PID_FILE_ENV];
    if (!file || !env[BEHIND_FRONT_ENV]) {return;}
    try { fs.writeFileSync(file, String(pid)); } catch { /* the launcher then has nothing to wait for */ }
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

/** Whether a pid is still running. */
function alive(pid: number): boolean {
    try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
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
    /** How long a fallback waits for the front's Node server to end. */
    childExitWaitMs?: number;
}

/**
 * Run `coc serve` through coc-server until it exits. Answers its exit code,
 * or undefined to start Node directly: the front could not start, or ended
 * before the server answered on its port and its Node server (if any) has
 * ended too. When that Node server is still running after the wait, answers 1
 * rather than start a second one on the same data folder.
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
    const pidFile = path.join(os.tmpdir(), `coc-serve-child-${process.pid}-${Date.now()}.pid`);
    const env = { ...serveFrontEnv(options.env ?? process.env, process.ppid), [SERVE_CHILD_PID_FILE_ENV]: pidFile };
    const log = options.log ?? (line => process.stderr.write(`${line}\n`));
    const isReady = options.isReady ?? (() => healthAnswers(options.host, options.port));
    const probeEveryMs = options.probeEveryMs ?? 250;
    const childExitWaitMs = options.childExitWaitMs ?? 60_000;
    const start = options.spawnFront ?? ((binary, frontArgs, frontEnv) => spawn(binary, frontArgs, {
        env: frontEnv,
        stdio: 'inherit',
        // Its own process group on Unix, so a terminal Ctrl+C reaches it once,
        // through the forwarding below, and not twice.
        detached: process.platform !== 'win32',
    }));
    const removePidFile = () => { try { fs.rmSync(pidFile, { force: true }); } catch { /* gone */ } };

    /** After a front that never got ready: wait for its Node server, then start directly. */
    const fallBack = async (why: string): Promise<number | undefined> => {
        log(`coc serve: coc-server ${why} before the server was ready; starting the server directly`);
        let pid: number | undefined;
        try { pid = Number(fs.readFileSync(pidFile, 'utf8')) || undefined; } catch { /* it never started one */ }
        removePidFile();
        if (pid === undefined) {return undefined;}
        const deadline = Date.now() + childExitWaitMs;
        while (alive(pid) && Date.now() < deadline) {await new Promise(r => setTimeout(r, 200));}
        if (!alive(pid)) {return undefined;}
        log(`coc serve: the server coc-server started (pid ${pid}) is still running; not starting a second one on the same data`);
        return 1;
    };

    return new Promise(resolve => {
        let front: ChildProcess;
        try {
            front = start(options.binary, args, env);
        } catch (error) {
            removePidFile();
            log(`coc serve: could not start coc-server (${error instanceof Error ? error.message : String(error)}); starting the server directly`);
            resolve(undefined);
            return;
        }
        let ready = false;
        let ended = false;
        // Asked to stop: the front's ending is then never a reason to start Node.
        let stopping = false;
        const forward = (signal: NodeJS.Signals) => () => { stopping = true; front.kill(signal); };
        const handlers = FORWARDED_SIGNALS.map(signal => [signal, forward(signal)] as const);
        // Windows delivers Ctrl+C to every console process itself.
        if (process.platform !== 'win32') {
            for (const [signal, handler] of handlers) {process.on(signal, handler);}
        }
        const done = (answer: number | undefined | Promise<number | undefined>) => {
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
            if (ready || stopping) {return;}
            done(fallBack(`could not start (${error.message})`));
        });
        front.once('exit', (code, signal) => {
            if (ready || stopping) {
                removePidFile();
                done(code ?? (signal ? signalExitCode(signal) : 1));
                return;
            }
            done(fallBack(`exited (${signal ? `signal ${signal}` : `code ${code}`})`));
        });
    });
}

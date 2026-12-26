/**
 * `coc serve`: starts coc-server (packages/coc-native/rust/server), which is
 * the server, and waits beside it. It passes termination signals on and exits
 * with coc-server's code, so the serve loop's restart code (75) comes back
 * unchanged. The desktop app starts its server itself
 * (coc-desktop/src/server-front.ts).
 *
 * This process lives as long as the server, so it loads neither the native
 * addon nor anything else it does not need.
 *
 * When coc-server is missing, or ends before it answers on its port (a cut-off
 * file, one built for another processor), `coc serve` ends with
 * {@link FRONT_CANNOT_START_EXIT} after one last log line saying why and what
 * to do. A service manager lists that code as one not to restart on
 * (systemd: `RestartPreventExitStatus=`), so a broken coc-server stops the
 * service instead of looping. So does `COC_SERVE_RUST_FRONT=0`, which once
 * started Node alone.
 */

import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
// The subpath, not the package index: the index loads the native addon.
import { findCocServerBinary } from '@plusplusoneplusplus/coc-native/coc-server';
import { openBrowser } from './open-browser';
import { rustCliArgs, scriptPlace, signalExitCode } from './rust-cli';

/** The serve loop's pid (scripts/coc-serve-loop.sh). */
export const SERVE_LOOP_PID_ENV = 'COC_SERVE_LOOP_PID';

/**
 * The loop pid this launcher checked (its own parent), for coc-server, whose
 * parent is this launcher and not the loop.
 */
export const SERVE_LOOP_PID_VIA_FRONT_ENV = 'COC_SERVE_LOOP_PID_VIA_FRONT';

/**
 * `coc serve`'s exit code when it cannot start through coc-server as asked.
 * 78 is sysexits' EX_CONFIG: the setup is wrong, and restarting won't help.
 */
export const FRONT_CANNOT_START_EXIT = 78;

const STOP_HINT = 'Rebuild it on this machine (`npm run build:native -w packages/coc-native`).';

/** The last line `coc serve` logs before it exits with {@link FRONT_CANNOT_START_EXIT}. */
export function cannotStartLine(reason: string): string {
    return `coc serve: coc-server can't start: ${reason}. ${STOP_HINT}`;
}

/**
 * How `coc serve` starts: the coc-server binary to start through, or an exit
 * code after logging why it cannot start at all.
 */
export function serveStart(
    env: NodeJS.ProcessEnv,
    find: () => string | undefined = () => findCocServerBinary(env),
    log: (line: string) => void = line => process.stderr.write(`${line}\n`),
): { binary: string } | { exitCode: number } {
    if (env.COC_SERVE_RUST_FRONT?.trim() === '0') {
        log('coc serve: COC_SERVE_RUST_FRONT=0 can\'t be used: the server needs coc-server now. Remove the setting.');
        return { exitCode: FRONT_CANNOT_START_EXIT };
    }
    const binary = find();
    if (binary) {return { binary };}
    log(cannotStartLine('no coc-server binary was found (or set COC_SERVER_BIN)'));
    return { exitCode: FRONT_CANNOT_START_EXIT };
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

/** The dashboard's page for an address coc-server listens on (`host:port`). */
export function pageUrl(address: string): string {
    const colon = address.lastIndexOf(':');
    const host = address.slice(0, colon);
    const local = ['127.0.0.1', '0.0.0.0', '[::]'].includes(host);
    return `http://${local ? 'localhost' : host}${address.slice(colon)}`;
}

export interface ServeOptions {
    argv?: readonly string[];
    env?: NodeJS.ProcessEnv;
    /** Start coc-server (tests). */
    spawnFront?: (binary: string, args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
    log?: (line: string) => void;
    /** Between looks for the ready file. */
    probeEveryMs?: number;
    /** Show the page (tests). */
    openPage?: (url: string) => void;
}

/**
 * Run `coc serve` until coc-server exits, and answer its exit code. coc-server
 * reads the command line and the config file (`command_line/serve.rs`), and
 * says itself why it cannot start.
 */
export async function serve(options: ServeOptions = {}): Promise<number> {
    const start = serveStart(options.env ?? process.env, undefined, options.log);
    if ('exitCode' in start) {return start.exitCode;}
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-serve-'));
    try {
        return await waitForFront(options, start.binary, path.join(folder, 'ready'));
    } finally {
        fs.rmSync(folder, { recursive: true, force: true });
    }
}

/** Start coc-server, pass signals on, and answer the exit code of `coc serve`. */
function waitForFront(options: ServeOptions, binary: string, readyFile: string): Promise<number> {
    const argv = options.argv ?? process.argv;
    const args = rustCliArgs(argv.slice(2), scriptPlace(), { entry: argv[1], readyFile });
    const env = serveFrontEnv(options.env ?? process.env, process.ppid);
    const log = options.log ?? (line => process.stderr.write(`${line}\n`));
    const probeEveryMs = options.probeEveryMs ?? 250;
    const start = options.spawnFront ?? ((program, frontArgs, frontEnv) => spawn(program, frontArgs, {
        env: frontEnv,
        stdio: 'inherit',
        // Its own process group on Unix, so a terminal Ctrl+C reaches it once,
        // through the forwarding below, and not twice.
        detached: process.platform !== 'win32',
    }));
    const cannotStart = (reason: string): number => {
        log(cannotStartLine(`${binary} ${reason}`));
        return FRONT_CANNOT_START_EXIT;
    };

    return new Promise(resolve => {
        let front: ChildProcess;
        try {
            front = start(binary, args, env);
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
                const address = readAddress(readyFile);
                if (address) {
                    ready = true;
                    log(`coc serve: started through coc-server (${binary})`);
                    if (!argv.includes('--no-open')) {(options.openPage ?? openBrowser)(pageUrl(address));}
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
            if (ready || stopping || code !== null) {
                done(code ?? (signal ? signalExitCode(signal) : 1));
                return;
            }
            done(cannotStart(`exited (signal ${signal}) before the server was ready`));
        });
    });
}

/** The address coc-server wrote once the server answered; undefined until its line is whole. */
function readAddress(readyFile: string): string | undefined {
    try {
        const text = fs.readFileSync(readyFile, 'utf8');
        return text.endsWith('\n') ? text.trim() : undefined;
    } catch {
        return undefined;
    }
}

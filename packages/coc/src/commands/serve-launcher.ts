/**
 * The light `coc serve` launcher, used when `COC_SERVE_RUST_FRONT=1`.
 *
 * Through the front, `coc serve` only waits beside coc-server for the life of
 * the server (serve-front.ts). Loading the whole CLI for that (every command,
 * the config schema, forge and the native addon) kept about 150 MB resident
 * in a process that does nothing; a bare Node is about 40 MB. So the entry
 * point (index.ts) sends `coc serve` here, before the CLI loads, and this
 * process loads only serve-front and coc-native's `coc-server` subpath.
 *
 * The address coc-server listens on still comes from the CLI's own option
 * resolution (flags, the config file, defaults): the config file is read with
 * the native addon, so a short-lived helper runs this same entry with the
 * same arguments and {@link SERVE_FRONT_RESOLVE_ENV} set. The helper parses
 * the command line and resolves the options exactly as `coc serve` always
 * has, sends the address back over IPC and exits; its output, its errors and
 * its exit code (bad flags, a broken config file, `--help`) are the
 * launcher's. Then the launcher makes the same `serveStart` decision and runs
 * {@link serveThroughFront} as before.
 *
 * With `COC_CLI_OWNER=server` too there is no helper: coc-server reads the
 * command line and the config file itself ({@link serveWithRustCli}).
 */

import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { rustCliIsOn } from '../cli-owner';
import { rustCliArgs, scriptPlace } from './rust-cli';
import {
    BEHIND_FRONT_ENV, SERVE_RUST_FRONT_ENV, serveStart, serveThroughFront, signalExitCode, waitForFront,
} from './serve-front';

/** Set on the helper: resolve `serve`'s address, send it to the launcher and exit. */
export const SERVE_FRONT_RESOLVE_ENV = 'COC_SERVE_FRONT_RESOLVE';

/** The address the helper resolved, as `resolveServeOptions` answered it (defaults not applied). */
export interface FrontAddress {
    host: string | undefined;
    port: number | undefined;
}

interface FrontAddressMessage extends FrontAddress {
    kind: 'coc-serve-front-address';
}

/**
 * Whether this command line is `coc serve` through coc-server from a launcher
 * (not the server behind the front, nor the helper): the light path.
 */
export function usesServeLauncher(argv: readonly string[], env: NodeJS.ProcessEnv): boolean {
    return argv[2] === 'serve'
        && env[SERVE_RUST_FRONT_ENV] === '1'
        && !env[BEHIND_FRONT_ENV]
        && env[SERVE_FRONT_RESOLVE_ENV] === undefined;
}

function isFrontAddressMessage(value: unknown): value is FrontAddressMessage {
    return typeof value === 'object' && value !== null && (value as { kind?: unknown }).kind === 'coc-serve-front-address';
}

/**
 * In the helper (the CLI's `serve` action, once its options are resolved):
 * send the address to the launcher and answer the helper's exit code (0 once
 * sent, 1 when the launcher is gone). Anywhere else (no IPC channel to a
 * launcher) answers undefined and sends nothing.
 */
export function answerFrontAddress(
    address: FrontAddress,
    env: NodeJS.ProcessEnv = process.env,
    send: NodeJS.Process['send'] | null = process.send?.bind(process) ?? null,
): Promise<number | undefined> {
    if (env[SERVE_FRONT_RESOLVE_ENV] !== '1' || typeof send !== 'function') {return Promise.resolve(undefined);}
    const message: FrontAddressMessage = { kind: 'coc-serve-front-address', host: address.host, port: address.port };
    return new Promise(resolve => {
        try {
            send(message, undefined, undefined, error => resolve(error ? 1 : 0));
        } catch {
            resolve(1);
        }
    });
}

export interface ResolveFrontAddressOptions {
    argv?: readonly string[];
    env?: NodeJS.ProcessEnv;
    /** Start the helper (tests). */
    spawnHelper?: (node: string, args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
}

/**
 * Run the helper and answer the address it sent, or the exit code `coc serve`
 * ends with when the helper ended without one (0 after `--help`, 1 after a
 * bad flag or config file, as the helper printed).
 */
export function resolveFrontAddress(options: ResolveFrontAddressOptions = {}): Promise<{ address: FrontAddress } | { exitCode: number }> {
    const argv = options.argv ?? process.argv;
    const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env), [SERVE_FRONT_RESOLVE_ENV]: '1' };
    const start = options.spawnHelper ?? ((node, args, helperEnv) => spawn(node, args, {
        env: helperEnv,
        stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
        // Structured clone keeps a port of NaN or undefined as it was.
        serialization: 'advanced',
        windowsHide: true,
    }));
    return new Promise(resolve => {
        let helper: ChildProcess;
        try {
            helper = start(process.execPath, argv.slice(1), env);
        } catch (error) {
            process.stderr.write(`coc serve: could not resolve its options (${error instanceof Error ? error.message : String(error)})\n`);
            resolve({ exitCode: 1 });
            return;
        }
        let address: FrontAddress | undefined;
        let ended = false;
        const done = (answer: { address: FrontAddress } | { exitCode: number }) => {
            if (ended) {return;}
            ended = true;
            resolve(answer);
        };
        helper.on('message', message => {
            if (isFrontAddressMessage(message)) {address = { host: message.host, port: message.port };}
        });
        helper.once('error', error => {
            process.stderr.write(`coc serve: could not resolve its options (${error.message})\n`);
            done({ exitCode: 1 });
        });
        // 'close', not 'exit': every message has arrived by then.
        helper.once('close', (code: number | null, signal: NodeJS.Signals | null) => {
            if (address && code === 0) {
                done({ address });
                return;
            }
            done({ exitCode: code ?? (signal ? signalExitCode(signal) : 1) });
        });
    });
}

/**
 * `coc serve` read and started by coc-server (`command_line/serve.rs`), which
 * makes a file once the server answers and otherwise says why it cannot start.
 */
export async function serveWithRustCli(options: ServeLauncherOptions = {}): Promise<number | undefined> {
    const argv = options.argv ?? process.argv;
    const env = options.env ?? process.env;
    const start = serveStart(env);
    if (!start) {return undefined;}
    if ('exitCode' in start) {return start.exitCode;}
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-serve-'));
    const readyFile = path.join(folder, 'ready');
    try {
        return await waitForFront({
            binary: start.binary,
            args: rustCliArgs(argv.slice(2), scriptPlace(), { node: process.execPath, entry: argv[1], readyFile }),
            env,
            isReady: async () => fs.existsSync(readyFile),
            explainsItself: true,
            spawnFront: options.spawnFront,
        });
    } finally {
        fs.rmSync(folder, { recursive: true, force: true });
    }
}

export interface ServeLauncherOptions extends ResolveFrontAddressOptions {
    /** Start coc-server (tests). */
    spawnFront?: (binary: string, args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
}

/**
 * `coc serve` through coc-server, on the light path: resolve the address in
 * the helper, then start the front and wait. Answers the exit code; undefined
 * when `serveStart` says to serve in this process after all (the caller then
 * runs the full CLI).
 */
export async function runServeLauncher(options: ServeLauncherOptions = {}): Promise<number | undefined> {
    const env = options.env ?? process.env;
    if (rustCliIsOn(env)) {return serveWithRustCli(options);}
    const resolved = await resolveFrontAddress(options);
    if ('exitCode' in resolved) {return resolved.exitCode;}
    const start = serveStart(env);
    if (!start) {return undefined;}
    if ('exitCode' in start) {return start.exitCode;}
    return serveThroughFront({
        binary: start.binary,
        host: resolved.address.host ?? '127.0.0.1',
        port: resolved.address.port ?? 4000,
        spawnFront: options.spawnFront,
        argv: options.argv,
        env,
    });
}

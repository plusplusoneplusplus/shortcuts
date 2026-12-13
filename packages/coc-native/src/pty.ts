/**
 * PTY processes for the CoC web terminal, in the shape of `node-pty`.
 *
 * `spawnPty(file, args, options)` returns an {@link NativePtyProcess} with the
 * `node-pty` `IPty` surface the server uses: `pid`, `cols`, `rows`,
 * `onData`, `onExit`, `write`, `resize` and `kill`. The process itself lives
 * in Rust (`rust/core/src/pty`, `portable-pty`: a Unix pty pair or ConPTY):
 *
 * - Output arrives as strings that never split a UTF-8 character across two
 *   `onData` events; invalid bytes become U+FFFD.
 * - `onExit` fires once, after all output, with `exitCode` and, on Unix, the
 *   terminating `signal` number (`0` for a normal exit; `exitCode` is `0`
 *   when a signal ended the child).
 * - `kill(signal)` sends `signal` (default `SIGHUP`) on Unix and terminates
 *   the process on Windows, where signals are not supported.
 * - `write` only queues input, so a child that stops reading never blocks the
 *   event loop. A running child keeps the event loop alive until it exits.
 *
 * Environment handling follows `node-pty`: `TERM` is set from `name`
 * (default `xterm-256color`) and `PWD` from `cwd` on Unix, and when the
 * caller passes `process.env` itself, variables describing the parent's own
 * terminal (`TMUX`, `COLUMNS`, …) are dropped.
 */

import * as os from 'os';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

export type NativePtyEvent = Bindings.NativePtyEvent;
export type NativePtyHandle = Bindings.NativePty;

export interface NativePtyAddon {
    NativePty: typeof Bindings.NativePty;
}

export interface NativePtySpawnOptions {
    /** Terminal name for `TERM` on Unix (default `xterm-256color`). */
    name?: string;
    cols?: number;
    rows?: number;
    cwd?: string;
    /** The child's whole environment (default `process.env`). */
    env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
}

export interface NativePtyDisposable {
    dispose(): void;
}

export interface NativePtyExitEvent {
    exitCode: number;
    signal?: number;
}

/** A child running on a PTY; mirrors `node-pty`'s `IPty`. */
export interface NativePtyProcess {
    readonly pid: number;
    readonly cols: number;
    readonly rows: number;
    /** The program that was spawned. */
    readonly process: string;
    onData(listener: (data: string) => void): NativePtyDisposable;
    onExit(listener: (event: NativePtyExitEvent) => void): NativePtyDisposable;
    write(data: string): void;
    resize(columns: number, rows: number): void;
    kill(signal?: string): void;
}

const DEFAULT_NAME = 'xterm-256color';
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;

/** The parent's own terminal state, meaningless inside the new PTY. */
const INHERITED_TERMINAL_VARS = ['TMUX', 'TMUX_PANE', 'STY', 'WINDOW', 'WINDOWID', 'TERMCAP', 'COLUMNS', 'LINES'];

function isPtyAddon(addon: unknown): addon is NativePtyAddon {
    const constructor = (addon as Partial<NativePtyAddon> | null)?.NativePty;
    return typeof constructor === 'function' &&
        (['write', 'resize', 'kill'] as const).every(method => typeof constructor.prototype?.[method] === 'function');
}

/** Required PTY capability; a missing or stale addon is a hard error. */
export function loadNativePty(): NativePtyAddon {
    const addon = loadNativeAddon();
    if (isPtyAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the PTY capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export function nativePtyStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded || isPtyAddon(loadNativeAddon())) return status;
    return { loaded: false, binaryPath: status.binaryPath, reason: `${status.binaryPath} does not export the PTY capability` };
}

function checkDimensions(cols: number, rows: number): void {
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols <= 0 || rows <= 0 || cols > 0xffff || rows > 0xffff) {
        throw new Error('resizing must be done using positive cols and rows');
    }
}

function childEnvironment(options: NativePtySpawnOptions, cwd: string | undefined): Record<string, string> {
    const source = options.env ?? process.env;
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(source)) {
        if (value !== undefined) env[key] = value;
    }
    if (process.platform === 'win32') return env;
    if (source === process.env) {
        for (const key of INHERITED_TERMINAL_VARS) delete env[key];
    }
    env.PWD = cwd ?? process.cwd();
    env.TERM = options.name ?? DEFAULT_NAME;
    return env;
}

function signalNumber(signal: string | undefined): number | undefined {
    if (signal === undefined) return undefined;
    const value = (os.constants.signals as Record<string, number | undefined>)[signal];
    if (value === undefined) throw new Error(`Unknown signal: ${signal}`);
    return value;
}

class Listeners<T> {
    private readonly listeners: Array<(value: T) => void> = [];

    add(listener: (value: T) => void): NativePtyDisposable {
        this.listeners.push(listener);
        return {
            dispose: () => {
                const index = this.listeners.indexOf(listener);
                if (index >= 0) this.listeners.splice(index, 1);
            },
        };
    }

    emit(value: T): void {
        for (const listener of [...this.listeners]) listener(value);
    }
}

class PtyProcess implements NativePtyProcess {
    readonly pid: number;
    readonly process: string;
    private currentCols: number;
    private currentRows: number;
    private exited = false;
    private readonly handle: NativePtyHandle;
    private readonly data = new Listeners<string>();
    private readonly exit = new Listeners<NativePtyExitEvent>();

    constructor(addon: NativePtyAddon, file: string, args: string[], options: NativePtySpawnOptions) {
        const cols = options.cols ?? DEFAULT_COLS;
        const rows = options.rows ?? DEFAULT_ROWS;
        checkDimensions(cols, rows);
        this.currentCols = cols;
        this.currentRows = rows;
        this.process = file;
        this.handle = new addon.NativePty(
            { file, args, cwd: options.cwd, env: childEnvironment(options, options.cwd), cols, rows },
            event => this.dispatch(event),
        );
        this.pid = this.handle.pid;
    }

    get cols(): number {
        return this.currentCols;
    }

    get rows(): number {
        return this.currentRows;
    }

    onData(listener: (data: string) => void): NativePtyDisposable {
        return this.data.add(listener);
    }

    onExit(listener: (event: NativePtyExitEvent) => void): NativePtyDisposable {
        return this.exit.add(listener);
    }

    write(data: string): void {
        this.handle.write(data);
    }

    resize(columns: number, rows: number): void {
        checkDimensions(columns, rows);
        this.handle.resize(columns, rows);
        this.currentCols = columns;
        this.currentRows = rows;
    }

    kill(signal?: string): void {
        if (this.exited) return;
        this.handle.kill(process.platform === 'win32' ? undefined : signalNumber(signal));
    }

    private dispatch(event: NativePtyEvent): void {
        if (event.kind === 'data') {
            if (event.data) this.data.emit(event.data);
            return;
        }
        if (event.kind === 'exit' && !this.exited) {
            this.exited = true;
            const exit: NativePtyExitEvent = { exitCode: event.exitCode ?? 0 };
            if (event.signal !== undefined && event.signal !== null) exit.signal = event.signal;
            this.exit.emit(exit);
        }
    }
}

/**
 * Spawn `file` on a new PTY. `args` may be an array or, as in `node-pty`, one
 * string that is passed through as a single argument. Throws when the addon
 * is missing or the program cannot be started.
 */
export function spawnPty(file: string, args: string[] | string = [], options: NativePtySpawnOptions = {}): NativePtyProcess {
    return new PtyProcess(loadNativePty(), file, typeof args === 'string' ? [args] : args, options);
}

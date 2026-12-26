/**
 * Runs a `coc` command in coc-server (`rust/server/src/command_line.rs`): same
 * arguments, same terminal, and the exit code comes back. `coc serve` starts
 * it in serve.ts.
 */

import { spawn, type ChildProcess } from 'child_process';
import * as path from 'path';
// The subpath, not the package index: the index loads the native addon.
import { findCocServerBinary } from '@plusplusoneplusplus/coc-native/coc-server';
import { readCocVersion } from '../server/core/build-metadata';

/** forge's bundled skills, found without loading forge. */
function bundledSkillsDir(): string {
    return path.join(path.dirname(require.resolve('@plusplusoneplusplus/forge')), '..', 'resources', 'bundled-skills');
}

/** What this script knows about itself. */
export interface ScriptPlace {
    bundledSkills: string;
    version: string;
    stdoutColumns?: number;
    stderrColumns?: number;
}

export function scriptPlace(): ScriptPlace {
    return {
        bundledSkills: bundledSkillsDir(),
        version: readCocVersion(),
        stdoutColumns: process.stdout.columns,
        stderrColumns: process.stderr.columns,
    };
}

/** What `coc serve` needs besides: this script, and the file coc-server writes its address to once it answers. */
export interface ServePlace {
    entry: string;
    readyFile: string;
}

/** coc-server's arguments: the script's place, then the command line. */
export function rustCliArgs(words: readonly string[], place: ScriptPlace, serve?: ServePlace): string[] {
    const columns = (name: string, value: number | undefined) => value ? [name, String(value)] : [];
    return [
        'coc',
        '--bundled-skills', place.bundledSkills,
        '--coc-version', place.version,
        ...columns('--stdout-columns', place.stdoutColumns),
        ...columns('--stderr-columns', place.stderrColumns),
        ...(serve ? ['--entry', serve.entry, '--ready-file', serve.readyFile] : []),
        '--', ...words,
    ];
}

export interface RustCliOptions {
    argv?: readonly string[];
    env?: NodeJS.ProcessEnv;
    /** Start coc-server (tests). */
    start?: (binary: string, args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
    log?: (line: string) => void;
}

const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

/** Exit code for a process that ended on a signal (128 + its number, as a shell reports it). */
export function signalExitCode(signal: NodeJS.Signals): number {
    const numbers: Partial<Record<NodeJS.Signals, number>> = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 };
    return 128 + (numbers[signal] ?? 0);
}

/** Run the command line in coc-server and answer its exit code. */
export function runRustCli(options: RustCliOptions = {}): Promise<number> {
    const env = options.env ?? process.env;
    const log = options.log ?? (line => process.stderr.write(`${line}\n`));
    const start = options.start ?? ((binary, args, childEnv) => spawn(binary, args, { env: childEnv, stdio: 'inherit' }));
    const cannotStart = (reason: string): number => {
        log(`coc: coc-server can't start: ${reason}. Rebuild it on this machine (\`npm run build:native -w packages/coc-native\`).`);
        return 1;
    };
    const binary = findCocServerBinary(env);
    if (!binary) {
        return Promise.resolve(cannotStart('no coc-server binary was found (or set COC_SERVER_BIN)'));
    }
    const args = rustCliArgs((options.argv ?? process.argv).slice(2), scriptPlace());
    return new Promise(resolve => {
        const child = start(binary, args, env);
        // A terminal sends Ctrl+C to coc-server too; this process only waits for it to end.
        const handlers = FORWARDED_SIGNALS.map(signal => [signal, () => { if (signal !== 'SIGINT') {child.kill(signal);} }] as const);
        for (const [signal, handler] of handlers) {process.on(signal, handler);}
        const done = (code: number) => {
            for (const [signal, handler] of handlers) {process.off(signal, handler);}
            resolve(code);
        };
        child.once('error', error => done(cannotStart(`${binary}: ${error.message}`)));
        child.once('exit', (code, signal) => done(code ?? (signal ? signalExitCode(signal) : 1)));
    });
}

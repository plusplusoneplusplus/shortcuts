/**
 * `coc` commands answered by coc-server (`rust/server/src/command_line.rs`).
 *
 * `COC_CLI_OWNER=server` turns it on; anything else runs the command here. The
 * entry point (index.ts) sends the command on before the CLI loads: same
 * arguments, same terminal, and the exit code comes back.
 * There is no fallback: without a coc-server binary the command fails.
 * `coc admin move-db` goes there whoever owns the others: Node has no Postgres.
 *
 * `coc serve` goes there too, unless `COC_SERVE_RUST_FRONT=0` keeps servers in
 * Node (serve-launcher.ts).
 */

import { spawn, type ChildProcess } from 'child_process';
import * as path from 'path';
// The subpath, not the package index: the index loads the native addon.
import { findCocServerBinary } from '@plusplusoneplusplus/coc-native/coc-server';
import { readCocVersion } from '../server/core/build-metadata';
import { CLI_OWNER_ENV, rustCliIsOn } from '../cli-owner';
import { signalExitCode } from './serve-front';

function isOnlyInRust(argv: readonly string[]): boolean {
    return argv[2] === 'admin' && argv[3] === 'move-db';
}

export function usesRustCli(argv: readonly string[], env: NodeJS.ProcessEnv): boolean {
    return isOnlyInRust(argv) || (rustCliIsOn(env) && argv[2] !== 'serve');
}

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

/** What `coc serve` needs besides: the Node server to start, and the file it writes its address to once it answers. */
export interface ServePlace {
    node: string;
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
        ...(serve ? ['--node', serve.node, '--entry', serve.entry, '--ready-file', serve.readyFile] : []),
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

/** Run the command line in coc-server and answer its exit code. */
export function runRustCli(options: RustCliOptions = {}): Promise<number> {
    const env = options.env ?? process.env;
    const log = options.log ?? (line => process.stderr.write(`${line}\n`));
    const start = options.start ?? ((binary, args, childEnv) => spawn(binary, args, { env: childEnv, stdio: 'inherit' }));
    const cannotStart = (reason: string): number => {
        log(`coc: coc-server can't start: ${reason}. Rebuild it on this machine (\`npm run build:native -w packages/coc-native\`)${rustCliIsOn(env) ? `, or remove ${CLI_OWNER_ENV}` : ''}.`);
        return 1;
    };
    const binary = findCocServerBinary(env);
    if (!binary) {
        return Promise.resolve(cannotStart(`${rustCliIsOn(env) ? `${CLI_OWNER_ENV}=server but ` : ''}no coc-server binary was found (or set COC_SERVER_BIN)`));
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

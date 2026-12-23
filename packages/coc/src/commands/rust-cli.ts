/**
 * `coc` commands answered by coc-server (`rust/server/src/command_line.rs`).
 *
 * `COC_CLI_OWNER=server` turns it on; anything else runs the command here. The
 * entry point (index.ts) sends the commands of {@link RUST_COMMANDS} on before
 * the CLI loads: same arguments, same terminal, and the exit code comes back.
 * There is no fallback: without a coc-server binary the command fails.
 *
 * `coc serve` has its own switch, `COC_SERVE_RUST_FRONT` (serve-launcher.ts).
 */

import { spawn, type ChildProcess } from 'child_process';
import * as path from 'path';
// The subpath, not the package index: the index loads the native addon.
import { findCocServerBinary } from '@plusplusoneplusplus/coc-native/coc-server';
import { readCocVersion } from '../server/core/build-metadata';
import { signalExitCode } from './serve-front';

/** `server` runs the ported commands in coc-server; anything else runs them here. */
export const CLI_OWNER_ENV = 'COC_CLI_OWNER';

/** First words of the commands coc-server has, aliases included. */
const RUST_COMMANDS: ReadonlySet<string> = new Set(['skills', 'plugin', 'plugins']);

export function usesRustCli(argv: readonly string[], env: NodeJS.ProcessEnv): boolean {
    return env[CLI_OWNER_ENV]?.trim().toLowerCase() === 'server' && RUST_COMMANDS.has(argv[2]);
}

/** forge's bundled skills, found without loading forge. */
function bundledSkillsDir(): string {
    return path.join(path.dirname(require.resolve('@plusplusoneplusplus/forge')), '..', 'resources', 'bundled-skills');
}

/** coc-server's arguments: what this script knows about itself, then the command line. */
export function rustCliArgs(
    words: readonly string[],
    place: { bundledSkills: string; version: string; stdoutColumns?: number; stderrColumns?: number },
): string[] {
    const columns = (name: string, value: number | undefined) => value ? [name, String(value)] : [];
    return [
        'coc',
        '--bundled-skills', place.bundledSkills,
        '--coc-version', place.version,
        ...columns('--stdout-columns', place.stdoutColumns),
        ...columns('--stderr-columns', place.stderrColumns),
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
        log(`coc: coc-server can't start: ${reason}. Rebuild it on this machine (\`npm run build:native -w packages/coc-native\`), or remove ${CLI_OWNER_ENV}.`);
        return 1;
    };
    const binary = findCocServerBinary(env);
    if (!binary) {
        return Promise.resolve(cannotStart(`${CLI_OWNER_ENV}=server but no coc-server binary was found (or set COC_SERVER_BIN)`));
    }
    const args = rustCliArgs((options.argv ?? process.argv).slice(2), {
        bundledSkills: bundledSkillsDir(),
        version: readCocVersion(),
        stdoutColumns: process.stdout.columns,
        stderrColumns: process.stderr.columns,
    });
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

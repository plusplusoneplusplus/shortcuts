/**
 * Running programs in a WSL distribution from this Windows server.
 *
 * Programs start with `wsl.exe --exec`, which hands arguments over unchanged,
 * and get their variables through `WSLENV`, so no secret is on a command line.
 */

import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import {
    buildWslCommandArgs, getDefaultWslDistroAsync, getWslExecutablePath, resolveWorkspaceExecutionContext, toWslUncPath, translatePathForExecution,
    type WorkspaceExecutionContext,
} from '@plusplusoneplusplus/coc-native';

type WslContext = Extract<WorkspaceExecutionContext, { kind: 'wsl' }>;

/** A folder in a WSL distribution. */
export interface WslFolder {
    distro: string;
    /** The folder as Linux programs name it. */
    linuxPath: string;
    context: WslContext;
}

/** What CoC needs to know about a distribution before it runs work there. */
export interface WslDistro {
    name: string;
    /** The default user's home folder (Linux path). */
    home: string;
    arch: 'x64' | 'arm64';
    /** The C library is musl (Alpine). */
    musl: boolean;
    /** Linux programs reach this computer's loopback addresses (mirrored networking). */
    sharesLoopback: boolean;
}

export interface RunInWslOptions {
    /** Linux working directory; default the user's home. */
    cwd?: string;
    /** Variables the program gets, on top of the distribution's own. */
    env?: Record<string, string>;
    timeoutMs?: number;
    /** Characters of output kept (the end). Default 1 MB. */
    maxOutput?: number;
}

export interface WslRunResult {
    ok: boolean;
    /** stdout and stderr, in the order they arrived. */
    output: string;
    timedOut: boolean;
}

/** Marks every process CoC starts for one run, so {@link stopWslRun} finds those that left its session. */
const RUN_ID_ENV = 'COC_WSL_RUN';
const PROBE_TIMEOUT_MS = 60_000;

/** The WSL folder a UNC path (`\\wsl$\<distro>\...`) names, or undefined for any other path. */
export function wslFolder(dir: string | undefined): WslFolder | undefined {
    if (!dir || !/^[\\/]{2}wsl(?:\$|\.localhost)[\\/]/i.test(dir)) {return undefined;}
    const context = resolveWorkspaceExecutionContext(dir);
    if (context.kind !== 'wsl' || !context.distro) {return undefined;}
    return { distro: context.distro, linuxPath: context.linuxWorkingDirectory, context };
}

/** A distribution's Linux path as Windows programs open it. */
export function wslHostPath(distro: string, linuxPath: string): string {
    return toWslUncPath(linuxPath, distro);
}

/** A Windows path, or a UNC path into the same distribution, as Linux programs there open it. Throws for anything else. */
export function wslLinuxPath(distro: string, hostPath: string): string {
    return translatePathForExecution(hostPath, { kind: 'wsl', distro, linuxWorkingDirectory: '/', originalWorkingDirectory: '/' });
}

/** Whether `value` is, as a whole, a path only Windows programs can open. */
export function isHostPath(value: string): boolean {
    return /^(?:[A-Za-z]:[\\/]|[\\/]{2}wsl(?:\$|\.localhost)[\\/])[^\r\n]*$/i.test(value);
}

/**
 * Runs `$@` with the PATH of the user's login shell, which is where version
 * managers (nvm, cargo) put their tools. `--exec` alone gives the system PATH.
 * The shell gets its own session: an interactive one that is not in the
 * foreground stops until it owns the terminal, and ignores SIGTERM.
 */
export const LOGIN_PATH_SCRIPT = [
    'p=$(setsid timeout -k 2 15 "${SHELL:-/bin/sh}" -lic \'printf "\\n__coc_path__%s\\n" "$PATH"\' 2>/dev/null </dev/null | sed -n "s/^__coc_path__//p" | tail -n 1)',
    '[ -n "$p" ] && PATH=$p && export PATH',
    'exec "$@"',
].join('\n');

export interface WslCommand {
    command: string;
    args: string[];
    /** The whole environment for `command` (which is `wsl.exe`). */
    env: Record<string, string>;
    /** For {@link stopWslRun}. */
    runId: string;
}

/** The `wsl.exe` command that runs `argv` in `cwd`, with only the variables in `env` handed over. */
export function wslCommand(distro: string, argv: string[], options: { cwd: string; env?: Record<string, string>; runId?: string }): WslCommand {
    const runId = options.runId ?? randomUUID();
    const passed: Record<string, string> = { ...options.env, [RUN_ID_ENV]: runId };
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(process.env)) {
        if (value !== undefined) {env[name] = value;}
    }
    return {
        command: getWslExecutablePath(),
        args: buildWslCommandArgs({ kind: 'wsl', distro, linuxWorkingDirectory: options.cwd, originalWorkingDirectory: options.cwd }, argv),
        env: {
            ...env,
            ...passed,
            WSLENV: [...Object.keys(passed), ...(process.env.WSLENV ? [process.env.WSLENV] : [])].join(':'),
            // wsl.exe's own messages are UTF-16 otherwise.
            WSL_UTF8: '1',
        },
        runId,
    };
}

/** Run `argv` to its end. Never throws for a program that fails; does for a `wsl.exe` that can't start. */
export async function runInWsl(distro: string, argv: string[], options: RunInWslOptions = {}): Promise<WslRunResult> {
    const launch = wslCommand(distro, argv, { cwd: options.cwd ?? '~', env: options.env });
    const max = options.maxOutput ?? 1024 * 1024;
    return new Promise((resolve, reject) => {
        const child = spawn(launch.command, launch.args, { env: launch.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        let output = '';
        let timedOut = false;
        const keep = (chunk: string) => { output = (output + chunk).slice(-max); };
        child.stdout.setEncoding('utf8').on('data', keep);
        child.stderr.setEncoding('utf8').on('data', keep);
        const timer = options.timeoutMs ? setTimeout(() => {
            timedOut = true;
            void stopWslRun(distro, launch.runId).finally(() => child.kill());
        }, options.timeoutMs) : undefined;
        child.on('error', error => { clearTimeout(timer); reject(error); });
        child.on('close', code => { clearTimeout(timer); resolve({ ok: code === 0 && !timedOut, output, timedOut }); });
    });
}

/** Run `argv`, or throw its output as the error. */
export async function runInWslOrThrow(distro: string, argv: string[], options: RunInWslOptions = {}): Promise<string> {
    const result = await runInWsl(distro, argv, options);
    if (!result.ok) {throw new Error(result.output.trim() || `${argv[0]} failed in WSL distribution "${distro}"`);}
    return result.output;
}

const STOP_SCRIPT = [
    'find_run() { for e in /proc/[0-9]*/environ; do p=${e%/environ}; p=${p#/proc/}; [ "$p" = "$$" ] || { tr "\\0" "\\n" < "$e" | grep -qxF "$1" && echo "$p"; } 2>/dev/null; done; }',
    `mark="${RUN_ID_ENV}=$1"`,
    'pids=$(find_run "$mark"); [ -z "$pids" ] && exit 0',
    'kill -TERM $pids 2>/dev/null; sleep 1',
    'pids=$(find_run "$mark"); [ -z "$pids" ] || kill -KILL $pids 2>/dev/null',
    'exit 0',
].join('\n');

/** End every process of a run, including those that detached from it. Never throws. */
export async function stopWslRun(distro: string, runId: string): Promise<void> {
    const launch = wslCommand(distro, ['/bin/sh', '-c', STOP_SCRIPT, 'coc-stop', runId], { cwd: '/' });
    await new Promise<void>(resolve => {
        const child = spawn(launch.command, launch.args, { env: launch.env, windowsHide: true, stdio: 'ignore' });
        child.on('error', () => resolve());
        child.on('close', () => resolve());
    });
}

const PROBE_SCRIPT = [
    'printf "home=%s\\narch=%s\\nnetwork=%s\\n" "$HOME" "$(uname -m)" "$(wslinfo --networking-mode 2>/dev/null)"',
    'ls /lib/ld-musl-* >/dev/null 2>&1 && echo musl=1',
    'command -v git >/dev/null 2>&1 && echo git=1',
    '[ -d "$1" ] && echo drives=1 && cd "$1" && ./System32/cmd.exe /c "exit 0" </dev/null >/dev/null 2>&1 && echo interop=1',
    'exit 0',
].join('\n');

/** What a distribution's probe printed, or why CoC can't use the distribution. */
export function readWslProbe(name: string, output: string): WslDistro {
    const facts = new Map(output.split(/\r?\n/).flatMap(line => {
        const at = line.indexOf('=');
        return at > 0 ? [[line.slice(0, at), line.slice(at + 1)] as const] : [];
    }));
    const home = facts.get('home');
    const machine = facts.get('arch');
    if (!home?.startsWith('/') || !machine) {throw new Error(`WSL distribution "${name}" gave no usable answer: ${output.trim().slice(0, 500)}`);}
    const arch = machine === 'x86_64' ? 'x64' : machine === 'aarch64' ? 'arm64' : undefined;
    if (!arch) {throw new Error(`WSL distribution "${name}" runs on ${machine}, which CoC's agents do not support`);}
    if (!facts.has('git')) {throw new Error(`Git is not installed in WSL distribution "${name}". Install it there (for example \`sudo apt install git\`), or choose another distribution.`);}
    if (!facts.has('drives')) {throw new Error(`WSL distribution "${name}" does not mount this computer's drives under /mnt. Turn on \`automount\` in its /etc/wsl.conf, then run \`wsl --shutdown\`.`);}
    if (!facts.has('interop')) {throw new Error(`WSL distribution "${name}" can't start Windows programs, which CoC's tools and Git sign-ins need. Turn on \`interop\` in its /etc/wsl.conf, then run \`wsl --shutdown\`.`);}
    return { name, home, arch, musl: facts.has('musl'), sharesLoopback: facts.get('network') === 'mirrored' };
}

const probes = new Map<string, Promise<WslDistro>>();

/**
 * Check that a distribution (the default one when `name` is empty) can run
 * sandboxes. Throws an error that says what to fix. A good answer is kept for
 * the life of the server; a failure is checked again next time.
 */
export async function probeWslDistro(name?: string): Promise<WslDistro> {
    if (process.platform !== 'win32') {throw new Error('WSL sandboxes need a server running on Windows');}
    const distro = name?.trim() || await getDefaultWslDistroAsync();
    if (!distro) {throw new Error('No WSL distribution is installed. Run `wsl --install`, start the distribution once to create its user, then restart CoC.');}
    const known = probes.get(distro);
    if (known) {return known;}
    const probe = (async () => {
        const systemRoot = wslLinuxPath(distro, process.env.SystemRoot ?? 'C:\\Windows');
        const result = await runInWsl(distro, ['/bin/sh', '-c', PROBE_SCRIPT, 'coc-probe', systemRoot], { cwd: '/', timeoutMs: PROBE_TIMEOUT_MS });
        if (!result.ok) {throw new Error(`WSL distribution "${distro}" could not start${result.timedOut ? ' in time' : ''}: ${result.output.trim().slice(0, 500)}`);}
        return readWslProbe(distro, result.output);
    })();
    probes.set(distro, probe);
    probe.catch(() => probes.delete(distro));
    return probe;
}

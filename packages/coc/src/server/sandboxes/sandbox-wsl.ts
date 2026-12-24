/**
 * Sandboxes inside a WSL distribution on a Windows server (`sandboxes.wslEnabled`,
 * off by default). The manager keeps using `\\wsl$\<distro>\...` paths; this
 * file does the work that must run in the distribution itself, and finds the
 * folder there.
 *
 * Git there borrows this computer's Git sign-ins through Windows' own
 * `git credential`, so a private repository works without a second sign-in.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import { sandboxDiskFreeBytes } from '@plusplusoneplusplus/coc-native';
import { LOGIN_PATH_SCRIPT, probeWslDistro, runInWsl, runInWslOrThrow, wslFolder, wslHostPath, wslLinuxPath, type WslDistro } from '../../agents';

export interface WslSandboxSettings {
    enabled: boolean;
    /** Distribution name; empty means the default one. */
    distro?: string;
    /** `sandboxes.location`: a Linux path is used, any other is this computer's and is not. */
    location?: string;
}

/** The sandbox folder inside the chosen distribution. */
export class WslSandboxLocation {
    private found: { key: string; dir: string } | undefined;

    constructor(
        private readonly settings: () => WslSandboxSettings,
        private readonly probe: (name?: string) => Promise<WslDistro> = probeWslDistro,
    ) {}

    /** The folder's `\\wsl$` path; undefined when WSL is off or {@link prepare} has not found it yet. */
    current(): string | undefined {
        const settings = this.settings();
        return settings.enabled && this.found?.key === settingsKey(settings) ? this.found.dir : undefined;
    }

    /** Check the distribution and find the folder. Throws what to fix. */
    async prepare(): Promise<void> {
        const settings = this.settings();
        if (!settings.enabled) {return;}
        const key = settingsKey(settings);
        if (this.found?.key === key) {return;}
        const distro = await this.probe(settings.distro);
        const location = settings.location?.trim();
        this.found = { key, dir: wslHostPath(distro.name, location?.startsWith('/') ? location : `${distro.home}/.coc/sandboxes`) };
    }
}

function settingsKey(settings: WslSandboxSettings): string {
    return JSON.stringify([settings.distro?.trim() ?? '', settings.location?.trim() ?? '']);
}

/** Delete a folder. In WSL its own `rm` does it: Windows can't delete a folder that has Linux symlinks. */
export async function removeTree(target: string): Promise<void> {
    const folder = wslFolder(target);
    if (!folder) {
        await fs.promises.rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        return;
    }
    await runInWslOrThrow(folder.distro, ['rm', '-rf', '--', folder.linuxPath], { cwd: '/' });
}

/** Copy a file or folder to `target`, which does not exist; existing files stay as they are. */
export async function copyTree(source: string, target: string): Promise<void> {
    const folder = wslFolder(target);
    if (!folder) {
        await fs.promises.cp(source, target, { recursive: true, errorOnExist: false, force: false });
        return;
    }
    // Its own `cp` keeps symlinks and executable files.
    await runInWslOrThrow(folder.distro, ['cp', '-R', '--', wslLinuxPath(folder.distro, source), folder.linuxPath], { cwd: '/' });
}

/** Free space for `dir`. A distribution's disk is a file on this computer that grows, so the smaller of the two counts. */
export async function diskFreeBytes(dir: string): Promise<number | undefined> {
    const free = await sandboxDiskFreeBytes(dir);
    if (!wslFolder(dir)) {return free;}
    const host = await sandboxDiskFreeBytes(os.homedir()).catch(() => undefined);
    return free === undefined || host === undefined ? free ?? host : Math.min(free, host);
}

/** A setup command in the distribution, with the tools the user's login shell finds. */
export async function runWslSetup(command: string, cwd: string, env: Record<string, string> | undefined, timeoutMs: number): Promise<{ ok: boolean; output: string }> {
    const folder = wslFolder(cwd)!;
    const result = await runInWsl(folder.distro, ['/bin/sh', '-c', LOGIN_PATH_SCRIPT, 'coc-setup', '/bin/sh', '-c', command], {
        cwd: folder.linuxPath, timeoutMs, maxOutput: 8000, ...(env ? { env } : {}),
    });
    return { ok: result.ok, output: result.timedOut ? `${result.output}\nStopped after ${timeoutMs / 60000} minutes` : result.output };
}

/** `git.exe` on this computer's PATH, or undefined. */
export function findHostGit(searchPath = process.env.PATH ?? '', exists: (file: string) => boolean = fs.existsSync): string | undefined {
    return searchPath.split(';').map(dir => dir.trim().replace(/^"|"$/g, '')).filter(dir => /^[A-Za-z]:[\\/]/.test(dir))
        .map(dir => path.win32.join(dir, 'git.exe')).find(exists);
}

/**
 * A credential helper for Git in WSL that asks this computer's Git. It leaves
 * the repository first, or Windows Git would read this very setting there.
 */
export function wslCredentialHelper(gitExe: string): string {
    const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;
    const drive = gitExe[0].toLowerCase();
    const dir = `/mnt/${drive}${path.win32.dirname(gitExe).slice(2).replace(/\\/g, '/')}`;
    return `!f() { case "$1" in get) c=fill;; store) c=approve;; erase) c=reject;; *) return 0;; esac; `
        + `cd ${quote(dir)} && GIT_TERMINAL_PROMPT=0 WSLENV=GIT_TERMINAL_PROMPT ./git.exe credential $c; }; f`;
}

/**
 * `env` plus the credential helper, as Git's own config variables. The helper
 * comes first, so a host with its own account in `env` still drops it.
 */
export function withWslCredentialHelper(env: Record<string, string> | undefined, gitExe = findHostGit()): Record<string, string> | undefined {
    if (!gitExe) {return env;}
    const later = Object.entries(env ?? {}).map(([name, value]) => [name.replace(/^(GIT_CONFIG_(?:KEY|VALUE)_)(\d+)$/, (_, kind: string, index: string) => `${kind}${Number(index) + 1}`), value]);
    return {
        ...Object.fromEntries(later) as Record<string, string>,
        GIT_CONFIG_COUNT: String(Number(env?.GIT_CONFIG_COUNT ?? 0) + 1),
        GIT_CONFIG_KEY_0: 'credential.helper',
        GIT_CONFIG_VALUE_0: wslCredentialHelper(gitExe),
    };
}

type Git = (args: string[], cwd: string) => Promise<string>;

function hostGitConfig(gitExe: string, key: string): Promise<string> {
    return new Promise(resolve => execFile(gitExe, ['config', '--global', '--get', key], { windowsHide: true, timeout: 10_000 }, (error, stdout) => resolve(error ? '' : stdout.trim())));
}

/**
 * Set up a new shared clone in WSL, for every sandbox made from it: this
 * computer's sign-ins, and its commit author when the distribution has none.
 */
export async function configureWslClone(clone: string, git: Git, gitExe = findHostGit(), hostConfig: (gitExe: string, key: string) => Promise<string> = hostGitConfig): Promise<void> {
    if (!gitExe) {return;}
    await git(['config', 'credential.helper', wslCredentialHelper(gitExe)], clone);
    for (const key of ['user.name', 'user.email']) {
        if ((await git(['config', '--get', key], clone).catch(() => '')).trim()) {continue;}
        const value = await hostConfig(gitExe, key);
        if (value) {await git(['config', key, value], clone);}
    }
}

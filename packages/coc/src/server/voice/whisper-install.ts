/**
 * One-click whisper.cpp install for Admin > Voice.
 *
 * - Windows: download the official `whisper-bin-x64.zip` from the latest
 *   whisper.cpp GitHub release into `<dataDir>/voice/bin` and unzip it with
 *   the `tar` that ships with Windows 10 and later. Windows on ARM runs the
 *   x64 build under emulation. No admin rights are needed.
 * - macOS: whisper.cpp publishes no command-line binary for macOS, so run
 *   `brew install whisper-cpp` (Homebrew has prebuilt bottles). Without
 *   Homebrew the install reports the Homebrew install command instead.
 * - Other platforms: not supported; the page keeps the manual steps.
 *
 * Nothing runs until a person presses Install. Commands are fixed argument
 * vectors run with `shell: false`.
 */

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';

export const WHISPER_WINDOWS_ZIP_URL = 'https://github.com/ggml-org/whisper.cpp/releases/latest/download/whisper-bin-x64.zip';
export const HOMEBREW_INSTALL_COMMAND = '/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"';
const BREW_CANDIDATES = ['/opt/homebrew/bin/brew', '/usr/local/bin/brew'];
const INSTALL_TIMEOUT_MS = 15 * 60_000;
const OUTPUT_TAIL_CHARS = 2000;

export type WhisperInstaller = 'zip' | 'brew' | 'none';

export interface WhisperInstallState {
    status: 'running' | 'failed' | 'done';
    /** What is happening now, in a few words. */
    step: string;
    receivedBytes?: number;
    totalBytes?: number;
    error?: string;
}

/** Folder that holds a CoC-managed whisper.cpp install. */
export function managedWhisperDir(dataDir: string): string {
    return path.join(dataDir, 'voice', 'bin');
}

/** The whisper-cli inside a CoC-managed install, searched two folders deep (the zip has a Release/ folder). */
export function findManagedWhisperBinary(dataDir: string, platform: NodeJS.Platform = process.platform): string | undefined {
    const names = platform === 'win32' ? ['whisper-cli.exe', 'whisper-cpp.exe'] : ['whisper-cli', 'whisper-cpp'];
    const search = (dir: string, depth: number): string | undefined => {
        let entries: fs.Dirent[];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return undefined; }
        for (const name of names) {
            if (entries.some(e => e.isFile() && e.name.toLowerCase() === name)) return path.join(dir, entries.find(e => e.name.toLowerCase() === name)!.name);
        }
        if (depth <= 0) return undefined;
        for (const e of entries) {
            if (!e.isDirectory()) continue;
            const found = search(path.join(dir, e.name), depth - 1);
            if (found) return found;
        }
        return undefined;
    };
    return search(managedWhisperDir(dataDir), 2);
}

export function findBrew(exists: (p: string) => boolean = fs.existsSync, env: NodeJS.ProcessEnv = process.env): string | undefined {
    for (const dir of (env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
        const candidate = path.join(dir, 'brew');
        if (exists(candidate)) return candidate;
    }
    return BREW_CANDIDATES.find(p => exists(p));
}

/** How a one-click install would run here. */
export function whisperInstaller(platform: NodeJS.Platform = process.platform): WhisperInstaller {
    if (platform === 'win32') return 'zip';
    if (platform === 'darwin') return 'brew';
    return 'none';
}

const jobs = new Map<string, WhisperInstallState>();

/** The current or last install for this data dir, if any ran since the server started. */
export function whisperInstallState(dataDir: string): WhisperInstallState | undefined {
    const s = jobs.get(dataDir);
    return s ? { ...s } : undefined;
}

export interface WhisperInstallDeps {
    platform?: NodeJS.Platform;
    fetchImpl?: typeof fetch;
    run?: (command: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string) => Promise<void>;
    findBrew?: () => string | undefined;
}

/** Run a command, rejecting with the tail of its output when it fails. */
function runCommand(command: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string): Promise<void> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { env, cwd, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        const keep = (d: Buffer) => { out = (out + d.toString('utf8')).slice(-OUTPUT_TAIL_CHARS); };
        child.stdout.on('data', keep);
        child.stderr.on('data', keep);
        const timer = setTimeout(() => { child.kill(); reject(new Error('The install timed out')); }, INSTALL_TIMEOUT_MS);
        child.on('error', e => { clearTimeout(timer); reject(e); });
        child.on('close', code => {
            clearTimeout(timer);
            if (code === 0) resolve();
            else reject(new Error(`${path.basename(command)} exited with code ${code}: ${out.trim().split(/\r?\n/).slice(-3).join(' ')}`));
        });
    });
}

/** Windows 10+ ships bsdtar, which unpacks zip files; prefer it over any other tar on PATH. */
function windowsTar(): string {
    const systemTar = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
    return fs.existsSync(systemTar) ? systemTar : 'tar';
}

async function installFromZip(dataDir: string, state: WhisperInstallState, deps: WhisperInstallDeps): Promise<void> {
    const fetchImpl = deps.fetchImpl ?? fetch;
    const run = deps.run ?? runCommand;
    const dir = managedWhisperDir(dataDir);
    const staging = `${dir}.${process.pid}.staging`;
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging, { recursive: true });
    try {
        state.step = 'Downloading whisper.cpp';
        const res = await fetchImpl(WHISPER_WINDOWS_ZIP_URL);
        if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status}`);
        const total = Number(res.headers?.get?.('content-length'));
        state.receivedBytes = 0;
        if (total > 0) state.totalBytes = total;
        const zip = path.join(staging, 'whisper-bin-x64.zip');
        const body = Readable.fromWeb(res.body as any);
        body.on('data', (chunk: Buffer) => { state.receivedBytes = (state.receivedBytes ?? 0) + chunk.length; });
        await pipeline(body, fs.createWriteStream(zip));
        state.step = 'Unpacking';
        await run(windowsTar(), ['-xf', zip, '-C', staging], process.env);
        fs.rmSync(zip, { force: true });
        fs.rmSync(dir, { recursive: true, force: true });
        fs.renameSync(staging, dir);
    } finally {
        fs.rmSync(staging, { recursive: true, force: true });
    }
    if (!findManagedWhisperBinary(dataDir, deps.platform ?? process.platform)) {
        throw new Error('The download did not contain whisper-cli');
    }
}

async function installWithBrew(state: WhisperInstallState, deps: WhisperInstallDeps): Promise<void> {
    const brew = (deps.findBrew ?? findBrew)();
    if (!brew) {
        throw new Error(`Homebrew is not installed. Install it in Terminal with: ${HOMEBREW_INSTALL_COMMAND} and then press Install again.`);
    }
    state.step = 'Running brew install whisper-cpp';
    const env = { ...process.env, HOMEBREW_NO_AUTO_UPDATE: '1', HOMEBREW_NO_INSTALL_CLEANUP: '1', HOMEBREW_NO_ENV_HINTS: '1' };
    await (deps.run ?? runCommand)(brew, ['install', 'whisper-cpp'], env);
}

/**
 * Start an install in the background. Returns false when one is already
 * running. Progress and the outcome are read back with whisperInstallState.
 */
export function startWhisperInstall(dataDir: string, deps: WhisperInstallDeps = {}): Promise<void> | false {
    if (jobs.get(dataDir)?.status === 'running') return false;
    const platform = deps.platform ?? process.platform;
    const state: WhisperInstallState = { status: 'running', step: 'Starting' };
    jobs.set(dataDir, state);
    const kind = whisperInstaller(platform);
    return (async () => {
        try {
            if (kind === 'zip') await installFromZip(dataDir, state, deps);
            else if (kind === 'brew') await installWithBrew(state, deps);
            else throw new Error('One-click install is available on Windows and macOS. Install whisper.cpp with your package manager.');
            state.status = 'done';
            state.step = 'Installed';
        } catch (err) {
            state.status = 'failed';
            state.error = err instanceof Error ? err.message : String(err);
        }
    })();
}

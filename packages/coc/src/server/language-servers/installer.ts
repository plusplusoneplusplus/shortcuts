/**
 * One-click install for toolchain presets.
 *
 * A missing server can be installed into CoC's own data folder
 * (`<dataDir>/language-servers/<id>/`) with the host's own package manager:
 * npm, `go install`, `dotnet tool install` or `gem install`. Nothing is
 * installed globally, and nothing runs until a person asks for it.
 *
 * Which installer runs, with which fixed argument vector, and the texts an
 * install reports are decided natively (`planLanguageServerInstall` in
 * coc-native); this module creates the folder, runs the process with
 * `shell: false`, and shares one install between concurrent requests.
 */

import {
    languageServerInstallFailureMessage,
    planLanguageServerInstall,
    type InstallCommand,
    type InstallerDeps,
} from '@plusplusoneplusplus/coc-native';
import { spawn } from 'child_process';
import * as fs from 'fs';

/** An install that takes longer than this is stopped and reported as failed. */
export const INSTALL_TIMEOUT_MS = 10 * 60_000;

/** Bytes of installer output kept for the failure message. */
const OUTPUT_TAIL_BYTES = 4000;

export type InstallResult =
    | { ok: true }
    | { ok: false; reason: 'unsupported' | 'missing-tool' | 'failed'; message: string };

export type RunInstall = (command: InstallCommand, cwd: string, timeoutMs: number) => Promise<{ code: number | null; output: string }>;

const inFlight = new Map<string, Promise<InstallResult>>();

/**
 * Installs a definition's server into CoC's data folder. Concurrent calls for
 * the same definition share one install.
 */
export function installLanguageServer(
    dataDir: string,
    definitionId: string,
    deps: InstallerDeps & { run?: RunInstall } = {},
): Promise<InstallResult> {
    const key = `${dataDir}\0${definitionId}`;
    const running = inFlight.get(key);
    if (running) {
        return running;
    }
    const promise = runInstall(dataDir, definitionId, deps).finally(() => inFlight.delete(key));
    inFlight.set(key, promise);
    return promise;
}

async function runInstall(
    dataDir: string,
    definitionId: string,
    deps: InstallerDeps & { run?: RunInstall },
): Promise<InstallResult> {
    const plan = planLanguageServerInstall(dataDir, definitionId, deps);
    if (plan.kind !== 'run') {
        return { ok: false, reason: plan.kind, message: plan.message };
    }
    fs.mkdirSync(plan.binDir, { recursive: true });
    try {
        const { code, output } = await (deps.run ?? defaultRun)(plan.command, plan.root, INSTALL_TIMEOUT_MS);
        if (code === 0) {
            return { ok: true };
        }
        return { ok: false, reason: 'failed', message: languageServerInstallFailureMessage(code, output) };
    } catch (err) {
        return { ok: false, reason: 'failed', message: err instanceof Error ? err.message : String(err) };
    }
}
const defaultRun: RunInstall = (command, cwd, timeoutMs) => new Promise((resolve, reject) => {
    const child = spawn(command.command, command.args, {
        cwd,
        env: command.env,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const append = (chunk: Buffer): void => {
        output = (output + chunk.toString('utf8')).slice(-OUTPUT_TAIL_BYTES);
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
    });
    child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, output });
    });
});

/**
 * One-click install for toolchain presets.
 *
 * A missing server can be installed into CoC's own data folder
 * (`<dataDir>/language-servers/<id>/`) with the host's own package manager:
 * npm, `go install`, `dotnet tool install` or `gem install`. Nothing is
 * installed globally, and nothing runs until a person asks for it.
 *
 * Every installer is a fixed argument vector run with `shell: false`; the only
 * variable part is the install folder, which CoC derives itself. A server that
 * has no package-manager install (Java, Kotlin, Swift, Lua, Terraform, Zig)
 * keeps its install command or link instead.
 *
 * Discovery picks up an installed server through `managedServerDirs`, which
 * `toolchain-adapter.ts` searches after PATH.
 */

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { findExecutableOnPath } from './rust-adapter';
import { CSHARP_PRESET, GO_PRESET, PHP_PRESET, RUBY_PRESET, SHELL_PRESET, YAML_PRESET } from './presets';

/** Folder under the CoC data dir that holds installed servers. */
export const MANAGED_SERVERS_DIR = 'language-servers';

/** An install that takes longer than this is stopped and reported as failed. */
export const INSTALL_TIMEOUT_MS = 10 * 60_000;

/** Bytes of installer output kept for the failure message. */
const OUTPUT_TAIL_BYTES = 4000;

type InstallerKind = 'npm' | 'go' | 'dotnet' | 'gem';

interface InstallerSpec {
    kind: InstallerKind;
    /** Package, module or tool the package manager installs. */
    target: string;
}

const INSTALLERS: Record<string, InstallerSpec> = {
    [GO_PRESET.id]: { kind: 'go', target: 'golang.org/x/tools/gopls@latest' },
    [CSHARP_PRESET.id]: { kind: 'dotnet', target: 'csharp-ls' },
    [RUBY_PRESET.id]: { kind: 'gem', target: 'ruby-lsp' },
    [PHP_PRESET.id]: { kind: 'npm', target: 'intelephense' },
    [SHELL_PRESET.id]: { kind: 'npm', target: 'bash-language-server' },
    [YAML_PRESET.id]: { kind: 'npm', target: 'yaml-language-server' },
};

const TOOL_COMMAND: Record<InstallerKind, string> = {
    npm: 'npm',
    go: 'go',
    dotnet: 'dotnet',
    gem: 'gem',
};

export interface InstallerDeps {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    resolveOnPath?: (command: string) => string | undefined;
    exists?: (candidate: string) => boolean;
    /** Node executable used to run npm's own CLI on Windows. */
    nodePath?: string;
}

export interface InstallCommand {
    command: string;
    args: string[];
    env: NodeJS.ProcessEnv;
}

export type InstallResult =
    | { ok: true }
    | { ok: false; reason: 'unsupported' | 'missing-tool' | 'failed'; message: string };

/** The folder a definition's managed install lives in. */
export function managedServerRoot(dataDir: string, definitionId: string): string {
    return path.join(dataDir, MANAGED_SERVERS_DIR, definitionId);
}

/**
 * Folders that hold a managed install's executables, for discovery. Empty
 * for a definition CoC cannot install.
 */
export function managedServerDirs(dataDir: string, definitionId: string): string[] {
    const spec = INSTALLERS[definitionId];
    if (!spec) {
        return [];
    }
    const root = managedServerRoot(dataDir, definitionId);
    return spec.kind === 'npm' ? [path.join(root, 'node_modules', '.bin'), root] : [path.join(root, 'bin')];
}

/** npm package installed for a definition, when it is npm-distributed. */
export function managedNpmPackage(definitionId: string): string | undefined {
    const spec = INSTALLERS[definitionId];
    return spec?.kind === 'npm' ? spec.target : undefined;
}

/**
 * Ids CoC can install on this host right now: the definition has an
 * installer and the package manager it needs is present.
 */
export function installableDefinitionIds(deps: InstallerDeps = {}): string[] {
    return Object.keys(INSTALLERS).filter((id) => buildInstallCommand(id, '/', deps) !== undefined);
}

/**
 * The process that installs `definitionId` into `root`, or undefined when
 * there is no installer or its package manager is missing.
 */
export function buildInstallCommand(
    definitionId: string,
    root: string,
    deps: InstallerDeps = {},
): InstallCommand | undefined {
    const spec = INSTALLERS[definitionId];
    if (!spec) {
        return undefined;
    }
    const platform = deps.platform ?? process.platform;
    const env = deps.env ?? process.env;
    const resolve = deps.resolveOnPath ?? ((command: string) => findExecutableOnPath(command, { env, platform }));
    const tool = resolve(TOOL_COMMAND[spec.kind]);
    if (!tool) {
        return undefined;
    }
    const pathApi = platform === 'win32' ? path.win32 : path.posix;
    const bin = pathApi.join(root, 'bin');

    switch (spec.kind) {
        case 'npm': {
            const args = ['install', '--prefix', root, '--no-save', '--no-audit', '--no-fund', spec.target];
            if (platform === 'win32' && /\.(cmd|bat)$/i.test(tool)) {
                // npm.cmd cannot run without a shell; its own CLI script can.
                const cli = pathApi.join(pathApi.dirname(tool), 'node_modules', 'npm', 'bin', 'npm-cli.js');
                if (!(deps.exists ?? fs.existsSync)(cli)) {
                    return undefined;
                }
                return { command: deps.nodePath ?? process.execPath, args: [cli, ...args], env };
            }
            return { command: tool, args, env };
        }
        case 'go':
            return { command: tool, args: ['install', spec.target], env: { ...env, GOBIN: bin } };
        case 'dotnet':
            return { command: tool, args: ['tool', 'install', '--tool-path', bin, spec.target], env };
        case 'gem':
            if (platform === 'win32' && /\.(cmd|bat)$/i.test(tool)) {
                return undefined;
            }
            return {
                command: tool,
                args: ['install', '--install-dir', root, '--bindir', bin, '--no-document', spec.target],
                env: { ...env, GEM_HOME: root },
            };
    }
}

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
    if (!INSTALLERS[definitionId]) {
        return { ok: false, reason: 'unsupported', message: 'CoC cannot install this language server.' };
    }
    const root = managedServerRoot(dataDir, definitionId);
    const command = buildInstallCommand(definitionId, root, deps);
    if (!command) {
        const tool = TOOL_COMMAND[INSTALLERS[definitionId].kind];
        return { ok: false, reason: 'missing-tool', message: `Installing needs ${tool}, which was not found on this machine.` };
    }
    fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
    try {
        const { code, output } = await (deps.run ?? defaultRun)(command, root, INSTALL_TIMEOUT_MS);
        if (code === 0) {
            return { ok: true };
        }
        return { ok: false, reason: 'failed', message: describeFailure(code, output) };
    } catch (err) {
        return { ok: false, reason: 'failed', message: err instanceof Error ? err.message : String(err) };
    }
}

function describeFailure(code: number | null, output: string): string {
    const tail = output.trim().split(/\r?\n/).slice(-5).join('\n');
    const head = code === null ? 'Install timed out or was stopped' : `Install exited with code ${code}`;
    return tail ? `${head}:\n${tail}` : head;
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

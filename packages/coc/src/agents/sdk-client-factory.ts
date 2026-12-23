/**
 * Copilot client factory
 *
 * Isolates per-request Copilot CLI spawning so it can be unit-tested and
 * mocked independently of CopilotSDKService. Clients are CoC's own
 * `CopilotCliClient` over the native CLI connection.
 */

import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { CopilotCliClient, type CopilotCliLaunchOptions } from './copilot-cli/client';
import { ensureFolderTrusted } from './trusted-folder';
import { getAIServiceLogger } from './logger';
import { preferUnpackedPath } from './asar-path';
import { agentLaunch, type AgentLaunch } from './server-agent-catalog';
import {
    resolveWorkspaceExecutionContext,
    translatePathForHostFilesystem,
} from '@plusplusoneplusplus/coc-native';

/**
 * Walk up from `startDir` looking for `node_modules/@github/copilot/index.js`.
 * Returns the absolute path to `index.js` when found, or `undefined`.
 *
 * Only `@github/copilot` <= 1.0.61 ships `index.js`; newer versions are a thin
 * `npm-loader.js` plus a native platform binary — see
 * {@link findCopilotNativeCliPath}.
 */
export function findCopilotCliPath(startDir?: string): string | undefined {
    let dir = startDir ?? __dirname;
    while (true) {
        const candidate = path.join(dir, 'node_modules', '@github', 'copilot', 'index.js');
        if (fs.existsSync(candidate)) {
            return candidate;
        }
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    return undefined;
}

/**
 * Walk up from `startDir` looking for the native Copilot CLI executable shipped
 * by the platform package `@github/copilot-<platform>-<arch>` (e.g.
 * `@github/copilot-darwin-arm64/copilot`). Returns the absolute executable path
 * when found, or `undefined`.
 */
export function findCopilotNativeCliPath(
    startDir?: string,
    platform: NodeJS.Platform = process.platform,
    arch: string = process.arch,
): string | undefined {
    const names = platform === 'win32' ? ['copilot.exe', 'copilot'] : ['copilot'];
    let dir = startDir ?? __dirname;
    while (true) {
        const pkgDir = path.join(dir, 'node_modules', '@github', `copilot-${platform}-${arch}`);
        for (const name of names) {
            const candidate = path.join(pkgDir, name);
            if (fs.existsSync(candidate)) {
                return candidate;
            }
        }
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    return undefined;
}

/**
 * Walk up from `startDir` looking for the native runtime shipped by the
 * platform package used by current Copilot SDK releases. Linux checks both
 * glibc and musl package names; npm installs only the compatible one.
 */
export function findCopilotSdkRuntimePath(
    startDir?: string,
    platform: NodeJS.Platform = process.platform,
    arch: string = process.arch,
): string | undefined {
    const platformNames = platform === 'linux'
        ? [`linux-${arch}`, `linuxmusl-${arch}`]
        : [`${platform}-${arch}`];
    const executable = platform === 'win32' ? 'copilot-runtime.exe' : 'copilot-runtime';
    let dir = startDir ?? __dirname;
    while (true) {
        for (const platformName of platformNames) {
            const candidate = path.join(
                dir,
                'node_modules',
                '@github',
                `copilot-sdk-${platformName}`,
                'prebuilds',
                platformName,
                executable,
            );
            if (fs.existsSync(candidate)) {
                return candidate;
            }
        }
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    return undefined;
}

/**
 * How the Copilot CLI entry was resolved:
 * - `js`: `@github/copilot/index.js` (<= 1.0.61 layout) — must run under a Node
 *   runtime.
 * - `native`: a platform package's native executable — spawned directly.
 *
 * Paths are rewritten to their `app.asar.unpacked` copy when applicable, since
 * neither a plain Node child nor an exec'd binary can load from inside asar.
 */
export interface CopilotCliResolution {
    kind: 'js' | 'native';
    path: string;
}

/**
 * Resolve the Copilot runtime entry across the supported package layouts.
 * Returns `undefined` when none is installed.
 */
export function resolveCopilotCli(startDir?: string): CopilotCliResolution | undefined {
    const sdkRuntime = findCopilotSdkRuntimePath(startDir);
    if (sdkRuntime) {
        return { kind: 'native', path: preferUnpackedPath(sdkRuntime) };
    }
    const js = findCopilotCliPath(startDir);
    if (js) {
        return { kind: 'js', path: preferUnpackedPath(js) };
    }
    const native = findCopilotNativeCliPath(startDir);
    if (native) {
        return { kind: 'native', path: preferUnpackedPath(native) };
    }
    return undefined;
}

let cachedSystemNodePath: string | undefined | null = null;

/**
 * Resolve the system `node` binary to an absolute path. Required when running
 * under Electron, where the CLI must run under a real Node runtime.
 * The result is cached after the first lookup.
 */
export function resolveSystemNodePath(): string | undefined {
    if (cachedSystemNodePath !== null) return cachedSystemNodePath;
    try {
        const cmd = process.platform === 'win32' ? 'where' : 'which';
        const resolved = execFileSync(cmd, ['node'], { encoding: 'utf8', timeout: 5000 }).trim();
        if (resolved && fs.existsSync(resolved)) {
            cachedSystemNodePath = resolved;
            return resolved;
        }
    } catch { /* which/where failed */ }

    const candidates = process.platform === 'win32'
        ? ['C:\\Program Files\\nodejs\\node.exe']
        : ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node'];
    for (const c of candidates) {
        if (fs.existsSync(c)) {
            cachedSystemNodePath = c;
            return c;
        }
    }
    cachedSystemNodePath = undefined;
    return undefined;
}

/** @internal Reset for testing */
export function resetSystemNodePathCache(): void { cachedSystemNodePath = null; }

/**
 * How CoC launches the Copilot CLI under Electron: which Node runtime runs which
 * CLI entry. Recorded on each client creation so packaged-desktop spawn failures
 * (e.g. the CLI rejecting an argument) are diagnosable from the surfaced error.
 */
export interface CopilotElectronSpawn {
    /**
     * Absolute path to the Node runtime that will run the CLI. For
     * `native-binary` mode there is no separate runtime — this equals
     * `cliPath` (the executable itself).
     */
    nodeRuntime: string;
    /** Absolute path to the Copilot CLI entry (`index.js` or native binary). */
    cliPath: string;
    /**
     * `system-node`: a real `node` was found on disk (preferred for the JS CLI).
     * `electron-node`: no system node found, so the Electron binary is run in
     * Node mode (`ELECTRON_RUN_AS_NODE=1`) instead — e.g. on an nvm-only machine
     * whose `node` is not on a GUI-launched app's PATH.
     * `native-binary`: the platform package's native executable is spawned
     * directly — no Node runtime involved (`@github/copilot` >= 1.0.62 layout).
     */
    mode: 'system-node' | 'electron-node' | 'native-binary';
}

/**
 * Decide the Node runtime for the Copilot CLI under Electron. Prefer a real
 * system `node`; when none is found, fall back to the Electron binary run in
 * Node mode rather than leaving the SDK to resolve an ambiguous bundled CLI
 * under the raw Electron binary. Pure — injectable for testing.
 */
export function resolveElectronCopilotSpawn(
    cliPath: string,
    systemNode: string | undefined,
    electronExecPath: string,
): CopilotElectronSpawn {
    return systemNode
        ? { nodeRuntime: systemNode, cliPath, mode: 'system-node' }
        : { nodeRuntime: electronExecPath, cliPath, mode: 'electron-node' };
}

/** A resolved CLI launch: the executable, its arguments and the child environment. */
export interface CopilotLaunch {
    command: string;
    args: string[];
    env: Record<string, string>;
}

/** A copy of `baseEnv` without unset values and without `ELECTRON_RUN_AS_NODE`. */
function childEnv(baseEnv: NodeJS.ProcessEnv): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(baseEnv)) {
        if (v !== undefined && k !== 'ELECTRON_RUN_AS_NODE') env[k] = v;
    }
    return env;
}

/**
 * The launch for the JS CLI under Electron: `<nodeRuntime> <cliPath>`. The env
 * drops `ELECTRON_RUN_AS_NODE` for a real system node, or forces it on so the
 * Electron binary runs as Node. Pure — injectable for testing.
 */
export function buildElectronCopilotLaunch(
    cliPath: string,
    systemNode: string | undefined,
    electronExecPath: string,
    baseEnv: NodeJS.ProcessEnv,
): CopilotLaunch & { spawn: CopilotElectronSpawn } {
    const spawn = resolveElectronCopilotSpawn(cliPath, systemNode, electronExecPath);
    const env = childEnv(baseEnv);
    if (spawn.mode === 'electron-node') env.ELECTRON_RUN_AS_NODE = '1';
    return { command: spawn.nodeRuntime, args: [spawn.cliPath], env, spawn };
}

/**
 * The launch for the native Copilot runtime binary: the executable itself, no
 * Node runtime. The env drops `ELECTRON_RUN_AS_NODE` so grandchildren spawn
 * normally. Pure — injectable for testing.
 */
export function buildCopilotNativeLaunch(
    binPath: string,
    baseEnv: NodeJS.ProcessEnv,
): CopilotLaunch & { spawn: CopilotElectronSpawn } {
    return {
        command: binPath,
        args: [],
        env: childEnv(baseEnv),
        spawn: { nodeRuntime: binPath, cliPath: binPath, mode: 'native-binary' },
    };
}

let lastCopilotElectronSpawn: CopilotElectronSpawn | undefined;

/** The most recent Electron Copilot spawn resolution, for diagnostics. */
export function getLastCopilotElectronSpawn(): CopilotElectronSpawn | undefined {
    return lastCopilotElectronSpawn;
}

/** What a Copilot client is created with. */
export interface CopilotClientOptions extends Omit<CopilotCliLaunchOptions, 'command' | 'args' | 'cwd' | 'env'> {
    /** The CLI's working directory (spawn `cwd`). */
    workingDirectory?: string;
    /** Added to this process's environment for the CLI. */
    env?: Record<string, string>;
}

/** The CLI launch for this process: native runtime directly, or the JS CLI under a Node runtime. */
function resolveCopilotLaunch(childEnvironment: NodeJS.ProcessEnv): CopilotLaunch {
    const aiLog = getAIServiceLogger();
    const isElectron = Boolean((process.versions as Record<string, string | undefined>).electron);
    const resolution = resolveCopilotCli();
    if (resolution?.kind === 'js' && isElectron) {
        // `<node> index.js --headless …`. Prefer a real system node; otherwise
        // run the Electron binary in Node mode. Never the raw Electron binary.
        const { spawn, ...launch } = buildElectronCopilotLaunch(
            resolution.path, resolveSystemNodePath(), process.execPath, childEnvironment,
        );
        lastCopilotElectronSpawn = spawn;
        aiLog.info(
            { nodeRuntime: spawn.nodeRuntime, copilotCliPath: spawn.cliPath, mode: spawn.mode },
            'Electron detected: launching copilot CLI via resolved node runtime',
        );
        return launch;
    }
    if (resolution?.kind === 'js') {
        return { command: process.execPath, args: [resolution.path], env: childEnv(childEnvironment) };
    }
    if (resolution?.kind === 'native') {
        const { spawn, ...launch } = buildCopilotNativeLaunch(resolution.path, childEnvironment);
        lastCopilotElectronSpawn = spawn;
        aiLog.info({ copilotCliPath: spawn.cliPath, mode: spawn.mode }, 'Launching Copilot native runtime directly');
        return launch;
    }
    throw new Error('Copilot CLI runtime not found: install @github/copilot or the Copilot SDK runtime package for this platform.');
}

/** This process's environment for the CLI, with `extra` on top. */
function copilotEnvironment(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    return {
        ...process.env,
        ...extra,
        COPILOT_AUTO_UPDATE: 'false',
        COPILOT_ENTRA_ONEAUTH_SCOPE_BINDING_MODE:
            extra.COPILOT_ENTRA_ONEAUTH_SCOPE_BINDING_MODE
            ?? process.env.COPILOT_ENTRA_ONEAUTH_SCOPE_BINDING_MODE
            ?? 'allow_unbound_scopes',
    };
}

/** How the CLI starts, for coc-server to start it. Throws when no Copilot runtime is installed. */
export function copilotCatalogLaunch(): AgentLaunch {
    const { command, args, env } = resolveCopilotLaunch(copilotEnvironment());
    return { ...agentLaunch(command, args, env), note: copilotSpawnNote() };
}

/** How the CLI was started, to add to an error: a packaged app's failure is not clear from the CLI's words alone. */
export function copilotSpawnNote(): string {
    const spawn = getLastCopilotElectronSpawn();
    return spawn ? ` [copilot CLI spawn: mode=${spawn.mode}, node=${spawn.nodeRuntime}, cli=${spawn.cliPath}]` : '';
}

/**
 * Spawn a new Copilot client (the CLI starts on `start()`).
 *
 * - Validates the working directory exists (warns, but does not throw).
 * - Registers the directory as trusted (non-fatal if it fails).
 */
/**
 * Create a (not yet started) Copilot client for `options.workingDirectory`.
 * Warns when the directory is missing, registers it as trusted (non-fatal),
 * pins the child against auto-update and resolves the CLI launch for this
 * process. Throws when no Copilot runtime is installed.
 */
export function createSdkClient(options: CopilotClientOptions = {}): CopilotCliClient {
    const { workingDirectory } = options;
    const aiLog = getAIServiceLogger();
    let cwd = workingDirectory;

    if (workingDirectory && !options.wsl) {
        const executionContext = resolveWorkspaceExecutionContext(workingDirectory);
        if (executionContext.kind === 'wsl') {
            const hostWorkingDirectory = translatePathForHostFilesystem(workingDirectory, executionContext);
            if (!fs.existsSync(hostWorkingDirectory)) {
                aiLog.warn(
                    { workingDirectory, hostWorkingDirectory },
                    'Translated WSL working directory does not exist on the host filesystem; the Copilot CLI cannot start there.',
                );
            }
            cwd = hostWorkingDirectory;
        } else if (!fs.existsSync(workingDirectory)) {
            aiLog.warn({ workingDirectory }, 'Working directory does not exist; the Copilot CLI cannot start there.');
        }
        try {
            ensureFolderTrusted(cwd!);
        } catch {
            // Non-fatal: trust dialog will appear if this fails
        }
    }

    const childEnvironment = copilotEnvironment(options.env);
    const launch = options.wsl ? { command: '', args: [], env: childEnv(childEnvironment) } : resolveCopilotLaunch(childEnvironment);
    const { workingDirectory: _wd, env: _env, ...clientOptions } = options;
    aiLog.debug({
        workingDirectory: cwd,
        command: launch.command,
        hasExplicitToken: clientOptions.gitHubToken !== undefined,
    }, 'Creating new Copilot client');
    return new CopilotCliClient({ ...clientOptions, command: launch.command, args: launch.args, cwd, env: launch.env });
}

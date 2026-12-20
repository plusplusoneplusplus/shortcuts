/**
 * DevTunnel CLI host-side configuration (AC-02).
 *
 * Ports the host-side algorithm of `scripts/config-devtunnel.ps1` to an
 * Electron-free TypeScript module so Vitest can exercise it under plain Node.
 * Given the active CoC server port and the configured tunnel ID it:
 *
 *   1. Resolves `devtunnel.exe` from PATH, then falls back to
 *      `~/.coc/bin/devtunnel.exe` (never installing it).
 *   2. Creates or reuses the configured tunnel ID (private/authenticated — the
 *      DevTunnel default; no anonymous access command is ever issued).
 *   3. Ensures exactly one HTTP port binding targets the active CoC port:
 *        - no HTTP port  → create one on the active port,
 *        - matching port → reuse it as-is,
 *        - one stale port → delete it and bind the active port,
 *        - many HTTP ports → fail without guessing or deleting any of them.
 *      Unrelated non-HTTP ports are preserved because only the single HTTP
 *      binding is ever touched.
 *
 * Every failure is normalized to a {@link DevTunnelErrorCategory} plus a concise,
 * secret-free `message`, so a failed or ambiguous binding can be surfaced (AC-04)
 * and the caller (AC-03) can refuse to start `devtunnel host`. All process
 * execution flows through the injectable {@link DevTunnelCliRunner} so tests never
 * spawn a real CLI. This module imports nothing from `electron`.
 *
 * The parsing, classification and reconcile decisions live in Rust
 * (`coc-native`'s Dev Tunnels capability, `rust/core/src/devtunnel/cli.rs`),
 * as does the default runner; this module keeps the API and the seams.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { native, toNativeResult } from './native';

/** The Windows CLI executable name — the only supported platform for hosting. */
export const DEVTUNNEL_EXE_WIN = 'devtunnel.exe';
/** The POSIX CLI name — used only so the resolver stays testable off Windows. */
export const DEVTUNNEL_EXE_POSIX = 'devtunnel';

/**
 * The normalized DevTunnel failure taxonomy shared across AC-02/03/04. AC-02
 * produces the first five; AC-03 adds `url-timeout` and `unexpected-exit`;
 * the liveness probe adds `host-disconnected`.
 */
export type DevTunnelErrorCategory =
    | 'cli-missing'
    | 'unauthenticated'
    | 'not-owned'
    | 'multiple-http-ports'
    | 'reconcile-failed'
    | 'url-timeout'
    | 'unexpected-exit'
    | 'host-disconnected';

/** The captured result of one `devtunnel` invocation. */
export interface DevTunnelCliResult {
    /** Process exit code; `-1` when the process could not be spawned at all. */
    exitCode: number;
    stdout: string;
    stderr: string;
    /** Present when the CLI could not be spawned (e.g. ENOENT / EACCES). */
    spawnError?: NodeJS.ErrnoException;
}

/** Injectable process runner so tests drive the algorithm without a real CLI. */
export type DevTunnelCliRunner = (cliPath: string, args: string[]) => Promise<DevTunnelCliResult>;

/** The outcome of reconciling the tunnel's HTTP binding. */
export type DevTunnelConfigureResult =
    | { ok: true; port: number }
    | { ok: false; category: DevTunnelErrorCategory; message: string; detail?: string };

/** Injectable seams for {@link resolveDevTunnelCliPath}. */
export interface ResolveDevTunnelCliDeps {
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
    platform?: NodeJS.Platform;
    fileExists?: (filePath: string) => boolean;
    /** Home-relative fallback directory supplied by a profile. PATH remains first. */
    fallbackDirectory?: readonly string[];
}

/**
 * Resolve the `devtunnel` executable: first every directory on `PATH`, then the
 * `~/.coc/bin/devtunnel.exe` fallback. Returns the absolute path, or `undefined`
 * when the CLI is not installed (surfaced by callers as `cli-missing`). Desktop
 * never installs the CLI.
 */
export function resolveDevTunnelCliPath(deps: ResolveDevTunnelCliDeps = {}): string | undefined {
    const platform = deps.platform ?? process.platform;
    const env = deps.env ?? process.env;
    const homeDir = deps.homeDir ?? os.homedir();
    const fileExists = deps.fileExists ?? defaultFileExists;
    const pathValue = env.PATH ?? env.Path ?? env.path ?? '';
    const candidates = native().devTunnelCliCandidates(pathValue, homeDir, platform === 'win32');
    if (deps.fallbackDirectory !== undefined) {
        const segments = deps.fallbackDirectory;
        if (segments.some(segment => !segment || segment === '.' || segment === '..' || /[\\/\x00]/.test(segment))) {
            throw new Error('Dev tunnel CLI fallback must be a home-relative directory');
        }
        candidates[candidates.length - 1] = path.join(homeDir, ...segments, platform === 'win32' ? DEVTUNNEL_EXE_WIN : DEVTUNNEL_EXE_POSIX);
    }
    return candidates.find((candidate) => fileExists(candidate));
}

function defaultFileExists(filePath: string): boolean {
    try {
        return fs.statSync(filePath).isFile();
    } catch {
        return false;
    }
}

/** Default timeout for one `devtunnel` management call: 30 seconds. */
export const DEVTUNNEL_CLI_TIMEOUT_DEFAULT_SEC = 30;

/**
 * Resolve the per-call timeout for `devtunnel` management commands
 * (`create`, `port list`, `show`, …). `COC_DEVTUNNEL_CLI_TIMEOUT_SEC` overrides
 * it with a positive integer number of seconds. Never applies to `devtunnel host`.
 */
export function resolveCliTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
    return native().resolveDevTunnelDurationMs('cli-timeout', env.COC_DEVTUNNEL_CLI_TIMEOUT_SEC);
}

/**
 * Default runner: run the CLI and resolve with its exit code and output, never
 * rejecting — a non-zero exit or a spawn failure both come back as data so the
 * classifier can treat them uniformly (mirrors PowerShell's `Invoke-DevTunnelCli`).
 */
export async function defaultDevTunnelCliRunner(cliPath: string, args: string[]): Promise<DevTunnelCliResult> {
    return createDevTunnelCliRunner()(cliPath, args);
}

/** Bind management calls to the selected environment without mutating process.env. */
export function createDevTunnelCliRunner(env?: NodeJS.ProcessEnv): DevTunnelCliRunner {
    return async (cliPath, args) => {
        const result = await native().runDevTunnelCli(cliPath, args, resolveCliTimeoutMs(env));
        return {
            exitCode: result.exitCode,
            stdout: result.stdout,
            stderr: result.stderr,
            spawnError: result.spawnError
                ? Object.assign(new Error(result.spawnError.message), result.spawnError.code ? { code: result.spawnError.code } : {})
                : undefined,
        };
    };
}

/**
 * Parse the unique HTTP port numbers from `devtunnel port list` output (JSON or
 * table). Only the exact `http` protocol counts as an HTTP binding — `https`,
 * `tcp`, and `ssh` are unrelated ports we never manage — matching the host-side
 * PowerShell and forge parsers.
 */
export function parseDevTunnelHttpPorts(output: string): number[] {
    return native().parseDevTunnelHttpPorts(output);
}

/** Concise, secret-free default guidance per category (AC-04 may refine). */
export function defaultDevTunnelMessage(category: DevTunnelErrorCategory): string {
    return native().devTunnelErrorMessage(category);
}

/** Options for {@link configureDevTunnel}. */
export interface ConfigureDevTunnelOptions {
    /** The configured, validated tunnel ID (from the AC-01 preference store). */
    tunnelId: string;
    /** The active CoC server port that the single HTTP binding must target. */
    port: number;
    /** The resolved `devtunnel` executable path. */
    cliPath: string;
    runner?: DevTunnelCliRunner;
}

/**
 * Create-or-reuse the tunnel and reconcile exactly one HTTP binding onto the
 * active CoC port. Behaves identically whether Desktop started the embedded CoC
 * server or attached to an external `coc serve` — it only depends on the port.
 */
export async function configureDevTunnel(options: ConfigureDevTunnelOptions): Promise<DevTunnelConfigureResult> {
    const run = options.runner ?? defaultDevTunnelCliRunner;
    const { tunnelId, port, cliPath } = options;
    // The decisions are Rust's (`devTunnelReconcileStep`); each command runs here
    // so an injected runner sees exactly the calls the reconciliation makes.
    const results: ReturnType<typeof toNativeResult>[] = [];
    for (;;) {
        const step = native().devTunnelReconcileStep(tunnelId, port, results);
        if (step.result) {
            const { ok, category, message, detail } = step.result;
            return ok
                ? { ok: true, port }
                : { ok: false, category: category as DevTunnelErrorCategory, message: message ?? '', ...(detail !== undefined ? { detail } : {}) };
        }
        results.push(toNativeResult(await run(cliPath, step.args ?? [])));
    }
}

/** Options for {@link ensureDevTunnelHttpBinding}. */
export interface EnsureDevTunnelOptions {
    tunnelId: string;
    port: number;
    /** Pre-resolved CLI path; when omitted the path is resolved via {@link resolveDevTunnelCliPath}. */
    cliPath?: string;
    resolve?: ResolveDevTunnelCliDeps;
    runner?: DevTunnelCliRunner;
}

export interface ReadDevTunnelHttpPortOptions {
    tunnelId: string;
    /** Pre-resolved CLI path; when omitted the path is resolved via {@link resolveDevTunnelCliPath}. */
    cliPath?: string;
    resolve?: ResolveDevTunnelCliDeps;
    runner?: DevTunnelCliRunner;
}

/**
 * Read the tunnel's single configured HTTP port without creating or changing
 * anything. Returns `undefined` when the CLI is unavailable, the lookup fails,
 * or the tunnel does not have exactly one HTTP binding.
 */
export async function readDevTunnelHttpPort(
    options: ReadDevTunnelHttpPortOptions,
): Promise<number | undefined> {
    const cliPath = options.cliPath ?? resolveDevTunnelCliPath(options.resolve);
    if (!cliPath) {
        return undefined;
    }
    const listed = await (options.runner ?? defaultDevTunnelCliRunner)(
        cliPath,
        ['port', 'list', options.tunnelId],
    );
    return native().devTunnelSingleHttpPort(toNativeResult(listed)) ?? undefined;
}

/**
 * Resolve the CLI then reconcile the HTTP binding, folding a missing CLI into the
 * same result contract. This is the single entry point AC-03 gates on: it must
 * only start `devtunnel host` when the result is `{ ok: true }`.
 */
export async function ensureDevTunnelHttpBinding(options: EnsureDevTunnelOptions): Promise<DevTunnelConfigureResult> {
    const cliPath = options.cliPath ?? resolveDevTunnelCliPath(options.resolve);
    if (!cliPath) {
        return { ok: false, category: 'cli-missing', message: defaultDevTunnelMessage('cli-missing') };
    }
    return configureDevTunnel({
        tunnelId: options.tunnelId,
        port: options.port,
        cliPath,
        runner: options.runner,
    });
}

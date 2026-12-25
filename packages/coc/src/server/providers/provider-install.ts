/**
 * On-demand install of optional provider SDK packages (Codex, Claude),
 * served by ExtensionService.InstallExtension (EXTENSION_KIND_PROVIDER); ListExtensions reports the status.
 *
 * After a successful install the provider's SDK service is re-registered in the
 * module-level `sdkServiceRegistry` so it becomes usable without a full server restart.
 */

import * as path from 'path';
import * as childProcess from 'child_process';
import * as fs from 'fs';
import { createRequire } from 'module';
import { Code, ConnectError } from '@connectrpc/connect';
import {
    registerCodexSDKService,
    registerClaudeSDKService,
    CLAUDE_AGENT_SDK_VERSION,
    claudeCodeBinaryName,
    claudeCodeBinaryPackages,
} from '../../agents';

// ============================================================================
// Provider → package name mapping
// ============================================================================

/** The Codex SDK CoC ships with (its dependency in package.json), which Settings installs too. */
export const CODEX_SDK_VERSION = '0.179.0';

// Claude installs this machine's Claude Code CLI package, pinned like the
// optional dependency CoC ships with.
const claudeCodePackage = claudeCodeBinaryPackages()[0]!;

const PROVIDER_PACKAGES: Record<string, string> = {
    codex: '@openai/codex-sdk',
    claude: claudeCodePackage,
};

/** What `npm install` is given, when it is not the bare package name. */
const PROVIDER_INSTALL_SPECS: Record<string, string> = {
    codex: `@openai/codex-sdk@${CODEX_SDK_VERSION}`,
    claude: `${claudeCodePackage}@${CLAUDE_AGENT_SDK_VERSION}`,
};

/** The `npm install` argument for a provider, or `undefined` for an unknown one. */
export function providerInstallSpec(provider: string): string | undefined {
    return PROVIDER_INSTALL_SPECS[provider] ?? PROVIDER_PACKAGES[provider];
}

const PROVIDER_INSTALL_PROBES: Record<string, string[]> = {
    // @openai/codex-sdk is ESM import-only, so require.resolve('@openai/codex-sdk')
    // reports ERR_PACKAGE_PATH_NOT_EXPORTED even when installed. Its bundled CLI
    // dependency is required for quota/model RPCs and exposes a resolvable bin.
    codex: ['@openai/codex/bin/codex.js', '@openai/codex/package.json'],
    claude: claudeCodeBinaryPackages().map(pkg => `${pkg}/${claudeCodeBinaryName()}`),
};

// ============================================================================
// Install status store (in-memory, per server lifetime)
// ============================================================================

export type ProviderInstallStatus = 'not-installed' | 'installing' | 'installed' | 'install-failed';

export interface ProviderInstallState {
    status: ProviderInstallStatus;
    /** Human-readable error message when status === 'install-failed'. */
    error?: string;
    /** ISO timestamp when the last install was started. */
    startedAt?: string;
    /** ISO timestamp when the last install completed (success or failure). */
    completedAt?: string;
}

// Shared across all route registrations in a process so callers see consistent state.
const installStates = new Map<string, ProviderInstallState>();

/** Exported for use in tests and other handlers that need to read install state. */
export function getInstallState(provider: string): ProviderInstallState {
    return installStates.get(provider) ?? { status: 'not-installed' };
}

/** Returns explicit install state, falling back to runtime package detection. */
export function getResolvedInstallState(provider: string): ProviderInstallState {
    const memState = installStates.get(provider);
    if (memState?.status === 'installing' || memState?.status === 'install-failed') {
        return memState;
    }
    if (memState?.status === 'installed') {
        return { status: 'installed' };
    }

    return { status: isPackageInstalled(provider) ? 'installed' : 'not-installed' };
}

/** Clears the in-memory install state. Used by tests only. */
export function clearInstallStates(): void {
    installStates.clear();
}

// ============================================================================
// Package detection helper
// ============================================================================

const runtimeRequire = createRequire(__filename);

/** Returns true when the provider's runtime package can be resolved in the current environment. */
function isPackageInstalled(provider: string): boolean {
    const pkg = PROVIDER_PACKAGES[provider];
    if (!pkg) return false;
    // Claude's probes name files of any of its CLI packages (glibc or musl).
    if (provider !== 'claude' && !packageJsonExists(pkg)) return false;

    for (const specifier of PROVIDER_INSTALL_PROBES[provider] ?? [PROVIDER_PACKAGES[provider]!]) {
        try {
            runtimeRequire.resolve(specifier);
            return true;
        } catch {
            // Try the next probe for packages with multiple valid layouts.
        }
    }
    return false;
}

function packageJsonExists(pkg: string): boolean {
    const packageParts = pkg.split('/');
    for (const baseDir of runtimeRequire.resolve.paths(pkg) ?? []) {
        if (fs.existsSync(path.join(baseDir, ...packageParts, 'package.json'))) {
            return true;
        }
    }
    return false;
}

/**
 * The version of the provider's tool that runs: that of the package its
 * probe finds, so after a CoC update it is the bundled one again. Empty when
 * it is not installed or CoC does not install it.
 */
export function providerToolVersion(provider: string): string {
    for (const specifier of PROVIDER_INSTALL_PROBES[provider] ?? []) {
        let file: string;
        try {
            file = runtimeRequire.resolve(specifier);
        } catch {
            continue;
        }
        for (let dir = path.dirname(file); dir !== path.dirname(dir); dir = path.dirname(dir)) {
            const about = path.join(dir, 'package.json');
            if (!fs.existsSync(about)) {continue;}
            const version: unknown = JSON.parse(fs.readFileSync(about, 'utf-8')).version;
            return typeof version === 'string' ? version : '';
        }
    }
    return '';
}

// ============================================================================
// Post-install provider re-registration
// ============================================================================

/**
 * Re-registers the provider's SDK service in the live registry so it can be
 * used without a full server restart.
 */
function reRegisterProvider(provider: string): void {
    if (provider === 'codex') {
        registerCodexSDKService();
    } else if (provider === 'claude') {
        registerClaudeSDKService();
    }
}

// ============================================================================
// Install runner
// ============================================================================

/**
 * Runs `npm install <pkg>` in the given directory and updates the in-memory
 * status. On success, re-registers the provider in the SDK service registry.
 */
function runInstall(
    provider: string,
    pkg: string,
    installDir: string,
): void {
    installStates.set(provider, {
        status: 'installing',
        startedAt: new Date().toISOString(),
    });

    // Use 'npm' on the PATH; on Windows 'npm' resolves to npm.cmd via PATH lookup.
    const isWindows = process.platform === 'win32';
    const npmCmd = isWindows ? 'npm.cmd' : 'npm';

    const child = childProcess.spawn(npmCmd, ['install', pkg], {
        cwd: installDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
    });

    const stderrChunks: Buffer[] = [];
    child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

    child.on('error', (err) => {
        installStates.set(provider, {
            status: 'install-failed',
            error: `Failed to start npm: ${err.message}`,
            startedAt: installStates.get(provider)?.startedAt,
            completedAt: new Date().toISOString(),
        });
    });

    child.on('close', (code) => {
        if (code === 0) {
            noteProviderInstall(provider, {
                status: 'installed',
                startedAt: installStates.get(provider)?.startedAt,
                completedAt: new Date().toISOString(),
            });
        } else {
            const stderr = Buffer.concat(stderrChunks).toString('utf-8').trim();
            installStates.set(provider, {
                status: 'install-failed',
                error: stderr || `npm install exited with code ${code}`,
                startedAt: installStates.get(provider)?.startedAt,
                completedAt: new Date().toISOString(),
            });
        }
    });
}

// ============================================================================
// Installs that coc-server runs (rust/server/src/services/agent_providers.rs)
// ============================================================================

/** What coc-server needs to install `provider` in `cocInstallDir` itself, or why there is no such install. */
export function providerInstallPlan(provider: string, cocInstallDir: string | undefined): object {
    if (!cocInstallDir) {return { available: false };}
    const spec = providerInstallSpec(provider);
    if (!spec) {return { known: Object.keys(PROVIDER_PACKAGES) };}
    const running = installStates.get(provider)?.status === 'installing';
    return { spec, folder: cocInstallDir, status: isPackageInstalled(provider) ? 'installed' : running ? 'installing' : 'not-installed' };
}

/** Take over how an install in coc-server goes, and offer the provider once it is there. */
export function noteProviderInstall(provider: string, state: ProviderInstallState): void {
    installStates.set(provider, state);
    if (state.status !== 'installed') {return;}
    try {
        reRegisterProvider(provider);
    } catch {
        // Re-registration failure is non-fatal; the package is present.
    }
}

// ============================================================================
// Install entry point (ExtensionService.InstallExtension, providers)
// ============================================================================

export interface ProviderInstallResult {
    status: 'installing' | 'installed';
    message: string;
}

/**
 * Starts `npm install` of the provider's optional SDK package in `cocInstallDir`
 * (the coc package root, so it lands in coc's node_modules). Answers at once:
 * the install runs in the background; poll {@link getResolvedInstallState}.
 * An already-installed package is re-registered and reported as installed.
 */
export function installProviderSdk(provider: string, cocInstallDir: string): ProviderInstallResult {
    const pkg = PROVIDER_PACKAGES[provider];
    if (!pkg) {
        throw new ConnectError(`Unknown provider: ${provider}. Known providers: ${Object.keys(PROVIDER_PACKAGES).join(', ')}`, Code.InvalidArgument);
    }
    try {
        if (!fs.statSync(cocInstallDir).isDirectory()) {
            throw new ConnectError(`cocInstallDir is not a directory: ${cocInstallDir}`, Code.Internal);
        }
    } catch (err) {
        if (err instanceof ConnectError) {throw err;}
        throw new ConnectError(`cocInstallDir does not exist: ${cocInstallDir}`, Code.Internal);
    }
    if (isPackageInstalled(provider)) {
        noteProviderInstall(provider, { status: 'installed' });
        return { status: 'installed', message: `${pkg} is already installed` };
    }
    if (installStates.get(provider)?.status === 'installing') {
        throw new ConnectError('Install already in progress', Code.AlreadyExists);
    }
    runInstall(provider, providerInstallSpec(provider)!, cocInstallDir);
    return { status: 'installing', message: `Installing ${pkg} in ${path.basename(cocInstallDir)}` };
}

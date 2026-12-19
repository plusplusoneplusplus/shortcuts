/**
 * Windows/WSL workspace execution helpers: execution-context resolution, path
 * translation between the host and a WSL distro, `isWithinDirectory`, and the
 * the default-distro cache and its `wsl.exe -l -v` lookup. They back
 * `@plusplusoneplusplus/coc-core/platform`, which only reads
 * `process.platform` and passes it in.
 *
 * Pinned to the TypeScript they replaced by
 * `rust/base/tests/workspace_golden.rs`. The functions alias
 * `native-bindings.ts`, generated from `rust/napi/src/workspace_execution.rs`.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

/** The exact addon slice this capability requires. */
export interface NativeWorkspaceExecutionAddon {
    resolveWorkspaceExecutionContext: typeof Bindings.resolveWorkspaceExecutionContext;
    translatePathForExecution: typeof Bindings.translatePathForExecution;
    translatePathForHostFilesystem: typeof Bindings.translatePathForHostFilesystem;
    resolvePathInExecutionContext: typeof Bindings.resolvePathInExecutionContext;
    resolvePathForHostFilesystem: typeof Bindings.resolvePathForHostFilesystem;
    normalizeExecutionPath: typeof Bindings.normalizeExecutionPath;
    isWithinDirectory: typeof Bindings.isWithinDirectory;
    buildWslCommandArgs: typeof Bindings.buildWslCommandArgs;
    normalizeWslExecutionPath: typeof Bindings.normalizeWslExecutionPath;
    wslExecutablePath: typeof Bindings.wslExecutablePath;
    getDefaultWslDistro: typeof Bindings.getDefaultWslDistro;
    clearWorkspaceExecutionCaches: typeof Bindings.clearWorkspaceExecutionCaches;
    getDefaultWslDistroAsync: typeof Bindings.getDefaultWslDistroAsync;
    resolveWorkspaceExecutionContextAsync: typeof Bindings.resolveWorkspaceExecutionContextAsync;
    translatePathForHostFilesystemAsync: typeof Bindings.translatePathForHostFilesystemAsync;
    resolvePathForHostFilesystemAsync: typeof Bindings.resolvePathForHostFilesystemAsync;
    normalizeExecutionPathAsync: typeof Bindings.normalizeExecutionPathAsync;
}

const FUNCTIONS = [
    'resolveWorkspaceExecutionContext',
    'translatePathForExecution',
    'translatePathForHostFilesystem',
    'resolvePathInExecutionContext',
    'resolvePathForHostFilesystem',
    'normalizeExecutionPath',
    'isWithinDirectory',
    'buildWslCommandArgs',
    'normalizeWslExecutionPath',
    'wslExecutablePath',
    'getDefaultWslDistro',
    'clearWorkspaceExecutionCaches',
    'getDefaultWslDistroAsync',
    'resolveWorkspaceExecutionContextAsync',
    'translatePathForHostFilesystemAsync',
    'resolvePathForHostFilesystemAsync',
    'normalizeExecutionPathAsync',
] as const;

function isWorkspaceExecutionAddon(addon: unknown): addon is NativeWorkspaceExecutionAddon {
    const candidate = addon as NativeWorkspaceExecutionAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

/**
 * Load the workspace-execution capability.
 *
 * Throws {@link NativeAddonLoadError} for a missing, unloadable, or
 * capability-stale binary.
 */
export function loadNativeWorkspaceExecution(): NativeWorkspaceExecutionAddon {
    const addon = loadNativeAddon();
    if (isWorkspaceExecutionAddon(addon)) return addon;
    const { binaryPath } = nativeAddonStatus();
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${binaryPath} loaded but does not export the workspace-execution capability.\n` +
            'The binary predates it — rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Whether the capability is usable, and why not. Never throws. */
export function nativeWorkspaceExecutionStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded) return status;
    if (isWorkspaceExecutionAddon(loadNativeAddon())) return status;
    return {
        loaded: false,
        binaryPath: status.binaryPath,
        reason: `${status.binaryPath} does not export the workspace-execution capability`,
    };
}

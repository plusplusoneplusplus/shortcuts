import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

const FUNCTIONS = ['sandboxBaseRefError', 'sandboxLifecycleRoute', 'sandboxParseWorktrees', 'sandboxReleaseAction', 'sandboxWorktreeHasUncommittedChanges', 'sandboxWorktreeHoldsWork'] as const;

export type NativeSandboxLifecycleAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;
export type SandboxReleaseAction = 'park' | 'remove' | 'refuse-uncommitted-work';
export type SandboxParkMode = 'never' | 'if-work' | 'always';
export type SandboxLifecycleOperation = 'ensure-ready' | 'restore' | 'revive';
export type SandboxLifecycleRoute = 'ready' | 'restore-parked' | 'revive-removed' | 'recover-missing-ready' | 'not-found' | 'invalid-state' | 'not-ready';

export function sandboxBaseRefError(value: string): string | undefined {
    return loadNativeSandboxLifecycle().sandboxBaseRefError(value) ?? undefined;
}

export function sandboxParseWorktrees(output: string): Array<{ dir: string; branch?: string }> {
    return loadNativeSandboxLifecycle().sandboxParseWorktrees(output);
}

export function sandboxWorktreeHasUncommittedChanges(output: string, worktreePath: string, worktreePaths: string[]): boolean {
    return loadNativeSandboxLifecycle().sandboxWorktreeHasUncommittedChanges(output, worktreePath, worktreePaths);
}

function isSandboxLifecycleAddon(addon: unknown): addon is NativeSandboxLifecycleAddon {
    const candidate = addon as NativeSandboxLifecycleAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

export function loadNativeSandboxLifecycle(): NativeSandboxLifecycleAddon {
    const addon = loadNativeAddon();
    if (isSandboxLifecycleAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the sandbox lifecycle capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export function nativeSandboxLifecycleStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded || isSandboxLifecycleAddon(loadNativeAddon())) return status;
    return { loaded: false, binaryPath: status.binaryPath, reason: 'Missing sandbox lifecycle capability' };
}

export function sandboxLifecycleRoute(
    operation: SandboxLifecycleOperation,
    status: string | undefined,
    rootExists = false,
): SandboxLifecycleRoute {
    const route = loadNativeSandboxLifecycle().sandboxLifecycleRoute(operation, status ?? '', rootExists);
    switch (route) {
        case 'ready':
        case 'restore-parked':
        case 'revive-removed':
        case 'recover-missing-ready':
        case 'not-found':
        case 'invalid-state':
        case 'not-ready':
            return route;
        default:
            throw new Error(`Unknown sandbox lifecycle route: ${route}`);
    }
}

export function sandboxWorktreeHoldsWork(input: {
    uncommitted: boolean;
    unpushedCommits: number;
    unmergedCommits: number;
}): boolean {
    return loadNativeSandboxLifecycle().sandboxWorktreeHoldsWork(
        input.uncommitted,
        input.unpushedCommits,
        input.unmergedCommits,
    );
}

export function sandboxReleaseAction(input: {
    status: string;
    parkMode: SandboxParkMode;
    hasUnsavedWork: boolean;
    force: boolean;
    hasUncommittedWork: boolean;
}): SandboxReleaseAction {
    const action = loadNativeSandboxLifecycle().sandboxReleaseAction(
        input.status,
        input.parkMode,
        input.hasUnsavedWork,
        input.force,
        input.hasUncommittedWork,
    );
    switch (action) {
        case 'park':
        case 'remove':
        case 'refuse-uncommitted-work':
            return action;
        default:
            throw new Error(`Unknown sandbox release action: ${action}`);
    }
}

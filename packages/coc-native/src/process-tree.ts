/**
 * Process-tree cleanup for one provider CLI process, done natively
 * (`rust/core/src/process_tree.rs`).
 *
 * Stop must end everything a chat's CLI started (background shells, test
 * runners, dev servers and their children) and nothing else.
 * `captureProcessTree` snapshots the CLI and its descendants while it is
 * alive; `terminateProcessTree` later ends what is left of that set plus
 * anything that still descends from it or shares a process group one of its
 * members leads. This process, its ancestors and its process group are never
 * signalled, nor a PID whose program name changed (recycled).
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

export type ProcessTreeRow = Bindings.ProcessTreeRow;
export type ProcessTreeSnapshot = Bindings.ProcessTreeSnapshot;
export type ProcessTreeTermination = Bindings.ProcessTreeTermination;

export interface TerminateProcessTreeOptions {
    /** Wait between SIGTERM and SIGKILL. Default 1500 ms. */
    graceMs?: number;
}

export interface NativeProcessTreeAddon {
    captureProcessTree: typeof Bindings.captureProcessTree;
    terminateProcessTree: typeof Bindings.terminateProcessTree;
    processBirths: typeof Bindings.processBirths;
}

function isProcessTreeAddon(addon: unknown): addon is NativeProcessTreeAddon {
    const candidate = addon as Partial<NativeProcessTreeAddon> | null;
    return typeof candidate?.captureProcessTree === 'function'
        && typeof candidate.terminateProcessTree === 'function'
        && typeof candidate.processBirths === 'function';
}

let cached: NativeProcessTreeAddon | undefined;

/** Required process-tree capability; a missing or stale addon is a hard error. */
export function loadNativeProcessTree(): NativeProcessTreeAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isProcessTreeAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the process tree capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Snapshot `rootPid` and its descendants; empty when there is nothing safe to end. */
export function captureProcessTree(rootPid: number): Promise<ProcessTreeSnapshot> {
    return loadNativeProcessTree().captureProcessTree(rootPid);
}

/**
 * End what is left of a snapshot: SIGTERM, wait, then SIGKILL the rest
 * (Windows: `taskkill /T /F`). Safe after the root has exited.
 */
export function terminateProcessTree(
    snapshot: ProcessTreeSnapshot,
    options: TerminateProcessTreeOptions = {},
): Promise<ProcessTreeTermination> {
    return loadNativeProcessTree().terminateProcessTree(snapshot, options.graceMs);
}

/**
 * When each of these processes started, as text to compare, keyed by PID;
 * ended processes are left out. Windows asks the process itself, elsewhere
 * `ps -o lstart`.
 */
export function processBirths(pids: readonly number[]): Promise<Record<string, string>> {
    return loadNativeProcessTree().processBirths([...pids]);
}

/**
 * Notes sync planners: the mirror copy's decisions and the reconcile's union
 * merge, pure functions over inputs the sync engine has already read.
 *
 * The engine (`packages/coc/src/server/sync/`) takes the tree snapshots,
 * reads the bytes, applies the plans, and keeps every git call, lock and
 * ordering rule. Plans are pinned to the TypeScript they replaced by
 * `rust/core/tests/fixtures/sync_mirror/golden.json`. There is no JavaScript
 * fallback.
 *
 * These shapes alias `native-bindings.ts`, generated from the `#[napi]` items
 * in `rust/napi/src/notes_sync.rs`.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

export type NativeSyncNameFolding = Bindings.SyncNameFolding;
export type NativeSyncTreeEntry = Bindings.SyncTreeEntry;
export type NativeSyncMirrorPlanInput = Bindings.SyncMirrorPlanInput;
export type NativeSyncTreeFile = Bindings.SyncTreeFile;

/** One mirror step; paths are root-relative, `/`-separated, `''` for the root. */
export type NativeSyncMirrorOp =
    | { kind: 'mkdir'; path: string }
    | { kind: 'remove'; path: string; recursive: boolean }
    | { kind: 'copy'; path: string; src: string; compare: boolean };

export type NativeSyncMergeOutcome =
    | 'identical'
    | 'addedFromLocal'
    | 'keptFromRemote'
    | 'combined'
    | 'keptBothBinary';

export interface NativeSyncMergeEntry {
    path: string;
    outcome: NativeSyncMergeOutcome;
    localVariantPath?: string;
}

export interface NativeSyncMergePlan {
    entries: NativeSyncMergeEntry[];
    counts: Record<NativeSyncMergeOutcome, number>;
    combined: string[];
    flagged: string[];
}

/** The exact addon slice the notes sync capability requires. */
export interface NativeNotesSyncAddon {
    planSyncMirror: typeof Bindings.planSyncMirror;
    planSyncUnionMerge: typeof Bindings.planSyncUnionMerge;
}

const FUNCTIONS = ['planSyncMirror', 'planSyncUnionMerge'] as const;

function isNotesSyncAddon(addon: unknown): addon is NativeNotesSyncAddon {
    const candidate = addon as NativeNotesSyncAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

/**
 * Load the notes sync capability.
 *
 * Throws {@link NativeAddonLoadError} for a missing, unloadable, or
 * capability-stale binary.
 */
export function loadNativeNotesSync(): NativeNotesSyncAddon {
    const addon = loadNativeAddon();
    if (isNotesSyncAddon(addon)) return addon;
    const { binaryPath } = nativeAddonStatus();
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${binaryPath} loaded but does not export the notes sync capability.\n` +
            'The binary predates it — rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Whether the capability is usable, and why not. Never throws. */
export function nativeNotesSyncStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded) return status;
    if (isNotesSyncAddon(loadNativeAddon())) return status;
    return {
        loaded: false,
        binaryPath: status.binaryPath,
        reason: `${status.binaryPath} does not export the notes sync capability`,
    };
}

/** Plan a mirror copy of one tree snapshot over another. */
export function planSyncMirror(input: NativeSyncMirrorPlanInput): NativeSyncMirrorOp[] {
    return loadNativeNotesSync().planSyncMirror(input) as NativeSyncMirrorOp[];
}

/** Plan the reconcile's union merge of two trees keyed by POSIX path. */
export function planSyncUnionMerge(
    local: ReadonlyMap<string, Buffer>,
    remote: ReadonlyMap<string, Buffer>,
): NativeSyncMergePlan {
    const files = (tree: ReadonlyMap<string, Buffer>): NativeSyncTreeFile[] =>
        [...tree].map(([path, bytes]) => ({ path, bytes }));
    const plan = loadNativeNotesSync().planSyncUnionMerge(files(local), files(remote));
    return {
        entries: plan.entries.map(e => {
            const entry: NativeSyncMergeEntry = { path: e.path, outcome: e.outcome as NativeSyncMergeOutcome };
            if (e.localVariantPath !== undefined && e.localVariantPath !== null) {
                entry.localVariantPath = e.localVariantPath;
            }
            return entry;
        }),
        counts: { ...plan.counts },
        combined: plan.combined,
        flagged: plan.flagged,
    };
}

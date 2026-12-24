/**
 * The CoC data directory as the admin export, import and wipe see it
 * (`rust/core/src/storage_snapshot`): per-repo file layout, the queue and
 * image blob snapshot domains, export payload validation, and the deletions a
 * wipe performs. Synchronous, as the `fs.*Sync` code it replaced in coc's
 * `server/storage/snapshot`. On-disk formats are unchanged.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

/** Current export schema version. Bump when the payload shape changes. */
export const EXPORT_SCHEMA_VERSION = 2;

/** A per-repo data directory under `<dataDir>/repos/<repoId>`. */
export interface StorageRepoDir {
    repoId: string;
    dir: string;
}

/** Outcome of {@link validateExportPayload}. */
export interface ExportPayloadValidation {
    valid: boolean;
    error?: string;
}

/** Queue or image blob snapshots gathered for an export, and skipped-file warnings. */
export interface StorageSnapshotCollection<T> {
    items: T[];
    warnings: string[];
}

/** Files written by a queue or image blob restore, and per-item errors. */
export interface StorageSnapshotRestore {
    written: number;
    errors: string[];
}

/** Import strategy of a restore. */
export type StorageRestoreMode = 'replace' | 'merge';

/** The slice of the addon this capability needs. */
export interface NativeStorageSnapshotAddon {
    storageValidateExportPayload: typeof Bindings.storageValidateExportPayload;
    storageIsDirectory: typeof Bindings.storageIsDirectory;
    storageListRepoDirs: typeof Bindings.storageListRepoDirs;
    storageListRepoFiles: typeof Bindings.storageListRepoFiles;
    storageListBlobFiles: typeof Bindings.storageListBlobFiles;
    storageReadRepoRootPath: typeof Bindings.storageReadRepoRootPath;
    storagePreservedFiles: typeof Bindings.storagePreservedFiles;
    storageCollectQueues: typeof Bindings.storageCollectQueues;
    storageCollectBlobs: typeof Bindings.storageCollectBlobs;
    storageWriteQueues: typeof Bindings.storageWriteQueues;
    storageWriteBlobs: typeof Bindings.storageWriteBlobs;
    storageDeleteFiles: typeof Bindings.storageDeleteFiles;
    storageDeleteFilesMissingOk: typeof Bindings.storageDeleteFilesMissingOk;
    storageDeleteDirectories: typeof Bindings.storageDeleteDirectories;
    storageDeleteFile: typeof Bindings.storageDeleteFile;
}

const FUNCTIONS = [
    'storageValidateExportPayload',
    'storageIsDirectory',
    'storageListRepoDirs',
    'storageListRepoFiles',
    'storageListBlobFiles',
    'storageReadRepoRootPath',
    'storagePreservedFiles',
    'storageCollectQueues',
    'storageCollectBlobs',
    'storageWriteQueues',
    'storageWriteBlobs',
    'storageDeleteFiles',
    'storageDeleteFilesMissingOk',
    'storageDeleteDirectories',
    'storageDeleteFile',
] as const;

let cached: NativeStorageSnapshotAddon | undefined;

/** Required storage snapshot capability; a missing or stale addon is a hard error. */
export function loadNativeStorageSnapshot(): NativeStorageSnapshotAddon {
    if (cached) return cached;
    const addon = loadNativeAddon() as Partial<NativeStorageSnapshotAddon> | null;
    if (addon && FUNCTIONS.every(name => typeof addon[name] === 'function')) return (cached = addon as NativeStorageSnapshotAddon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the storage snapshot capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** `JSON.parse`'s own message for text the native parser refused. */
function jsonParseMessage(text: string): string {
    try {
        JSON.parse(text);
        // Valid JSON nested deeper than the native parser follows.
        return 'JSON nesting is too deep';
    } catch (error) {
        return error instanceof Error ? error.message : String(error);
    }
}

function messageText(message: Bindings.StorageMessage): string {
    return message.text ?? `${message.prefix ?? ''}${jsonParseMessage(message.json ?? '')}`;
}

function rethrow(thrown: Bindings.StorageThrown | null | undefined): void {
    if (thrown) throw thrown.typeError ? new TypeError(thrown.message) : new Error(thrown.message);
}

function collection<T>(result: Bindings.StorageCollected): StorageSnapshotCollection<T> {
    rethrow(result.thrown);
    return { items: JSON.parse(result.itemsJson) as T[], warnings: result.warnings.map(messageText) };
}

function restoreResult(result: Bindings.StorageRestored): StorageSnapshotRestore {
    rethrow(result.thrown);
    return { written: result.written, errors: result.errors.map(messageText) };
}

/**
 * Validate that `raw` has the export payload shape: version, required
 * top-level fields, and that arrays are arrays and objects objects. Extra
 * unknown fields are allowed for forward compatibility. `raw` is judged as
 * its JSON text (it arrives as a parsed JSON body).
 */
export function validateExportPayload(raw: unknown): ExportPayloadValidation {
    const error = loadNativeStorageSnapshot().storageValidateExportPayload(JSON.stringify(raw) ?? 'null');
    return error == null ? { valid: true } : { valid: false, error };
}

/** True when `dir` exists and is a directory. Never throws. */
export function isStorageDirectory(dir: string): boolean {
    return loadNativeStorageSnapshot().storageIsDirectory(dir);
}

/** Every repo data directory under `<dataDir>/repos`, sorted by repo id. */
export function listStorageRepoDirs(dataDir: string): StorageRepoDir[] {
    return loadNativeStorageSnapshot().storageListRepoDirs(dataDir);
}

/** Existing `<repoDir>/<filename>` paths across every repo directory. */
export function listStorageRepoFiles(dataDir: string, filename: string): string[] {
    return loadNativeStorageSnapshot().storageListRepoFiles(dataDir, filename);
}

/** Sorted `*.images.json` blob file paths under `<dataDir>/blobs`. */
export function listStorageBlobFiles(dataDir: string): string[] {
    return loadNativeStorageSnapshot().storageListBlobFiles(dataDir);
}

/** A repo's root path from its `queues.json`, or '' when unavailable. */
export function readStorageRepoRootPath(repoDir: string): string {
    return loadNativeStorageSnapshot().storageReadRepoRootPath(repoDir);
}

/** System configuration a wipe keeps: `<dataDir>/config.yaml` and `<dataDir>/skills`, those that exist. */
export function listStoragePreservedFiles(dataDir: string): string[] {
    return loadNativeStorageSnapshot().storagePreservedFiles(dataDir);
}

/** Queue snapshots of every repo's `queues.json`; corrupt files become warnings. */
export function collectQueueSnapshots<T = unknown>(dataDir: string): StorageSnapshotCollection<T> {
    return collection<T>(loadNativeStorageSnapshot().storageCollectQueues(dataDir));
}

/** `{ taskId, images }` of every `<dataDir>/blobs/*.images.json`; corrupt files become warnings. */
export function collectImageBlobSnapshots<T = unknown>(dataDir: string): StorageSnapshotCollection<T> {
    return collection<T>(loadNativeStorageSnapshot().storageCollectBlobs(dataDir));
}

/**
 * Write queue snapshots as `<dataDir>/repos/<repoId>/queues.json`. Replace
 * overwrites each file; merge adds the tasks whose ids the file lacks and
 * keeps a paused queue paused.
 */
export function restoreQueueSnapshots(dataDir: string, snapshots: readonly unknown[], mode: StorageRestoreMode): StorageSnapshotRestore {
    return restoreResult(loadNativeStorageSnapshot().storageWriteQueues(
        dataDir, JSON.stringify(snapshots), mode, new Date().toISOString()));
}

/** Write image blob entries as `<dataDir>/blobs/<taskId>.images.json`; merge skips existing files. */
export function restoreImageBlobSnapshots(dataDir: string, entries: readonly unknown[], mode: StorageRestoreMode): StorageSnapshotRestore {
    return restoreResult(loadNativeStorageSnapshot().storageWriteBlobs(dataDir, JSON.stringify(entries), mode));
}

/** Unlink each file; one `<prefix><path>: <message>` per failure. */
export function deleteStorageFiles(files: readonly string[], prefix: string): string[] {
    return loadNativeStorageSnapshot().storageDeleteFiles([...files], prefix);
}

/** Unlink each file, a missing file not failing; one `<prefix><message>` per failure. */
export function deleteStorageFilesIfPresent(files: readonly string[], prefix: string): string[] {
    return loadNativeStorageSnapshot().storageDeleteFilesMissingOk([...files], prefix);
}

/** Remove each directory recursively; one `<prefix><path>: <message>` per failure. */
export function deleteStorageDirectories(dirs: readonly string[], prefix: string): string[] {
    return loadNativeStorageSnapshot().storageDeleteDirectories([...dirs], prefix);
}

/** Unlink one file: Node's error message when it fails, else `undefined`. */
export function deleteStorageFile(file: string): string | undefined {
    return loadNativeStorageSnapshot().storageDeleteFile(file) ?? undefined;
}

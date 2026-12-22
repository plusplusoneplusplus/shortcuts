/**
 * Shared filesystem helpers for storage snapshot domains.
 *
 * The data-dir layout (repo directories, per-repo files, blob files) and the
 * file deletions live in coc-native's storage snapshot capability; this
 * module keeps the guarded JSON read and message formatting the preferences
 * domain and the schedule repository use.
 */

import * as fs from 'fs';
import {
    isStorageDirectory,
    listStorageBlobFiles,
    listStorageRepoDirs,
    listStorageRepoFiles,
    readStorageRepoRootPath,
    type StorageRepoDir,
} from '@plusplusoneplusplus/coc-native';
import { getErrorMessage } from '../../shared/fs-utils';

export { getErrorMessage };

/** A per-repo data directory under `<dataDir>/repos/<repoId>`. */
export type RepoDir = StorageRepoDir;

/** Result of a guarded JSON read: either the parsed value or the thrown error. */
export type JsonReadResult<T> = { ok: true; value: T } | { ok: false; error: unknown };

/** True when `dir` exists and is a directory. Never throws. */
export const isDirectory: (dir: string) => boolean = isStorageDirectory;

/** True when `value` is a non-array object. */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Parse a JSON file, capturing parse/read errors instead of throwing. */
export function readJsonFile<T>(filePath: string): JsonReadResult<T> {
    try {
        return { ok: true, value: JSON.parse(fs.readFileSync(filePath, 'utf-8')) as T };
    } catch (error) {
        return { ok: false, error };
    }
}

/** List every repo data directory under `<dataDir>/repos`, sorted by repo id. */
export const listRepoDirs: (dataDir: string) => RepoDir[] = listStorageRepoDirs;

/** Existing `<repoDir>/<filename>` paths across every repo directory. */
export const listRepoFiles: (dataDir: string, filename: string) => string[] = listStorageRepoFiles;

/** Sorted `*.images.json` blob file paths under `<dataDir>/blobs`. */
export const listBlobFiles: (dataDir: string) => string[] = listStorageBlobFiles;

/** Read a repo's root path from its `queues.json`, or '' when unavailable. */
export const readRepoRootPathFromQueueFile: (repoDir: string) => string = readStorageRepoRootPath;

/** A uniform "skipped corrupt file" warning string. */
export function skippedWarning(label: string, filePath: string, err: unknown): string {
    return `Skipped ${label} ${filePath}: ${getErrorMessage(err)}`;
}

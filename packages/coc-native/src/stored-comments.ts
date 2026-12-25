/**
 * The task file and diff comments Node's agent tools read and change, in the
 * shared `documents` table (`rust/core/src/comments/stored.rs`). coc-server
 * answers everything else about comments itself. There is no JavaScript
 * fallback.
 */

import * as crypto from 'crypto';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { observed } from './observe';
import { type NativeDatabase, nativeDatabaseHandle, withSqliteError } from './sqlite';

const FUNCTIONS = [
    'isValidWorkspaceId', 'diffCommentKey', 'NativeStoredCommentsHandle',
] as const;

export type NativeStoredCommentsAddon = Pick<typeof Bindings, (typeof FUNCTIONS)[number]>;

/** Load the stored comments capability, or throw a {@link NativeAddonLoadError}. */
export function loadNativeStoredComments(): NativeStoredCommentsAddon {
    const addon = loadNativeAddon() as Partial<NativeStoredCommentsAddon> | null;
    if (FUNCTIONS.every(name => typeof addon?.[name] === 'function')) return addon as NativeStoredCommentsAddon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the stored comments capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Whether a workspace id is letters, digits, `-` and `_` only, so it is safe in a path. */
export function isValidWorkspaceId(id: string): boolean {
    return loadNativeStoredComments().isValidWorkspaceId(id);
}

/** The diff a comment is on. */
export interface DiffCommentTarget {
    repositoryId: string;
    oldRef: string;
    newRef: string;
    filePath: string;
}

/**
 * The key a diff's comments are stored under: SHA-256 of
 * `repositoryId + oldRef + newRef + filePath`, or of
 * `repositoryId + filePath + 'working-tree'` for a working-tree diff.
 */
export function hashDiffContext(diff: DiffCommentTarget): string {
    return loadNativeStoredComments().diffCommentKey(diff.repositoryId, diff.oldRef, diff.newRef, diff.filePath);
}

/**
 * One kind's comments, a record per target in the `documents` table. The key
 * is the task path for `task`, {@link hashDiffContext} for `diff`.
 */
export class StoredCommentStore<C extends { id: string }> {
    private readonly handle: Bindings.NativeStoredCommentsHandle;

    constructor(database: NativeDatabase, kind: 'task' | 'diff') {
        const { NativeStoredCommentsHandle } = loadNativeStoredComments();
        this.handle = observed(
            withSqliteError(() => new NativeStoredCommentsHandle(nativeDatabaseHandle(database), kind === 'diff')),
            'storedComments',
        );
    }

    read(wsId: string, key: string): C[] {
        return JSON.parse(withSqliteError(() => this.handle.read(wsId, key)));
    }

    /** Add a comment. A diff comment goes to the diff its `context` names, whatever `key` is. */
    add(wsId: string, key: string, fields: object): C {
        return JSON.parse(withSqliteError(() => this.handle.add(wsId, key, JSON.stringify(fields), crypto.randomUUID(), new Date().toISOString())));
    }

    /** Merge fields into a comment and stamp it; null when it is gone. */
    update(wsId: string, key: string, id: string, updates: object): C | null {
        const updated = withSqliteError(() => this.handle.update(wsId, key, id, JSON.stringify(updates), new Date().toISOString()));
        return updated === null ? null : JSON.parse(updated);
    }
}

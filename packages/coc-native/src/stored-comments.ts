/**
 * Task file and diff comments, in Rust (`rust/core/src/comments/{stored,
 * ask_ai,relocate}.rs`). Was coc's `server/tasks/comments/*.ts`:
 *
 * - {@link StoredCommentStore}: one kind's comments in the shared `documents`
 *   table: requests, edits, counts, where a task comment's text went when its
 *   file changed, and what "Resolve with AI" sends;
 * - {@link buildCommentAskAIPrompt}: the Ask AI prompt of every kind;
 * - {@link prepareNoteResolve}: "Resolve with AI" on a note.
 *
 * Pinned by `rust/core/tests/fixtures/task_comments/golden.json`. There is
 * no JavaScript fallback.
 */

import * as crypto from 'crypto';
import type { CommentErrorResult, CommentMutation, CommentMutationResult, CommentResolutionRun } from './comments';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { observed } from './observe';
import { type NativeDatabase, nativeDatabaseHandle, withSqliteError } from './sqlite';

const FUNCTIONS = [
    'isValidWorkspaceId', 'isValidDiffCommentKey', 'diffCommentKey', 'commentAskAiPromptJson', 'prepareNoteResolveJson',
    'NativeStoredCommentsHandle',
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

/** Whether `key` is a diff's comment key (64 lowercase hex digits). */
export function isValidDiffCommentKey(key: string): boolean {
    return loadNativeStoredComments().isValidDiffCommentKey(key);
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
 * The prompt of an Ask AI request about a comment: `commandId` (`clarify`,
 * `go-deeper`, `custom`) with `customQuestion` and, for a document,
 * `documentContext`; otherwise `customQuestion` or `question`.
 */
export function buildCommentAskAIPrompt(subject: 'document' | 'diff', comment: object, body: object): string {
    return loadNativeStoredComments().commentAskAiPromptJson(subject === 'diff', JSON.stringify(comment), JSON.stringify(body));
}

/** What "Resolve with AI" on a note with these comments sends for a request body. */
export function prepareNoteResolve(wsId: string, notePath: string, comments: readonly object[], body: unknown): PreparedCommentResolve | CommentErrorResult {
    return JSON.parse(loadNativeStoredComments().prepareNoteResolveJson(wsId, notePath, JSON.stringify(comments), JSON.stringify(body ?? {})));
}

/** Which diff comments a count takes; an empty `statuses` takes all. */
export interface StoredCommentFilter {
    oldRef?: string;
    newRef?: string;
    statuses?: string[];
}

/** What "Resolve with AI" sends, without the workspace. */
export interface PreparedCommentResolve {
    run: Omit<CommentResolutionRun, 'workspaceId' | 'rootPath'>;
    /** How many comments the chat was given. */
    total: number;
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

    /** Replace every comment on a target. */
    write(wsId: string, key: string, comments: readonly C[]): void {
        withSqliteError(() => this.handle.write(wsId, key, JSON.stringify(comments)));
    }

    /** Add a comment. A diff comment goes to the diff its `context` names, whatever `key` is. */
    add(wsId: string, key: string, fields: object): C {
        return JSON.parse(withSqliteError(() => this.handle.add(wsId, key, JSON.stringify(fields), crypto.randomUUID(), new Date().toISOString())));
    }

    /** Create a comment from a request body, checked; answers with its key. */
    create(wsId: string, key: string | undefined, body: unknown): { comment: C; key: string } | CommentErrorResult {
        return JSON.parse(withSqliteError(() => this.handle.create(wsId, key, JSON.stringify(body ?? {}), crypto.randomUUID(), new Date().toISOString())));
    }

    /** Merge fields into a comment and stamp it; null when it is gone. */
    update(wsId: string, key: string, id: string, updates: object): C | null {
        const updated = withSqliteError(() => this.handle.update(wsId, key, id, JSON.stringify(updates), new Date().toISOString()));
        return updated === null ? null : JSON.parse(updated);
    }

    /** `mutateComments` on one stored comment, as one step: coc-server can write the same database. */
    mutate(wsId: string, key: string, id: string, mutation: CommentMutation): Omit<CommentMutationResult<C>, 'comments' | 'index'> | CommentErrorResult {
        return JSON.parse(withSqliteError(() => this.handle.mutate(wsId, key, id, JSON.stringify(mutation), new Date().toISOString())));
    }

    /** Every comment on a task file that now holds `content`; those whose text moved are stored where it is now. */
    relocated(wsId: string, key: string, content: string): C[] {
        return JSON.parse(withSqliteError(() => this.handle.relocated(wsId, key, content)));
    }

    /** Every comment in the workspace, narrowed to a diff range; `oldRef` counts only with `newRef`. */
    listAll(wsId: string, oldRef?: string, newRef?: string): C[] {
        return JSON.parse(withSqliteError(() => this.handle.listAll(wsId, oldRef, newRef)));
    }

    /** Comments per task path or diff key, without the empty ones. Only diffs take the filter. */
    counts(wsId: string, filter: StoredCommentFilter = {}): Record<string, number> {
        return JSON.parse(withSqliteError(() => this.handle.counts(wsId, filter.oldRef, filter.newRef, filter.statuses)));
    }

    /** Diff comments per commit (the diff's `newRef`), without the commits that have none. */
    totals(wsId: string, commits: string[], statuses?: string[]): Record<string, number> {
        return JSON.parse(withSqliteError(() => this.handle.totals(wsId, commits, statuses)));
    }

    /** What "Resolve with AI" sends for a request body. `absolutePath` is the task file's. */
    prepareResolve(wsId: string, key: string | undefined, body: unknown, absolutePath?: string): PreparedCommentResolve | CommentErrorResult {
        return JSON.parse(withSqliteError(() => this.handle.prepareResolve(wsId, key, absolutePath, JSON.stringify(body ?? {}))));
    }
}

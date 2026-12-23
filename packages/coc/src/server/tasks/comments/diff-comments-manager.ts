/**
 * Diff comments, stored by coc-native (`rust/core/src/comments/stored.rs`)
 * in the `diff-comments` collection of the SQLite `documents` table, one
 * record per diff ({@link hashDiffContext}).
 */

import { hashDiffContext, StoredCommentStore, type NativeDatabase, type StoredCommentFilter } from '@plusplusoneplusplus/coc-native';
import type { DiffComment, DiffCommentContext } from '@plusplusoneplusplus/coc-shared';

export { hashDiffContext };

export class DiffCommentsManager {
    readonly store: StoredCommentStore<DiffComment>;

    /** @param db Shared SQLite database (`ProcessStore.getDatabase()`). */
    constructor(db: NativeDatabase) {
        this.store = new StoredCommentStore(db, 'diff');
    }

    /** Storage key for a diff context; see {@link hashDiffContext}. */
    hashContext(ctx: DiffCommentContext): string {
        return hashDiffContext(ctx);
    }

    async getComments(wsId: string, key: string): Promise<DiffComment[]> {
        return this.store.read(wsId, key);
    }

    /** Replace every comment stored under `key`. An empty list removes the record. */
    async writeComments(wsId: string, key: string, comments: DiffComment[]): Promise<void> {
        this.store.write(wsId, key, comments);
    }

    /** Add a comment. One on a working-tree diff is `ephemeral`. */
    async addComment(
        wsId: string,
        ctx: DiffCommentContext,
        commentData: Omit<DiffComment, 'id' | 'createdAt' | 'updatedAt' | 'ephemeral'>,
    ): Promise<DiffComment> {
        return this.store.add(wsId, '', { ...commentData, context: ctx });
    }

    /** Update a comment and stamp it. Returns null if not found. */
    async updateComment(wsId: string, key: string, id: string, updates: Partial<Omit<DiffComment, 'id' | 'createdAt'>>): Promise<DiffComment | null> {
        return this.store.update(wsId, key, id, updates);
    }

    /** Comment count per storage key, without the ones that have none. */
    async getCommentCounts(wsId: string, filter?: StoredCommentFilter): Promise<Record<string, number>> {
        return this.store.counts(wsId, filter);
    }

    /** Comment count per commit (`context.newRef`), without the ones that have none. */
    async getCommentTotals(wsId: string, commitHashes: string[], options?: { statuses?: string[] }): Promise<Record<string, number>> {
        return this.store.totals(wsId, commitHashes, options?.statuses);
    }

    /** Every comment in a workspace, narrowed to a ref range. `oldRef` counts only with `newRef`. */
    async listAllComments(wsId: string, oldRef?: string, newRef?: string): Promise<DiffComment[]> {
        return this.store.listAll(wsId, oldRef, newRef);
    }
}

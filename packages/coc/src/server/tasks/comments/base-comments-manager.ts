/**
 * BaseCommentsManager — shared CRUD layer for task and diff comments.
 *
 * Comments are kept in the SQLite `documents` table, one record per storage
 * key (`{ comments: [...] }`), in a collection each subclass names.
 */

import * as crypto from 'crypto';
import type { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { DocumentCollection } from '../../storage/document-collection';

// ============================================================================
// Minimal base-type constraints
// ============================================================================

/** Minimal fields every comment must expose for base-class CRUD operations. */
export interface BaseComment {
    id: string;
    createdAt: string;
    updatedAt: string;
    replies?: BaseReply[];
}

/** Minimal fields every reply must expose. */
export interface BaseReply {
    id: string;
    author: string;
    text: string;
    createdAt: string;
    updatedAt?: string;
    isAI?: boolean;
}

// ============================================================================
// Shared validation
// ============================================================================

/**
 * Validate a workspace ID to prevent path-traversal attacks.
 * Permits only alphanumerics, hyphens, and underscores.
 *
 * Single source of truth — both TaskCommentsManager and
 * DiffCommentsManager import this instead of defining their own copy.
 */
export function isValidWorkspaceId(wsId: string): boolean {
    return /^[a-zA-Z0-9_-]+$/.test(wsId) && !wsId.includes('..');
}

// ============================================================================
// BaseCommentsManager
// ============================================================================

/** One stored record: every comment for one storage key. */
interface CommentsRecord<TComment> {
    comments: TComment[];
}

/**
 * Base class that provides storage-key-agnostic CRUD operations for comment
 * managers.
 *
 * @typeParam TComment - Concrete comment type (must extend BaseComment).
 * @typeParam TReply   - Concrete reply type (must extend BaseReply).
 */
export abstract class BaseCommentsManager<
    TComment extends BaseComment,
    TReply extends BaseReply = BaseReply,
> {
    private readonly records: DocumentCollection<CommentsRecord<TComment>>;

    /**
     * @param db         - Shared SQLite database (`ProcessStore.getDatabase()`).
     * @param collection - Documents collection.
     */
    protected constructor(db: NativeDatabase, collection: string) {
        this.records = new DocumentCollection(db, collection);
    }

    // ------------------------------------------------------------------
    // Storage
    // ------------------------------------------------------------------

    /** Comments stored under `key`, or undefined when there is no record. */
    protected readRecord(wsId: string, key: string): TComment[] | undefined {
        return this.records.get(wsId, key)?.comments;
    }

    /** Every `[key, comments]` record in the workspace. */
    protected listRecords(wsId: string): Array<[string, TComment[]]> {
        return this.records.listIds(wsId).map(key => [key, this.records.get(wsId, key)?.comments ?? []]);
    }

    /** Remove the record for `key`. */
    protected deleteRecord(wsId: string, key: string): void {
        this.records.delete(wsId, key);
    }

    // ------------------------------------------------------------------
    // CRUD — read
    // ------------------------------------------------------------------

    /** Read all comments for a given `key`. */
    async getComments(wsId: string, key: string): Promise<TComment[]> {
        return this.readRecord(wsId, key) ?? [];
    }

    /** Get a single comment by ID. Returns null if not found. */
    async getComment(wsId: string, key: string, id: string): Promise<TComment | null> {
        const comments = await this.getComments(wsId, key);
        return comments.find(c => c.id === id) ?? null;
    }

    // ------------------------------------------------------------------
    // CRUD — write
    // ------------------------------------------------------------------

    /** Replace every comment stored under `key`. An empty list removes the record. */
    async writeComments(wsId: string, key: string, comments: TComment[]): Promise<void> {
        if (comments.length === 0) this.records.delete(wsId, key);
        else this.records.put(wsId, key, { comments });
    }
    /**
     * Shared core logic for adding a new comment.
     * Generates a UUID and ISO timestamps, then writes atomically.
     *
     * Sub-classes call this from their own `addComment` method, which
     * may compute the storage key from a type-specific argument (e.g.
     * DiffCommentContext) and/or inject extra fields (e.g. `ephemeral`).
     */
    protected async addCommentCore(
        wsId: string,
        key: string,
        commentData: Omit<TComment, 'id' | 'createdAt' | 'updatedAt'>
    ): Promise<TComment> {
        const comments = await this.getComments(wsId, key);
        const now = new Date().toISOString();
        const newComment = {
            ...commentData,
            id: crypto.randomUUID(),
            createdAt: now,
            updatedAt: now,
        } as TComment;
        comments.push(newComment);
        await this.writeComments(wsId, key, comments);
        return newComment;
    }

    /** Update an existing comment. Returns null if not found. */
    async updateComment(
        wsId: string,
        key: string,
        id: string,
        updates: Partial<Omit<TComment, 'id' | 'createdAt'>>
    ): Promise<TComment | null> {
        const comments = await this.getComments(wsId, key);
        const index = comments.findIndex(c => c.id === id);
        if (index === -1) return null;
        comments[index] = {
            ...comments[index],
            ...updates,
            id: comments[index].id,
            createdAt: comments[index].createdAt,
            updatedAt: new Date().toISOString(),
        };
        await this.writeComments(wsId, key, comments);
        return comments[index];
    }

    /** Delete a comment. Returns false if not found. */
    async deleteComment(wsId: string, key: string, id: string): Promise<boolean> {
        const comments = await this.getComments(wsId, key);
        const filtered = comments.filter(c => c.id !== id);
        if (filtered.length === comments.length) return false;
        await this.writeComments(wsId, key, filtered);
        return true;
    }

    /** Add a reply to a comment. Returns null if the comment is not found. */
    async addReply(
        wsId: string,
        key: string,
        id: string,
        replyData: { author: string; text: string; isAI?: boolean }
    ): Promise<TReply | null> {
        const comments = await this.getComments(wsId, key);
        const index = comments.findIndex(c => c.id === id);
        if (index === -1) return null;

        const reply = {
            id: crypto.randomUUID(),
            author: replyData.author,
            text: replyData.text,
            createdAt: new Date().toISOString(),
            isAI: replyData.isAI,
        } as TReply;

        if (!comments[index].replies) {
            comments[index].replies = [];
        }
        (comments[index].replies as TReply[]).push(reply);
        comments[index].updatedAt = new Date().toISOString();
        await this.writeComments(wsId, key, comments);
        return reply;
    }
}

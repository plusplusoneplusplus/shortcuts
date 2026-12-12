/**
 * BaseCommentsManager — shared CRUD layer for task and diff comments.
 *
 * Comments are kept in the SQLite `documents` table, one record per storage
 * key (`{ comments: [...] }`), in a collection each subclass names. The first
 * time a workspace is touched, its legacy JSON folder
 * (`<dataDir>/repos/<wsId>/<dir>/<key>.json`) is imported in one transaction
 * and renamed to `<dir>.imported`, so the old files stay as a backup and are
 * never imported twice.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { getRepoDataPath } from '../../paths';
import { DocumentCollection } from '../../storage/document-collection';
import { getServerLogger } from '../../logging/server-logger';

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
    private readonly importedWorkspaces = new Set<string>();

    /**
     * @param db         - Shared SQLite database (`ProcessStore.getDatabase()`).
     * @param dataDir    - Root data directory (e.g. ~/.coc), for the legacy import.
     * @param collection - Documents collection, also the legacy folder name.
     */
    protected constructor(db: NativeDatabase, private readonly dataDir: string, collection: string) {
        this.records = new DocumentCollection(db, collection);
    }

    // ------------------------------------------------------------------
    // Storage
    // ------------------------------------------------------------------

    /** Import the workspace's legacy JSON folder once, then keep it as `<dir>.imported`. */
    private importLegacy(wsId: string): void {
        if (this.importedWorkspaces.has(wsId)) return;
        this.importedWorkspaces.add(wsId);
        const dir = getRepoDataPath(this.dataDir, wsId, this.records.collection);
        let entries: string[];
        try {
            entries = fs.readdirSync(dir).filter(name => name.endsWith('.json'));
        } catch {
            return;
        }
        const imported: Array<[string, TComment[]]> = [];
        for (const entry of entries) {
            try {
                const storage = JSON.parse(fs.readFileSync(path.join(dir, entry), 'utf8'));
                const comments = Array.isArray(storage?.comments) ? storage.comments as TComment[] : [];
                if (comments.length > 0) imported.push([entry.slice(0, -'.json'.length), comments]);
            } catch (error) {
                getServerLogger().warn({ err: error, collection: this.records.collection, wsId, entry },
                    '[comments] Skipping unreadable legacy comments file');
            }
        }
        this.records.transaction(() => {
            for (const [key, comments] of imported) {
                if (!this.records.get(wsId, key)) this.records.put(wsId, key, { comments });
            }
        });
        try {
            fs.renameSync(dir, `${dir}.imported`);
        } catch (error) {
            getServerLogger().warn({ err: error, collection: this.records.collection, wsId },
                '[comments] Could not rename the imported legacy comments folder');
        }
    }

    /** Comments stored under `key`, or undefined when there is no record. */
    protected readRecord(wsId: string, key: string): TComment[] | undefined {
        this.importLegacy(wsId);
        return this.records.get(wsId, key)?.comments;
    }

    /** Every `[key, comments]` record in the workspace. */
    protected listRecords(wsId: string): Array<[string, TComment[]]> {
        this.importLegacy(wsId);
        return this.records.listIds(wsId).map(key => [key, this.records.get(wsId, key)?.comments ?? []]);
    }

    /** Remove the record for `key`. */
    protected deleteRecord(wsId: string, key: string): void {
        this.importLegacy(wsId);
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
        this.importLegacy(wsId);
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

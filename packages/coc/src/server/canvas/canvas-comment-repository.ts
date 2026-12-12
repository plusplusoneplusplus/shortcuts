/**
 * Comments live in one `comments.json` array next to the record, so they move
 * and are deleted with it. Writes go through {@link write}, which the store
 * wraps in the per-canvas lock.
 *
 * Entries written before the shared comment model (`anchorText`/`body`, short
 * hex ids) are read in the shared shape (`selectedText`/`comment`, a UUID
 * derived from the old id so it stays stable until the next write saves it).
 * A malformed entry is dropped rather than handed to a caller that expects a
 * comment — an anchor or status of the wrong type would otherwise surface as a
 * broken comment card with no way to tell where it came from.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import { CanvasLayout, COMMENTS_FILE } from './canvas-layout';
import { StagedCommit } from './canvas-atomic-write';
import { reportCanvasCorruption } from './canvas-diagnostics';
import { isValidCanvasId, type CanvasComment } from './canvas-types';

const COMMENT_STATUSES = new Set(['open', 'sent', 'resolved']);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A stable UUID for a pre-shared-model comment id. */
function uuidFor(canvasId: string, legacyId: string): string {
    const h = crypto.createHash('sha256').update(`${canvasId}:${legacyId}`).digest('hex');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** The comment in the shared shape, or null when the entry is malformed. */
function toCanvasComment(canvasId: string, value: unknown): CanvasComment | null {
    if (!value || typeof value !== 'object') return null;
    const raw = value as Record<string, unknown>;
    const selectedText = raw.selectedText ?? raw.anchorText;
    const comment = raw.comment ?? raw.body;
    if (typeof raw.id !== 'string' || typeof selectedText !== 'string' || typeof comment !== 'string'
        || typeof raw.status !== 'string' || !COMMENT_STATUSES.has(raw.status)) {
        return null;
    }
    const { anchorText: _a, body: _b, ...rest } = raw;
    return {
        ...rest,
        id: UUID.test(raw.id) ? raw.id : uuidFor(canvasId, raw.id),
        selectedText,
        comment,
    } as CanvasComment;
}

export class CanvasCommentRepository {
    constructor(private readonly layout: CanvasLayout) {}

    /** Every well-formed comment on a canvas, in stored order. */
    read(workspaceId: string, canvasId: string): CanvasComment[] {
        if (!isValidCanvasId(canvasId)) return [];
        let parsed: unknown;
        try {
            parsed = JSON.parse(fs.readFileSync(this.layout.commentsPath(workspaceId, canvasId), 'utf-8'));
        } catch (error) {
            reportCanvasCorruption({ workspaceId, canvasId, role: 'comments', file: COMMENTS_FILE, error });
            return [];
        }
        if (!Array.isArray(parsed)) {
            reportCanvasCorruption({
                workspaceId,
                canvasId,
                role: 'comments',
                file: COMMENTS_FILE,
                error: new TypeError('comments.json is not an array'),
            });
            return [];
        }
        const comments = parsed.map(entry => toCanvasComment(canvasId, entry)).filter((c): c is CanvasComment => c !== null);
        if (comments.length !== parsed.length) {
            reportCanvasCorruption({
                workspaceId,
                canvasId,
                role: 'comments',
                file: COMMENTS_FILE,
                error: new TypeError('comments.json contains malformed entries'),
            });
        }
        return comments;
    }

    /** Replace every comment on a canvas. */
    write(workspaceId: string, canvasId: string, comments: CanvasComment[]): void {
        const staged = new StagedCommit();
        staged.stage(this.layout.commentsPath(workspaceId, canvasId), JSON.stringify(comments, null, 2));
        try {
            staged.commit();
        } catch (error) {
            staged.rollback();
            throw error;
        }
    }
}

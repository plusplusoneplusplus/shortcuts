/**
 * Artifact comments: the `artifact` kind of CommentService
 * (`server/comments/comment-ops.ts`). The target key is the record id of an
 * artifact or canvas; comments live in the record's `comments.json` (see
 * `CanvasCommentRepository`), so they move and are deleted with the record.
 *
 * A comment either quotes the text it is about (`selectedText`) or, with an
 * empty `selectedText`, is about the whole record.
 *
 * Artifact comments go to the AI through the chat that owns the record (the
 * artifact panel sends open comments as a follow-up and marks them `sent`;
 * the AI answers with `reply_artifact_comment`), so this kind has no Resolve
 * with AI chat of its own.
 */

import * as crypto from 'crypto';
import { CommentRequestError, type CommentKindHandler } from '../comments/comment-ops';
import { buildAIPrompt, buildEnrichedPrompt, DEFAULT_AI_COMMANDS } from '../tasks/comments/task-comments-ai';
import { CanvasStore } from './canvas-store';
import { isValidCanvasId, MAX_COMMENT_ANCHOR_LENGTH, MAX_COMMENT_BODY_LENGTH, type CanvasComment } from './canvas-types';

function isNonEmptyText(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

export function createArtifactCommentKind(dataDir: string, store: CanvasStore = new CanvasStore(dataDir)): CommentKindHandler<CanvasComment> {
    return {
        kind: 'artifact',
        isValidKey: isValidCanvasId,

        async read({ wsId, key }) {
            const comments = store.readComments(wsId, key);
            if (!comments) throw new CommentRequestError(404, 'Artifact not found');
            return comments;
        },

        async write({ wsId, key }, comments) {
            if (!store.updateComments(wsId, key, () => comments)) throw new CommentRequestError(404, 'Artifact not found');
        },

        async update({ wsId, key }, change) {
            if (!store.updateComments(wsId, key, change)) throw new CommentRequestError(404, 'Artifact not found');
        },

        async create(wsId, key, _query, body) {
            if (!key) return { error: 'Missing required query parameter: key' };
            if (body.selectedText !== undefined && typeof body.selectedText !== 'string') return { error: 'selectedText must be a string' };
            if (!isNonEmptyText(body.comment)) return { error: 'Missing required field: comment' };
            const now = new Date().toISOString();
            const comment: CanvasComment = {
                id: crypto.randomUUID(),
                selectedText: (body.selectedText ?? '').trim().slice(0, MAX_COMMENT_ANCHOR_LENGTH),
                comment: body.comment.trim().slice(0, MAX_COMMENT_BODY_LENGTH),
                status: 'open',
                createdAt: now,
                updatedAt: now,
            };
            if (!store.updateComments(wsId, key, existing => [...existing, comment])) return { error: 'Artifact not found', status: 404 };
            return { comment, key };
        },

        askAIPrompt(comment, body) {
            const command = body.commandId ? DEFAULT_AI_COMMANDS.find(c => c.id === body.commandId) : undefined;
            if (command) return buildEnrichedPrompt(command, comment, body.customQuestion, body.documentContext);
            return buildAIPrompt(comment, body.customQuestion || body.question);
        },

        async resolve() {
            return { error: 'Artifact comments are sent to their chat from the artifact panel' };
        },
    };
}

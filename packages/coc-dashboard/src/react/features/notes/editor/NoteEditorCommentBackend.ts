/**
 * NoteEditorCommentBackend — injectable comment-thread contract for NoteEditor.
 *
 * Decouples thread loading and anchor refresh from the notes-specific REST API
 * so the editor shell can be reused with either a notes backend or a no-op
 * backend (e.g. MarkdownReviewEditor).
 */

import { noteCommentsApi, type CommentThread } from '../noteCommentsApi';
import type { TextAnchor } from '@plusplusoneplusplus/tiptap-kit/text-anchor';

// ── Contract ────────────────────────────────────────────────────────────────

export interface NoteEditorCommentBackend {
    /** Load all comment threads for a given note. */
    loadThreads(workspaceId: string, notePath: string, root?: string): Promise<CommentThread[]>;
    /** Persist a thread's anchor after a save moved its text. */
    updateThreadAnchor(
        workspaceId: string,
        notePath: string,
        threadId: string,
        anchor: TextAnchor,
        root?: string,
    ): Promise<void>;
}

// ── Default (notes-backed) implementation ───────────────────────────────────

export const defaultCommentBackend: NoteEditorCommentBackend = {
    loadThreads(workspaceId, notePath, root) {
        return noteCommentsApi.list(workspaceId, notePath, root);
    },
    updateThreadAnchor(workspaceId, notePath, threadId, anchor, root) {
        return noteCommentsApi.updateAnchor(workspaceId, notePath, threadId, anchor, root);
    },
};

// ── No-op implementation ────────────────────────────────────────────────────

/**
 * A comment backend that does nothing. Use when the host component does not
 * support Tiptap comment marks (e.g. a plain markdown preview).
 */
export const noopCommentBackend: NoteEditorCommentBackend = {
    async loadThreads() {
        return [];
    },
    async updateThreadAnchor() {
        // intentionally empty
    },
};

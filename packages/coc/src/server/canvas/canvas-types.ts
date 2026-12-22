/**
 * The shapes coc's canvas code speaks: descriptors, records, edits, version
 * snapshots and comments, typed with coc-shared's record vocabulary. The
 * store itself (and the id rules and limits re-exported here) is coc-native's.
 */

import type { CanvasCommentStatus, CanvasEditor, CanvasType } from '@plusplusoneplusplus/coc-shared/coc';
import {
    ARTIFACT_CANVAS_TYPES as NATIVE_ARTIFACT_CANVAS_TYPES,
    CANVAS_TYPES as NATIVE_CANVAS_TYPES,
} from '@plusplusoneplusplus/coc-native';

// The rules and limits live in coc-native with the store.
export {
    IMAGE_ARTIFACT_MIME_TYPES,
    MAX_ARTIFACT_FILE_BYTES,
    MAX_CANVAS_VERSIONS,
    MAX_IMAGE_VERSIONS,
    MAX_COMMENT_ANCHOR_LENGTH,
    MAX_COMMENT_BODY_LENGTH,
    isValidCanvasId,
    normalizeCanvasLanguage,
    generateCanvasId,
} from '@plusplusoneplusplus/coc-native';

// The record vocabulary the dashboard shares (coc-shared contracts).
export type { CanvasCommentStatus, CanvasEditor, CanvasType };

/** One stored revision of a record, without its content. */
export interface CanvasVersionMeta {
    revision: number;
    title: string;
    editor: CanvasEditor;
    updatedAt: string;
}

/** One stored revision of a record. */
export interface CanvasVersion extends CanvasVersionMeta {
    content: string;
}

export const CANVAS_TYPES: readonly CanvasType[] = NATIVE_CANVAS_TYPES;

/**
 * Static types: their content renders the same every time and runs no code,
 * so they are Artifacts and are stored under `artifacts/`. The rest (Kusto,
 * extension runtimes) stay Canvas records under `canvases/`.
 */
export const ARTIFACT_CANVAS_TYPES: readonly CanvasType[] = NATIVE_ARTIFACT_CANVAS_TYPES;

export function isArtifactCanvasType(type: unknown): boolean {
    return ARTIFACT_CANVAS_TYPES.includes(type as CanvasType);
}

export interface CanvasDescriptor {
    id: string;
    workspaceId: string;
    title: string;
    /** Document, query, diagram, or extension runtime identity. */
    type: CanvasType;
    /** Language hint for code canvases (e.g. "typescript", "python"). */
    language?: string;
    /** Image artifacts only: the image type of the base64 content. */
    mimeType?: string;
    /**
     * Optional semantic role declared by the author (e.g. "plan", "goal",
     * "notes"). Set at creation; lets the system route the canvas into a
     * matching workflow (e.g. a "plan" canvas surfaces the Implement card).
     */
    purpose?: string;
    /** Monotonic revision counter, incremented on every content/title change. */
    revision: number;
    createdAt: string;
    updatedAt: string;
    /**
     * Strictly-monotonic per-store ordering counter, bumped on every
     * create/update. Breaks `updatedAt` ties in `listCanvases` so the most
     * recently touched canvas sorts first even when several writes land in the
     * same millisecond. Optional: descriptors written before this field existed
     * fall back to `updatedAt` ordering.
     */
    seq?: number;
    /** Process that created the canvas (links the canvas to a chat). */
    processId?: string;
    lastEditor: CanvasEditor;
}

export interface CanvasRecord extends CanvasDescriptor {
    content: string;
}

export interface CanvasEdit {
    /** Exact text to replace. Must appear exactly once in the artifact. */
    oldText: string;
    newText: string;
}

export interface CreateCanvasInput {
    /** Internal preallocated identity for recoverable publication. */
    id?: string;
    workspaceId: string;
    title: string;
    content: string;
    type?: CanvasType;
    language?: string;
    /** Image artifacts only: one of `IMAGE_ARTIFACT_MIME_TYPES`. */
    mimeType?: string;
    /** Optional semantic role for the canvas (e.g. "plan", "goal", "notes"). */
    purpose?: string;
    processId?: string;
    editor?: CanvasEditor;
}

export interface UpdateCanvasInput {
    /** Full content replacement. Mutually exclusive with `edits`. */
    content?: string;
    /** Targeted exact-match replacements, applied in order. */
    edits?: CanvasEdit[];
    /** When set, the update fails with a conflict if the stored revision differs. */
    expectedRevision?: number;
    title?: string;
    editor: CanvasEditor;
}

export type CanvasUpdateResult =
    | { ok: true; canvas: CanvasRecord }
    | { ok: false; reason: 'not-found' }
    | { ok: false; reason: 'revision-conflict'; currentRevision: number }
    | { ok: false; reason: 'edit-mismatch'; error: string };

/**
 * A comment on a canvas or artifact record (`kind=artifact` on
 * CommentService), stored in the record's `comments.json`.
 */
export interface CanvasComment {
    id: string;
    /** Excerpt of the record text the comment is anchored to. */
    selectedText: string;
    comment: string;
    status: CanvasCommentStatus;
    aiResponse?: string;
    replies?: Array<{ id: string; author: string; text: string; createdAt: string; updatedAt?: string; isAI?: boolean }>;
    createdAt: string;
    updatedAt: string;
}

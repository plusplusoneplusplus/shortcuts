/**
 * The shapes every canvas persistence service speaks: descriptors, records,
 * edits, version snapshots, extension documents, and comments. Kept free of
 * `fs` so the repositories, the sandbox, and the store facade can all import
 * them without a cycle.
 */

import * as crypto from 'crypto';
import type { CanvasCommentStatus, CanvasEditor, CanvasType } from '@plusplusoneplusplus/coc-shared/coc';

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

export const CANVAS_TYPES: readonly CanvasType[] = ['markdown', 'code', 'excalidraw', 'html', 'image', 'kusto', 'copilot-extension'];

/**
 * Static types: their content renders the same every time and runs no code,
 * so they are Artifacts and are stored under `artifacts/`. The rest (Kusto,
 * extension runtimes) stay Canvas records under `canvases/`.
 */
export const ARTIFACT_CANVAS_TYPES: readonly CanvasType[] = ['markdown', 'code', 'excalidraw', 'html', 'image'];

/**
 * Image artifacts keep their bytes base64-encoded in the content file, so the
 * versioned record machinery stays one code path. `mimeType` says how to
 * decode them; these are the only accepted types.
 */
export const IMAGE_ARTIFACT_MIME_TYPES: Readonly<Record<string, string>> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
};

/** Largest file `save_artifact_file` accepts, before base64 encoding. */
export const MAX_ARTIFACT_FILE_BYTES = 10 * 1024 * 1024;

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

/** Number of most recent version snapshots kept per canvas. */
export const MAX_CANVAS_VERSIONS = 50;

/** Image snapshots are whole files, so fewer are kept. */
export const MAX_IMAGE_VERSIONS = 10;

export const MAX_COMMENT_ANCHOR_LENGTH = 500;
export const MAX_COMMENT_BODY_LENGTH = 4000;

const LANGUAGE_PATTERN = /^[a-z0-9+#.-]{1,32}$/;

/** Normalize a language hint; returns undefined when missing or unusable. */
export function normalizeCanvasLanguage(raw: string | undefined): string | undefined {
    if (typeof raw !== 'string') return undefined;
    const language = raw.trim().toLowerCase();
    return LANGUAGE_PATTERN.test(language) ? language : undefined;
}

const CANVAS_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,127}$/;

export function isValidCanvasId(id: string): boolean {
    return typeof id === 'string' && CANVAS_ID_PATTERN.test(id) && !id.includes('..');
}

/** Derive a filesystem-safe canvas id from a title plus a random suffix. */
export function generateCanvasId(title: string): string {
    const slug = title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48);
    const suffix = crypto.randomBytes(3).toString('hex');
    return slug ? `${slug}-${suffix}` : `canvas-${suffix}`;
}

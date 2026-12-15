/**
 * Server-side helpers for decoding uploaded file attachments (base64 data URLs)
 * into stored files and producing SDK Attachment objects.
 * Handles images, text files, and binary files.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { Attachment } from '@plusplusoneplusplus/coc-agent-sdk';
import { parseDataUrl, isImageDataUrl, saveImagesToTempFiles, MAX_IMAGE_BYTES } from './image-utils';
import { getFileCategory } from './file-category';

/** Wire format for file attachments from the client */
export interface AttachmentPayload {
    name: string;
    mimeType: string;
    size: number;
    dataUrl: string;
}

/** Metadata stored alongside a conversation turn for display */
export interface FileAttachmentMeta {
    name: string;
    mimeType: string;
    size: number;
    category: 'image' | 'text' | 'binary';
}

// ── Category detection ─────────────────────────────────────────────────
// The extension/MIME table lives in `file-category.ts` — the canvas files
// bridge classifies files off disk with the same one.

const getCategory = getFileCategory;

/**
 * Parse a generic base64 data URL into its components.
 * Unlike parseDataUrl (image-only), this handles any MIME type.
 */
export function parseGenericDataUrl(
    dataUrl: string,
): { mimeType: string; buffer: Buffer } | null {
    const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/s);
    if (!match) return null;
    try {
        const buffer = Buffer.from(match[2], 'base64');
        return { mimeType: match[1], buffer };
    } catch {
        return null;
    }
}

/**
 * Max attachment size server-side (10 MB). Re-exported from the shared
 * {@link MAX_IMAGE_BYTES} so the limit is defined exactly once and the boundary
 * is referenceable by name (e.g. from tests) instead of being a magic number.
 */
export const MAX_ATTACHMENT_SIZE = MAX_IMAGE_BYTES;
/** Max number of attachments per message */
export const MAX_ATTACHMENTS = 10;

/**
 * Minimum character count before text attachment content is externalized
 * to a file-path reference instead of being inlined in the prompt.
 */
export const TEXT_EXTERNALIZE_THRESHOLD = 200;

/**
 * Validate and extract attachment payloads from a request body.
 * Returns validated payloads (capped at MAX_ATTACHMENTS) and extracted metadata.
 */
export function validateAttachments(
    rawAttachments: unknown[],
): { payloads: AttachmentPayload[]; meta: FileAttachmentMeta[] } {
    const payloads: AttachmentPayload[] = [];
    const meta: FileAttachmentMeta[] = [];

    for (const raw of rawAttachments.slice(0, MAX_ATTACHMENTS)) {
        if (!raw || typeof raw !== 'object') continue;
        const a = raw as Record<string, unknown>;
        if (typeof a.name !== 'string' || typeof a.dataUrl !== 'string') continue;
        if (typeof a.size !== 'number' || a.size > MAX_ATTACHMENT_SIZE) continue;

        const mimeType = typeof a.mimeType === 'string' ? a.mimeType : 'application/octet-stream';
        const category = getCategory(mimeType, a.name);

        payloads.push({
            name: a.name,
            mimeType,
            size: a.size,
            dataUrl: a.dataUrl,
        });
        meta.push({ name: a.name, mimeType, size: a.size, category });
    }

    return { payloads, meta };
}

/**
 * Save attachment payloads to temp files and return SDK Attachment objects.
 * Images are saved and returned as file attachments.
 * Text files are saved and their content is returned for prompt injection.
 * Binary files are saved and returned as file attachments.
 */
export function saveAttachmentsToTempFiles(
    payloads: AttachmentPayload[],
    tempDir: string,
): { attachments: Attachment[]; textContents: AttachedTextFile[]; binaryFiles: AttachedBinaryFile[] } {
    const attachments: Attachment[] = [];
    const textContents: AttachedTextFile[] = [];
    const binaryFiles: AttachedBinaryFile[] = [];

    fs.mkdirSync(tempDir, { recursive: true });

    for (let i = 0; i < payloads.length; i++) {
        const payload = payloads[i];
        const category = getCategory(payload.mimeType, payload.name);

        // For images, try the existing image parser first
        if (category === 'image') {
            const parsed = parseDataUrl(payload.dataUrl);
            if (parsed) {
                // Decoded-byte enforcement: the client-reported `size` is not
                // trusted, so drop images whose actual decoded bytes exceed the
                // limit before writing them to disk or producing an SDK attachment.
                if (parsed.buffer.length > MAX_ATTACHMENT_SIZE) continue;
                const sanitizedName = sanitizeFileName(payload.name);
                const baseName = sanitizedName.trim().length > 0 ? sanitizedName : `image-${i}`;
                // Force the on-disk extension to match the decoded image MIME type.
                // Downstream providers that detect images by extension (Claude,
                // Codex) would otherwise silently drop an image whose client name
                // lacks a valid image extension (e.g. a pasted "screenshot" with no
                // suffix). The user-facing display name keeps the original name.
                const safeName = withImageExtension(baseName, parsed.extension);
                const filePath = path.join(tempDir, safeName);
                fs.writeFileSync(filePath, parsed.buffer);
                attachments.push({
                    type: 'file',
                    path: filePath,
                    displayName: getAttachmentDisplayName(payload.name, filePath),
                });
                continue;
            }
        }

        const parsed = parseGenericDataUrl(payload.dataUrl);
        if (!parsed) continue;
        // Decoded-byte enforcement (same rationale as the image path above):
        // drop any payload whose decoded bytes exceed the limit, regardless of
        // the client-reported `size`, before it is written to disk.
        if (parsed.buffer.length > MAX_ATTACHMENT_SIZE) continue;

        const sanitizedName = sanitizeFileName(payload.name);
        const safeName = sanitizedName.trim().length > 0 ? sanitizedName : `file-${i}`;
        const filePath = path.join(tempDir, safeName);
        fs.writeFileSync(filePath, parsed.buffer);

        if (category === 'text') {
            const content = parsed.buffer.toString('utf-8');
            textContents.push({ name: payload.name, content, filePath, mimeType: payload.mimeType, size: parsed.buffer.length });
        } else {
            binaryFiles.push({ name: payload.name, filePath, mimeType: payload.mimeType, size: parsed.buffer.length });
        }

        attachments.push({
            type: 'file',
            path: filePath,
            displayName: getAttachmentDisplayName(payload.name, filePath),
        });
    }

    return { attachments, textContents, binaryFiles };
}

/** A text file sent with a message: its content goes into the prompt. */
export interface AttachedTextFile { name: string; content: string; filePath?: string; mimeType?: string; size?: number }
/** A non-text, non-image file sent with a message: the prompt names its path. */
export interface AttachedBinaryFile { name: string; filePath: string; mimeType: string; size: number }

/** Escape a value for an `<attached_file>` attribute. */
const attr = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function openTag(name: string, filePath: string | undefined, mimeType: string | undefined, size: number | undefined): string {
    return `<attached_file name="${attr(name)}"`
        + (filePath ? ` path="${attr(filePath)}"` : '')
        + (mimeType ? ` type="${attr(mimeType)}"` : '')
        + (size !== undefined ? ` size="${size}"` : '')
        + '>';
}

/**
 * Build prompt context for file attachments, one `<attached_file>` block per
 * file (name, path, type and size as attributes; the stored user turn keeps
 * them, so reads list every file the message carried).
 * Small text (≤ TEXT_EXTERNALIZE_THRESHOLD) is inlined in the prompt.
 * Large text (> TEXT_EXTERNALIZE_THRESHOLD) is referenced by file path
 * so the AI can read the file on demand without bloating the context.
 * Other files (PDFs, archives...) are referenced by path.
 */
export function buildTextAttachmentContext(
    textContents: AttachedTextFile[],
    binaryFiles: AttachedBinaryFile[] = [],
): string {
    if (textContents.length === 0 && binaryFiles.length === 0) return '';

    const sections = textContents.map(({ name, content, filePath, mimeType, size }) => {
        if (content.length > TEXT_EXTERNALIZE_THRESHOLD && filePath) {
            return [
                openTag(name, filePath, mimeType, size),
                `This file contains approximately ${content.length} characters.`,
                `Read it at the path above to examine its contents.`,
                `</attached_file>`,
            ].join('\n');
        }
        const truncated = content.length > 50_000
            ? content.slice(0, 50_000) + '\n... (truncated)'
            : content;
        return `${openTag(name, undefined, mimeType, size)}\n${truncated}\n</attached_file>`;
    });
    for (const file of binaryFiles) {
        sections.push([
            openTag(file.name, file.filePath, file.mimeType, file.size),
            `A ${file.mimeType} file of ${file.size} bytes. Read it at the path above if you need its contents.`,
            `</attached_file>`,
        ].join('\n'));
    }

    return '\n\n' + sections.join('\n\n');
}

/** Sanitize a filename to prevent path traversal */
function sanitizeFileName(name: string): string {
    return name
        .replace(/[/\\]/g, '_')
        .replace(/\.\./g, '_')
        .replace(/[<>:"|?*]/g, '_')
        .slice(0, 200);
}

/** Image extensions that are equivalent and must not be rewritten into each other. */
const JPEG_EXTENSIONS = new Set(['jpg', 'jpeg']);

/**
 * Ensure an image's on-disk filename carries the extension that matches its
 * decoded MIME type. Downstream providers (Claude, Codex) detect images by file
 * extension, so a client-supplied name with a wrong or missing extension would
 * be silently dropped. A wrong/missing extension is replaced; an already-correct
 * one (or a jpg/jpeg equivalent) is preserved. Only the on-disk path is changed —
 * the display name shown to the user keeps the original filename.
 */
function withImageExtension(name: string, mimeExtension: string): string {
    const ext = mimeExtension.toLowerCase();
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const current = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
    if (current === ext) return name;
    if (JPEG_EXTENSIONS.has(current) && JPEG_EXTENSIONS.has(ext)) return name;
    return `${stem}.${ext}`;
}

function getAttachmentDisplayName(name: string, filePath: string): string {
    return name.trim().length > 0 ? name : path.basename(filePath);
}

export function hasAttachments(body: Record<string, unknown>): boolean {
    return Array.isArray(body.attachments) && body.attachments.length > 0;
}

/**
 * Check whether `value` looks like a wire-format AttachmentPayload[] (with `dataUrl`),
 * as opposed to an already-decoded SDK Attachment[] (with `type: 'file'` + `path`).
 *
 * Used by the enqueue path to detect when the client is sending a brand-new chat
 * with raw data-URL attachments that still need to be decoded server-side.
 */
export function isWireAttachmentArray(value: unknown): value is AttachmentPayload[] {
    if (!Array.isArray(value) || value.length === 0) return false;
    return value.every(
        (a) =>
            !!a
            && typeof a === 'object'
            && typeof (a as Record<string, unknown>).dataUrl === 'string',
    );
}

/**
 * Extract both legacy images and new attachments from a request body.
 * Returns a unified set of SDK Attachment objects and text content for prompt injection.
 * Handles backward compatibility: if only `images` is provided, falls back to image handling.
 */
export function processMessageAttachments(
    body: Record<string, unknown>,
    tempDir: string,
): {
    sdkAttachments: Attachment[];
    textContext: string;
    imageTempDir: string;
    validatedImages: string[] | undefined;
    fileAttachmentMeta: FileAttachmentMeta[] | undefined;
} {
    let sdkAttachments: Attachment[] = [];
    let textContext = '';
    let validatedImages: string[] | undefined;
    let fileAttachmentMeta: FileAttachmentMeta[] | undefined;

    // Process new-style attachments
    if (hasAttachments(body)) {
        const { payloads, meta } = validateAttachments(body.attachments as unknown[]);
        if (payloads.length > 0) {
            fs.mkdirSync(tempDir, { recursive: true });
            const result = saveAttachmentsToTempFiles(payloads, tempDir);
            sdkAttachments = result.attachments;
            textContext = buildTextAttachmentContext(result.textContents, result.binaryFiles);
            fileAttachmentMeta = meta;

            // Extract image data URLs for backward-compatible persistence
            validatedImages = payloads
                .filter(p => isImageDataUrl(p.dataUrl))
                .map(p => p.dataUrl)
                .slice(0, MAX_ATTACHMENTS);
            if (validatedImages.length === 0) validatedImages = undefined;
        }
    }

    // Also process legacy images field (if no new-style image attachments)
    if (!validatedImages && Array.isArray(body.images) && body.images.length > 0) {
        const filtered = (body.images as unknown[])
            .filter((img: unknown): img is string => typeof img === 'string' && isImageDataUrl(img as string))
            .slice(0, MAX_ATTACHMENTS);
        if (filtered.length > 0) {
            validatedImages = filtered;
        }

        // Save legacy images to temp files as SDK attachments if we don't already have them
        if (sdkAttachments.length === 0) {
            const validImgs = (body.images as unknown[])
                .filter((img: unknown) => typeof img === 'string')
                .slice(0, 10) as string[];
            if (validImgs.length > 0) {
                const result = saveImagesToTempFiles(validImgs);
                sdkAttachments = result.attachments;
                // Note: tempDir from saveImagesToTempFiles is different; caller handles cleanup
            }
        }
    }

    return {
        sdkAttachments,
        textContext,
        imageTempDir: tempDir,
        validatedImages,
        fileAttachmentMeta,
    };
}

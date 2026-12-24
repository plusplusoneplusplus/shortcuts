/**
 * The files and images sent with a chat message, natively
 * (`rust/core/src/attachments.rs`): checked, decoded from their data URLs into
 * a temp folder, and described for the prompt.
 */

import * as os from 'node:os';
import type { FileCategory } from './file-category';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

/** The exact addon slice this capability requires. */
export interface NativeAttachmentsAddon {
    acceptAttachments: typeof Bindings.acceptAttachments;
    decodeDataUrl: typeof Bindings.decodeDataUrl;
    describeAttachments: typeof Bindings.describeAttachments;
    processMessageAttachments: typeof Bindings.processMessageAttachments;
    removeTempPath: typeof Bindings.removeTempPath;
    saveAttachments: typeof Bindings.saveAttachments;
    saveImageDataUrls: typeof Bindings.saveImageDataUrls;
}

const EXPORTS: readonly (keyof NativeAttachmentsAddon)[] = [
    'acceptAttachments', 'decodeDataUrl', 'describeAttachments', 'processMessageAttachments', 'removeTempPath',
    'saveAttachments', 'saveImageDataUrls',
];

let cached: NativeAttachmentsAddon | undefined;

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeAttachments(): NativeAttachmentsAddon {
    if (cached) return cached;
    const addon = loadNativeAddon() as Record<string, unknown> | null;
    if (addon && EXPORTS.every(name => typeof addon[name] === 'function')) {
        return (cached = addon as unknown as NativeAttachmentsAddon);
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the attachments capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/**
 * Largest decoded file or image (10 MB), checked against the decoded bytes:
 * the size a client reports only refuses early. Same as Claude's image limit.
 */
export const MAX_ATTACHMENT_SIZE = 10 * 1024 * 1024;
/** Text longer than this is named by path in the prompt instead of quoted. */
export const TEXT_EXTERNALIZE_THRESHOLD = 200;

/** A file as the client sends it. */
export interface AttachmentPayload {
    name: string;
    mimeType: string;
    size: number;
    dataUrl: string;
}

/** What a conversation turn keeps of a file, for display. */
export interface FileAttachmentMeta {
    name: string;
    mimeType: string;
    size: number;
    category: FileCategory;
}

/** A file on disk, as the agent SDKs take it. */
export interface FileAttachment {
    type: 'file';
    path: string;
    displayName: string;
}

const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

function toUpload(raw: unknown): Bindings.AttachmentUpload {
    const { name, mimeType, size, dataUrl } = (raw ?? {}) as Record<string, unknown>;
    return { name: text(name), mimeType: text(mimeType), size: typeof size === 'number' ? size : undefined, dataUrl: text(dataUrl) };
}

const toFiles = (files: Bindings.SavedAttachmentFile[]): FileAttachment[] =>
    files.map(({ path, displayName }) => ({ type: 'file', path, displayName }));

const toMeta = ({ name, mimeType, size, category }: Bindings.AcceptedAttachment): FileAttachmentMeta =>
    ({ name, mimeType, size, category });

/** A base64 data URL's MIME type and bytes; null for anything else. */
export function parseGenericDataUrl(dataUrl: string): { mimeType: string; buffer: Buffer } | null {
    const decoded = loadNativeAttachments().decodeDataUrl(dataUrl, false);
    return decoded && { mimeType: decoded.mimeType, buffer: decoded.buffer };
}

/** {@link parseGenericDataUrl} for images, with the file extension of their type. */
export function parseDataUrl(dataUrl: string): { mimeType: string; extension: string; buffer: Buffer } | null {
    const decoded = loadNativeAttachments().decodeDataUrl(dataUrl, true);
    return decoded && { mimeType: decoded.mimeType, extension: decoded.extension!, buffer: decoded.buffer };
}

/** The usable files of a request body (at most 10), and what a turn keeps of them. */
export function validateAttachments(raw: unknown[]): { payloads: AttachmentPayload[]; meta: FileAttachmentMeta[] } {
    const accepted = loadNativeAttachments().acceptAttachments(raw.map(toUpload));
    return {
        payloads: accepted.map(({ index, name, mimeType, size }) =>
            ({ name, mimeType, size, dataUrl: (raw[index] as AttachmentPayload).dataUrl })),
        meta: accepted.map(toMeta),
    };
}

/** Writes the usable files into `dir`. */
export function saveAttachmentsToTempFiles(payloads: AttachmentPayload[], dir: string): {
    attachments: FileAttachment[];
    textContents: Bindings.AttachedTextFile[];
    binaryFiles: Bindings.AttachedBinaryFile[];
} {
    const { files, texts, binaries } = loadNativeAttachments().saveAttachments(payloads.map(toUpload), dir);
    return { attachments: toFiles(files), textContents: texts, binaryFiles: binaries };
}

/**
 * The prompt's `<attached_file>` blocks. Short text is quoted; longer text and
 * other files are named by path, so the agent reads them when it needs to.
 */
export function buildTextAttachmentContext(texts: Bindings.AttachedTextFile[], binaries: Bindings.AttachedBinaryFile[] = []): string {
    return loadNativeAttachments().describeAttachments(texts, binaries);
}

export function hasAttachments(body: Record<string, unknown>): boolean {
    return Array.isArray(body.attachments) && body.attachments.length > 0;
}

/** Whether `value` is a client's files, with data URLs, rather than ones already saved. */
export function isWireAttachmentArray(value: unknown): value is AttachmentPayload[] {
    return Array.isArray(value) && value.length > 0 && value.every(item => typeof item?.dataUrl === 'string');
}

/**
 * Saves a request body's `attachments` into `tempDir`. `images` (data URLs,
 * the older field) counts for what the attachments leave open; its files go to
 * a temp folder of their own. The caller cleans up.
 */
export function processMessageAttachments(body: Record<string, unknown>, tempDir: string): {
    sdkAttachments: FileAttachment[];
    /** The files' description, to add to the prompt. */
    textContext: string;
    fileAttachmentPaths: string[];
    imageTempDir: string;
    /** Data URLs of the images, for the history. */
    validatedImages: string[] | undefined;
    fileAttachmentMeta: FileAttachmentMeta[] | undefined;
} {
    const uploads = Array.isArray(body.attachments) ? body.attachments : [];
    const images: unknown[] = Array.isArray(body.images) ? body.images : [];
    const message = loadNativeAttachments().processMessageAttachments(
        uploads.map(toUpload), images.map(image => text(image) ?? null), tempDir, os.tmpdir());
    const shown = message.imageIndexes.map(index => (message.fromImages ? images[index] : uploads[index].dataUrl) as string);
    return {
        sdkAttachments: toFiles(message.files),
        textContext: message.context,
        fileAttachmentPaths: message.filePaths,
        imageTempDir: tempDir,
        validatedImages: shown.length > 0 ? shown : undefined,
        fileAttachmentMeta: message.accepted?.map(toMeta),
    };
}

/** Decodes image data URLs into one new temp folder. An invalid or oversized image is left out. */
export function saveImagesToTempFiles(images: string[]): { tempDir: string; attachments: FileAttachment[] } {
    const { tempDir, files } = loadNativeAttachments().saveImageDataUrls(images, os.tmpdir());
    return { tempDir, attachments: toFiles(files) };
}

/** Removes a temp folder or file. Best effort. */
export function cleanupTempDir(tempDir: string): void {
    loadNativeAttachments().removeTempPath(tempDir);
}

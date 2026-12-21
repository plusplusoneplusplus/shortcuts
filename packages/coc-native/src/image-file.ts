/**
 * Image files handed to agent providers (`rust/core/src/image_file.rs`):
 * which paths count as images, the data URL of a `view` tool result, and
 * whether a file can go to Claude as a base64 image block. Synchronous, as
 * before. Replaces coc-agent-sdk's `image-converter.ts`.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

/** Largest image file converted or forwarded (10 MB), shared by every provider. */
export const MAX_IMAGE_FILE_SIZE = 10 * 1024 * 1024;

/**
 * Explicit Claude SDK image-size boundary: Claude image attachments are size
 * checked against it before they become base64 image blocks. Same 10 MB as
 * every other CoC image limit.
 */
export const MAX_CLAUDE_IMAGE_BYTES = MAX_IMAGE_FILE_SIZE;

export interface ClaudeImageSource {
    media_type: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';
    data: string;
}

/** Why a candidate Claude image attachment was not forwarded as an image block. */
export type ClaudeImageSkipReason = 'too-large' | 'not-a-regular-file' | 'read-error' | 'unsupported-format';

/** Safe metadata about a skipped Claude image: never its bytes. */
export interface ClaudeImageSkip {
    reason: ClaudeImageSkipReason;
    /** Byte size when known (oversized files). */
    byteSize?: number;
    /** The Claude image byte limit that was applied. */
    limit: number;
    extension: string;
    /** Claude media type when the file is (or claims to be) a supported image. */
    mediaType?: ClaudeImageSource['media_type'];
    /** Sniffed format label for `unsupported-format` skips (e.g. 'heic', 'bmp'). */
    detectedFormat?: string;
}

export type ClaudeImageEvaluation =
    | { ok: true; source: ClaudeImageSource; byteSize: number; extension: string; mediaType: ClaudeImageSource['media_type'] }
    | { ok: false; skip: ClaudeImageSkip };

/** The slice of the addon this capability needs. */
export interface NativeImageFileAddon {
    isImageFilePath: typeof Bindings.isImageFilePath;
    isSupportedCodexImagePath: typeof Bindings.isSupportedCodexImagePath;
    imageFileDataUrl: typeof Bindings.imageFileDataUrl;
    sniffClaudeImageMediaType: typeof Bindings.sniffClaudeImageMediaType;
    sniffUnsupportedImageFormat: typeof Bindings.sniffUnsupportedImageFormat;
    evaluateClaudeImageFile: typeof Bindings.evaluateClaudeImageFile;
}

const FUNCTIONS = [
    'isImageFilePath',
    'isSupportedCodexImagePath',
    'imageFileDataUrl',
    'sniffClaudeImageMediaType',
    'sniffUnsupportedImageFormat',
    'evaluateClaudeImageFile',
] as const;

let cached: NativeImageFileAddon | undefined;

/** Required image file capability; a missing or stale addon is a hard error. */
export function loadNativeImageFile(): NativeImageFileAddon {
    if (cached) return cached;
    const addon = loadNativeAddon() as Partial<NativeImageFileAddon> | null;
    if (addon && FUNCTIONS.every(name => typeof addon[name] === 'function')) return (cached = addon as NativeImageFileAddon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the image file capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** An image by its extension (PNG, JPEG, GIF, WebP or SVG). */
export function isImageFilePath(filePath: string): boolean {
    return loadNativeImageFile().isImageFilePath(filePath);
}

/** A raster image Codex and Claude can take, by its extension (no SVG). */
export function isSupportedCodexImagePath(filePath: string): boolean {
    return loadNativeImageFile().isSupportedCodexImagePath(filePath);
}

/**
 * `data:<mime>;base64,…` for a readable image file (by extension) of at most
 * 10 MB; `null` when it is not an image, missing, too large or unreadable.
 */
export function tryConvertImageFileToDataUrl(filePath: string): string | null {
    return loadNativeImageFile().imageFileDataUrl(filePath);
}

/** The Claude media type of image bytes by their magic number, or `null`. */
export function sniffClaudeImageMediaType(bytes: Buffer): ClaudeImageSource['media_type'] | null {
    return loadNativeImageFile().sniffClaudeImageMediaType(bytes) as ClaudeImageSource['media_type'] | null;
}

/** A recognizable image format Claude does not accept (HEIC/HEIF, AVIF, BMP, TIFF, ICO), or `null`. */
export function sniffUnsupportedImageFormat(bytes: Buffer): string | null {
    return loadNativeImageFile().sniffUnsupportedImageFormat(bytes);
}

/**
 * Evaluate a file for a Claude base64 image block. Content first: the magic
 * bytes decide the media type, a supported extension is the fallback. `null`
 * when it is not an image at all; oversized, non-regular, unreadable and
 * unsupported images are skips with safe metadata.
 */
export function evaluateClaudeImageFile(filePath: string): ClaudeImageEvaluation | null {
    const result = loadNativeImageFile().evaluateClaudeImageFile(filePath);
    if (!result) return null;
    const mediaType = (result.mediaType ?? undefined) as ClaudeImageSource['media_type'] | undefined;
    if (result.ok) {
        return {
            ok: true,
            source: { media_type: mediaType!, data: result.data! },
            byteSize: result.byteSize!,
            extension: result.extension,
            mediaType: mediaType!,
        };
    }
    return {
        ok: false,
        skip: {
            reason: result.reason as ClaudeImageSkipReason,
            ...(result.byteSize != null ? { byteSize: result.byteSize } : {}),
            limit: MAX_CLAUDE_IMAGE_BYTES,
            extension: result.extension,
            ...(mediaType ? { mediaType } : {}),
            ...(result.detectedFormat ? { detectedFormat: result.detectedFormat } : {}),
        },
    };
}

/** A Claude base64 image source for a supported raster image file, else `null`. */
export function tryReadImageAsBase64(filePath: string): ClaudeImageSource | null {
    const evaluation = evaluateClaudeImageFile(filePath);
    return evaluation?.ok ? evaluation.source : null;
}

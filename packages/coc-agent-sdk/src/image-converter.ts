/**
 * Image files handed to agent providers. The logic lives in coc-native
 * (`core::image_file`); this module keeps the import path.
 */

import * as native from '@plusplusoneplusplus/coc-native';

export type ClaudeImageSource = native.ClaudeImageSource;
export type ClaudeImageSkipReason = native.ClaudeImageSkipReason;
export type ClaudeImageSkip = native.ClaudeImageSkip;
export type ClaudeImageEvaluation = native.ClaudeImageEvaluation;

/** Explicit Claude SDK image-size boundary (10 MB, like every CoC image limit). */
export const MAX_CLAUDE_IMAGE_BYTES = native.MAX_CLAUDE_IMAGE_BYTES;

/** An image by its extension (PNG, JPEG, GIF, WebP or SVG). */
export function isImageFilePath(filePath: string): boolean {
    return native.isImageFilePath(filePath);
}

/** A raster image Codex and Claude can take, by its extension (no SVG). */
export function isSupportedCodexImagePath(filePath: string): boolean {
    return native.isSupportedCodexImagePath(filePath);
}

/** `data:<mime>;base64,…` for a readable image file of at most 10 MB, else `null`. */
export function tryConvertImageFileToDataUrl(filePath: string): string | null {
    return native.tryConvertImageFileToDataUrl(filePath);
}

/** The Claude media type of image bytes by their magic number, or `null`. */
export function sniffClaudeImageMediaType(bytes: Buffer): ClaudeImageSource['media_type'] | null {
    return native.sniffClaudeImageMediaType(bytes);
}

/** A recognizable image format Claude does not accept, or `null`. */
export function sniffUnsupportedImageFormat(bytes: Buffer): string | null {
    return native.sniffUnsupportedImageFormat(bytes);
}

/** Evaluate a file for a Claude base64 image block (content first, 10 MB limit). */
export function evaluateClaudeImageFile(filePath: string): ClaudeImageEvaluation | null {
    return native.evaluateClaudeImageFile(filePath);
}

/** A Claude base64 image source for a supported raster image file, else `null`. */
export function tryReadImageAsBase64(filePath: string): ClaudeImageSource | null {
    return native.tryReadImageAsBase64(filePath);
}

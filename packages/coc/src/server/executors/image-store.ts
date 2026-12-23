/**
 * Image Store
 *
 * Consolidates image/blob storage utilities used by the queue executor:
 * - Temp-file helpers for decoding images into SDK Attachment objects
 * - Loading images kept outside a task payload, in a blob file
 */

import { ImageBlobStore } from '@plusplusoneplusplus/coc-native';

export { saveImagesToTempFiles, cleanupTempDir, parseDataUrl, isImageDataUrl } from '@plusplusoneplusplus/coc-native';

/**
 * The images a task payload keeps in a separate blob file
 * (`imagesFilePath`), as the payload fields to add before the task runs.
 * Empty when it has no such file or already carries its images.
 */
export async function rehydrateImagesIfNeeded(payload: any): Promise<{ images?: string[] }> {
    if (!payload?.imagesFilePath || (Array.isArray(payload.images) && payload.images.length > 0)) return {};
    return { images: await ImageBlobStore.loadImages(payload.imagesFilePath) };
}

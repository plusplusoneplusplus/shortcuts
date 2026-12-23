/**
 * Image Store
 *
 * Consolidates image/blob storage utilities used by the queue executor:
 * - Temp-file helpers for decoding images into SDK Attachment objects
 * - Rehydration helper for restoring images lazily from external blob files
 */

import { ImageBlobStore } from '@plusplusoneplusplus/coc-native';

export { saveImagesToTempFiles, cleanupTempDir, parseDataUrl, isImageDataUrl } from '@plusplusoneplusplus/coc-native';

/**
 * Rehydrate externalized images into a payload object.
 *
 * When a task payload was persisted with images stripped into a separate blob
 * file (`imagesFilePath`), this helper loads them back into `payload.images`
 * before the task is executed.  Mutates `payload` in place.
 *
 * No-op when `imagesFilePath` is absent or `images` is already populated.
 */
export async function rehydrateImagesIfNeeded(payload: any): Promise<void> {
    if (payload?.imagesFilePath && (!Array.isArray(payload.images) || payload.images.length === 0)) {
        payload.images = await ImageBlobStore.loadImages(payload.imagesFilePath);
    }
}

/** Is a file an image, text, or opaque bytes? Native (`rust/core/src/file_category.rs`). */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

export type FileCategory = 'image' | 'text' | 'binary';

let cached: typeof Bindings.fileCategory | undefined;

/**
 * Classify a file by its MIME type and name. The MIME type wins when it is
 * meaningful, the extension decides otherwise; unrecognized files are `binary`.
 */
export function getFileCategory(mimeType: string, fileName: string): FileCategory {
    if (!cached) {
        const addon = loadNativeAddon() as Partial<typeof Bindings> | null;
        if (typeof addon?.fileCategory !== 'function') {
            throw new NativeAddonLoadError(
                `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the file category capability.\n` +
                    'Rebuild it with `npm run build:native -w packages/coc-native`.',
            );
        }
        cached = addon.fileCategory;
    }
    return cached(fileName, mimeType);
}

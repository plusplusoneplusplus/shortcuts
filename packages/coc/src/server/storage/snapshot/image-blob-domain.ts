/**
 * Image blob snapshot domain.
 *
 * Owns export/import/wipe for externalized per-task image blobs stored as
 * `<dataDir>/blobs/<taskId>.images.json`. The file work is coc-native's
 * storage snapshot capability.
 */

import {
    collectImageBlobSnapshots,
    deleteStorageFiles,
    listStorageBlobFiles,
    restoreImageBlobSnapshots,
} from '@plusplusoneplusplus/coc-native';
import type { ImageBlobEntry } from '../export-import-types';
import type { StorageSnapshotDomain } from './types';

export function createImageBlobDomain(): StorageSnapshotDomain<{ blobFiles: string[] }> {
    return {
        id: 'image-blobs',
        collect(ctx) {
            const { items, warnings } = collectImageBlobSnapshots<ImageBlobEntry>(ctx.dataDir);
            return {
                data: { imageBlobs: items },
                metadata: { blobFileCount: items.length },
                warnings,
            };
        },
        restoreReplace(payload, ctx, result) {
            const restored = restoreImageBlobSnapshots(ctx.dataDir, payload.imageBlobs ?? [], 'replace');
            result.errors.push(...restored.errors);
            result.importedBlobFiles = restored.written;
        },
        restoreMerge(payload, ctx, result) {
            const restored = restoreImageBlobSnapshots(ctx.dataDir, payload.imageBlobs ?? [], 'merge');
            result.errors.push(...restored.errors);
            result.importedBlobFiles = restored.written;
        },
        planWipe(ctx) {
            return {
                plan: { blobFiles: listStorageBlobFiles(ctx.dataDir) },
                counts: {},
                errors: [],
            };
        },
        executeWipe(_ctx, plan, result) {
            result.errors.push(...deleteStorageFiles(plan?.blobFiles ?? [], 'Failed to delete blob file '));
        },
    };
}

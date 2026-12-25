import { deleteStorageDirectories, listStorageRepoFiles, PAGE_COMMENTS_DIR } from '@plusplusoneplusplus/coc-native';
import { EMPTY_COLLECT_RESULT, type StorageSnapshotDomain } from './types';

/** Machine-local screenshots and page comments (with their screenshots) participate in wipe, not export or import. */
export function createBrowserScreenshotsDomain(): StorageSnapshotDomain<string[]> {
    return {
        id: 'browser-screenshots',
        collect: () => EMPTY_COLLECT_RESULT,
        restoreReplace() { /* Restores preserve machine-local screenshots. */ },
        restoreMerge() { /* Screenshots are not portable snapshot data. */ },
        planWipe(ctx) {
            return { plan: [...listStorageRepoFiles(ctx.dataDir, 'browser-screenshots'), ...listStorageRepoFiles(ctx.dataDir, PAGE_COMMENTS_DIR)], counts: {}, errors: [] };
        },
        executeWipe(_ctx, directories, result) {
            result.errors.push(...deleteStorageDirectories(directories ?? [], 'Failed to delete '));
        },
    };
}

/**
 * Queue snapshot domain.
 *
 * Owns export/import/wipe for per-repo `queues.json` files and the SQLite queue
 * tables (`queue_tasks`, `queue_repo_state`, and the optional
 * `queue_repo_paths`).
 */

import type { ProcessStore } from '@plusplusoneplusplus/forge';
import {
    collectQueueSnapshots,
    deleteStorageFiles,
    listStorageRepoFiles,
    restoreQueueSnapshots,
} from '@plusplusoneplusplus/coc-native';
import type { QueueSnapshot } from '../export-import-types';
import type { StorageSnapshotDomain } from './types';
import { getErrorMessage } from './snapshot-fs';

export function createQueueDomain(): StorageSnapshotDomain<{ queueFiles: string[] }> {
    return {
        id: 'queue',
        collect(ctx) {
            const { items, warnings } = collectQueueSnapshots<QueueSnapshot>(ctx.dataDir);
            return {
                data: { queueHistory: items },
                metadata: { queueFileCount: items.length },
                warnings,
            };
        },
        restoreReplace(payload, ctx, result) {
            const restored = restoreQueueSnapshots(ctx.dataDir, payload.queueHistory, 'replace');
            result.errors.push(...restored.errors);
            result.importedQueueFiles = restored.written;
        },
        restoreMerge(payload, ctx, result) {
            const restored = restoreQueueSnapshots(ctx.dataDir, payload.queueHistory, 'merge');
            result.errors.push(...restored.errors);
            result.importedQueueFiles = restored.written;
        },
        planWipe(ctx) {
            const queueFiles = listStorageRepoFiles(ctx.dataDir, 'queues.json');
            return {
                plan: { queueFiles },
                counts: { deletedQueues: countQueueRows(ctx.store) + queueFiles.length },
                errors: [],
            };
        },
        executeWipe(ctx, plan, result) {
            try {
                deleteQueueRows(ctx.store);
            } catch (err) {
                result.errors.push(`Failed to clear queue tables: ${getErrorMessage(err)}`);
            }

            result.errors.push(...deleteStorageFiles(plan?.queueFiles ?? [], 'Failed to delete queue file '));
        },
    };
}

function countQueueRows(store: ProcessStore): number {
    const db = store.getDatabase();
    try {
        const taskCount = (db.prepare('SELECT COUNT(*) as cnt FROM queue_tasks').get() as { cnt: number }).cnt;
        const stateCount = (db.prepare('SELECT COUNT(*) as cnt FROM queue_repo_state').get() as { cnt: number }).cnt;
        return taskCount + stateCount;
    } catch {
        return 0;
    }
}

function deleteQueueRows(store: ProcessStore): void {
    const db = store.getDatabase();
    db.prepare('DELETE FROM queue_tasks').run();
    db.prepare('DELETE FROM queue_repo_state').run();
    try {
        db.prepare('DELETE FROM queue_repo_paths').run();
    } catch {
        // The optional table is created lazily by SqliteQueuePersistence.
    }
}

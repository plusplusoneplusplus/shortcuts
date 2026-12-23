import { DOCUMENTS_TABLE, noteDocumentsWritten } from '@plusplusoneplusplus/coc-native';
import { EMPTY_COLLECT_RESULT, type StorageSnapshotDomain } from './types';
import { getErrorMessage } from './snapshot-fs';

/**
 * The generic `documents` table (`DocumentCollection` stores such as group
 * pins). Its records reference machine-local chats and groups, so they are
 * not exported or imported; wipe clears the whole table.
 */
export function createDocumentsDomain(): StorageSnapshotDomain<undefined> {
    return {
        id: 'documents',
        collect: () => EMPTY_COLLECT_RESULT,
        restoreReplace() { /* Machine-local records are not portable. */ },
        restoreMerge() { /* Machine-local records are not portable. */ },
        planWipe: () => ({ plan: undefined, counts: {}, errors: [] }),
        executeWipe(ctx, _plan, result) {
            try {
                const db = ctx.store.getDatabase();
                const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(DOCUMENTS_TABLE);
                if (exists) {
                    noteDocumentsWritten();
                    db.prepare(`DELETE FROM ${DOCUMENTS_TABLE}`).run();
                }
            } catch (error) {
                result.errors.push(`Failed to clear documents: ${getErrorMessage(error)}`);
            }
        },
    };
}

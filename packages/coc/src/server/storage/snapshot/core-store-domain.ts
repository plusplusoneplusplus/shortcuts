/**
 * Core store snapshot domain.
 *
 * Owns export/import/wipe for the process store's processes and workspaces.
 */

import type { CoCExportPayload, ImportResult } from '../export-import-types';
import type { RestoreSnapshotContext, StorageSnapshotDomain } from './types';
import { getErrorMessage } from '../../shared/fs-utils';

function restoreAttachments(
    payload: CoCExportPayload,
    ctx: RestoreSnapshotContext,
    result: ImportResult,
    added: Set<string>,
): void {
    const insert = ctx.store.getDatabase().prepare(
        'INSERT INTO conversation_file_data (process_id, turn_index, file_index, data) VALUES (?, ?, ?, ?)',
    );
    for (const file of payload.attachmentFiles ?? []) {
        if (!added.has(file.processId)) continue;
        try {
            if (!Number.isInteger(file.turnIndex) || file.turnIndex < 0 || file.turnIndex > 0x7fffffff
                || !Number.isInteger(file.fileIndex) || file.fileIndex < 0 || file.fileIndex > 0x7fffffff
                || typeof file.data !== 'string' || file.data.length > Math.ceil(10 * 1024 * 1024 / 3) * 4
                || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(file.data)) {
                throw new Error('invalid attachment record');
            }
            const data = Buffer.from(file.data, 'base64');
            if (data.length > 10 * 1024 * 1024) throw new Error('attachment exceeds the size limit');
            insert.run(file.processId, file.turnIndex, file.fileIndex, data);
        } catch (err) {
            result.errors.push(`Failed to restore attachment for ${file.processId}: ${getErrorMessage(err)}`);
        }
    }
}

export function createCoreStoreDomain(): StorageSnapshotDomain<undefined> {
    return {
        id: 'core-store',
        async collect(ctx) {
            const [processes, workspaces] = await Promise.all([
                ctx.store.getAllProcesses(),
                ctx.store.getWorkspaces(),
            ]);
            const rows = ctx.store.getDatabase().prepare(
                'SELECT process_id, turn_index, file_index, data FROM conversation_file_data ORDER BY process_id, turn_index, file_index',
            ).all<{ process_id: string; turn_index: number; file_index: number; data: Buffer }>();
            const attachmentFiles = rows.map(row => ({
                processId: row.process_id, turnIndex: row.turn_index, fileIndex: row.file_index,
                data: row.data.toString('base64'),
            }));

            return {
                data: { processes, workspaces, attachmentFiles },
                metadata: {
                    processCount: processes.length,
                    workspaceCount: workspaces.length,
                },
                warnings: [],
            };
        },
        async restoreReplace(payload, ctx, result) {
            const added = new Set<string>();
            for (const proc of payload.processes) {
                try {
                    await ctx.store.addProcess(proc);
                    result.importedProcesses++;
                    added.add(proc.id);
                } catch (err) {
                    result.errors.push(`Failed to add process ${proc.id}: ${getErrorMessage(err)}`);
                }
            }
            restoreAttachments(payload, ctx, result, added);

            for (const ws of payload.workspaces) {
                try {
                    await ctx.store.registerWorkspace(ws);
                    result.importedWorkspaces++;
                } catch (err) {
                    result.errors.push(`Failed to add workspace ${ws.id}: ${getErrorMessage(err)}`);
                }
            }
        },
        async restoreMerge(payload, ctx, result) {
            const existingProcesses = await ctx.store.getAllProcesses();
            const existingProcessIds = new Set(existingProcesses.map(p => p.id));
            const added = new Set<string>();
            for (const proc of payload.processes) {
                if (existingProcessIds.has(proc.id)) { continue; }
                try {
                    await ctx.store.addProcess(proc);
                    result.importedProcesses++;
                    added.add(proc.id);
                } catch (err) {
                    result.errors.push(`Failed to add process ${proc.id}: ${getErrorMessage(err)}`);
                }
            }
            restoreAttachments(payload, ctx, result, added);

            const existingWorkspaces = await ctx.store.getWorkspaces();
            const existingWorkspaceIds = new Set(existingWorkspaces.map(w => w.id));
            for (const ws of payload.workspaces) {
                if (existingWorkspaceIds.has(ws.id)) { continue; }
                try {
                    await ctx.store.registerWorkspace(ws);
                    result.importedWorkspaces++;
                } catch (err) {
                    result.errors.push(`Failed to add workspace ${ws.id}: ${getErrorMessage(err)}`);
                }
            }
        },
        async planWipe(ctx) {
            const errors: string[] = [];
            let deletedProcesses = 0;
            let deletedWorkspaces = 0;

            try {
                const stats = await ctx.store.getStorageStats();
                deletedProcesses = stats.totalProcesses;
            } catch (err) {
                errors.push(`Failed to count process store data: ${getErrorMessage(err)}`);
            }

            try {
                deletedWorkspaces = (await ctx.store.getWorkspaces()).length;
            } catch (err) {
                errors.push(`Failed to count workspaces: ${getErrorMessage(err)}`);
            }

            return {
                plan: undefined,
                counts: {
                    deletedProcesses,
                    deletedWorkspaces,
                },
                errors,
            };
        },
        async executeWipe(ctx, _plan, result) {
            try {
                await ctx.store.clearProcesses();
            } catch (err) {
                result.errors.push(`Failed to clear processes: ${getErrorMessage(err)}`);
            }

            try {
                await ctx.store.clearAllWorkspaces();
            } catch (err) {
                result.errors.push(`Failed to clear workspaces: ${getErrorMessage(err)}`);
            }

        },
    };
}

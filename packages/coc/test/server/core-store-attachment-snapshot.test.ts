import { describe, expect, it, vi } from 'vitest';
import type { AIProcess, ProcessStore } from '@plusplusoneplusplus/forge';
import { createCoreStoreDomain } from '../../src/server/storage/snapshot/core-store-domain';
import type { CoCExportPayload, ImportResult } from '../../src/server/storage/export-import-types';

const payload = (overrides: Partial<CoCExportPayload> = {}): CoCExportPayload => ({
    version: 1, exportedAt: '2026-01-01T00:00:00Z',
    metadata: { processCount: 0, workspaceCount: 0, queueFileCount: 0 },
    processes: [], workspaces: [], queueHistory: [], preferences: {}, ...overrides,
});
const result = (): ImportResult => ({
    importedProcesses: 0, importedWorkspaces: 0, importedQueueFiles: 0,
    importedBlobFiles: 0, importedScheduleFiles: 0, importedRepoPreferenceFiles: 0, errors: [],
});

describe('core-store attachment snapshots', () => {
    it('exports bytes and restores only newly imported chats on merge', async () => {
        const run = vi.fn();
        const addProcess = vi.fn().mockResolvedValue(undefined);
        const store = {
            getAllProcesses: vi.fn().mockResolvedValue([{ id: 'existing' }]),
            getWorkspaces: vi.fn().mockResolvedValue([]),
            addProcess,
            getDatabase: () => ({ prepare: (sql: string) => sql.startsWith('SELECT')
                ? { all: () => [{ process_id: 'new', turn_index: 3, file_index: 0, data: Buffer.from([0, 255]) }] }
                : { run } }),
        } as unknown as ProcessStore;
        const domain = createCoreStoreDomain();
        const ctx = { store, dataDir: '/unused' };
        const exported = await domain.collect(ctx);
        expect(exported.data.attachmentFiles).toEqual([
            { processId: 'new', turnIndex: 3, fileIndex: 0, data: 'AP8=' },
        ]);
        const imported = result();
        await domain.restoreMerge(payload({
            processes: [{ id: 'existing' }, { id: 'new' }] as AIProcess[],
            attachmentFiles: [
                { processId: 'existing', turnIndex: 0, fileIndex: 0, data: 'eA==' },
                ...exported.data.attachmentFiles!,
            ],
        }), ctx, imported);
        expect(addProcess).toHaveBeenCalledTimes(1);
        expect(run).toHaveBeenCalledExactlyOnceWith('new', 3, 0, Buffer.from([0, 255]));
        expect(imported.errors).toEqual([]);
    });

    it('reports invalid attachment data instead of restoring it', async () => {
        const run = vi.fn();
        const store = {
            addProcess: vi.fn().mockResolvedValue(undefined),
            getDatabase: () => ({ prepare: () => ({ run }) }),
        } as unknown as ProcessStore;
        const imported = result();
        await createCoreStoreDomain().restoreReplace(payload({
            processes: [{ id: 'new' }] as AIProcess[],
            attachmentFiles: [{ processId: 'new', turnIndex: 0, fileIndex: 0, data: '!!' }],
        }), { store, dataDir: '/unused' }, imported);
        expect(run).not.toHaveBeenCalled();
        expect(imported.errors).toEqual(['Failed to restore attachment for new: invalid attachment record']);
    });
});

import { describe, expect, it } from 'vitest';
import { previewExportFile } from '../../../src/react/admin/DataOperationsPanel';

describe('previewExportFile', () => {
    it('lists the counts from the export metadata', () => {
        expect(previewExportFile({
            version: 1,
            metadata: { processCount: 2, workspaceCount: 1 },
            processes: [{ id: 'p1' }, { id: 'p2' }],
        })).toEqual({ valid: true, lines: ['Processes: 2', 'Workspaces: 1'] });
    });

    it('counts the processes when the metadata has no counts', () => {
        expect(previewExportFile({ metadata: {}, processes: [{ id: 'p1' }] }))
            .toEqual({ valid: true, lines: ['Processes: 1'] });
    });

    it('refuses what is not an export file', () => {
        expect(previewExportFile(null)).toMatchObject({ valid: false });
        expect(previewExportFile([])).toMatchObject({ valid: false });
        expect(previewExportFile({ processes: [] })).toEqual({ valid: false, error: 'Not a CoC export file' });
        expect(previewExportFile({ metadata: {}, processes: 'x' })).toEqual({ valid: false, error: 'Not a CoC export file' });
    });
});

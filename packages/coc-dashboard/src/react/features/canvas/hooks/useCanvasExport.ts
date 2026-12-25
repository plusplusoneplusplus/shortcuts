/**
 * useCanvasExport — copy / download / save-to-Notes / export-as-HTML.
 *
 * Export state is deliberately separate from edit + save state: an export failure must never look like a failed save.
 * The browser-only primitives (clipboard write, blob download) are injectable so the transitions can be unit-tested
 * without a real download.
 */

import { useCallback, useState } from 'react';
import type { CocClient } from '../../../api/coc-client';
import { canvasLanguageOf, canvasTypeOf, type CanvasDoc } from '../canvasRecords';
import { downloadBlobPartsFor, downloadFilenameFor, notesPathFor } from '../canvas-panel-model';
import { exportCanvasAsHtml, type ExportableCanvas } from '../html-export/exportCanvasAsHtml';
import { createHtmlExportDeps } from '../html-export/htmlExportDeps';
import { notesFiles } from '../../notes/notesFiles';
import { tr } from '../../../../i18n';
import { copyToClipboard } from '../../../utils/format';

const EXPORT_STATUS_MS = 2500;

export interface CanvasExportDeps {
    copyText: (text: string) => Promise<void>;
    downloadBlob: (blob: Blob, filename: string) => void;
    /** Surfaces a toast; a no-op when the panel is mounted outside a ToastProvider. */
    notify: (message: string, kind: 'error' | 'info') => void;
}

export function browserCopyText(text: string): Promise<void> {
    return copyToClipboard(text);
}

export function browserDownloadBlob(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
}

export interface UseCanvasExportOptions {
    client: CocClient;
    workspaceId: string;
    canvasRef: React.MutableRefObject<CanvasDoc | null>;
    notify: (message: string, kind: 'error' | 'info') => void;
    /** Test seam for the browser-only primitives. */
    deps?: Partial<Omit<CanvasExportDeps, 'notify'>>;
}

export interface CanvasExport {
    exportOpen: boolean;
    setExportOpen: React.Dispatch<React.SetStateAction<boolean>>;
    /** Transient status text shown in place of the Export button. */
    exportStatus: string | null;
    copyContent: () => Promise<void>;
    download: () => void;
    saveToNotes: () => Promise<void>;
    exportHtml: () => Promise<void>;
}

export function useCanvasExport({ client, workspaceId, canvasRef, notify, deps }: UseCanvasExportOptions): CanvasExport {
    const [exportOpen, setExportOpen] = useState(false);
    const [exportStatus, setExportStatus] = useState<string | null>(null);
    const copyText = deps?.copyText ?? browserCopyText;
    const downloadBlob = deps?.downloadBlob ?? browserDownloadBlob;

    const flashExportStatus = useCallback((status: string) => {
        setExportOpen(false);
        setExportStatus(status);
        setTimeout(() => setExportStatus(null), EXPORT_STATUS_MS);
    }, []);

    const copyContent = useCallback(async () => {
        const current = canvasRef.current;
        if (!current || canvasTypeOf(current) === 'copilot-extension' || canvasTypeOf(current) === 'image') return;
        try {
            await copyText(current.content);
            flashExportStatus(tr('common.copied'));
        } catch {
            flashExportStatus(tr('canvas.copyFailed'));
        }
    }, [flashExportStatus]);

    const download = useCallback(() => {
        const current = canvasRef.current;
        if (!current || canvasTypeOf(current) === 'copilot-extension') return;
        try {
            const { data, type } = downloadBlobPartsFor(current);
            const blob = new Blob([data], { type });
            downloadBlob(blob, downloadFilenameFor(current));
            flashExportStatus(tr('canvas.downloaded'));
        } catch {
            flashExportStatus(tr('canvas.downloadFailed'));
        }
    }, [flashExportStatus]);

    const saveToNotes = useCallback(async () => {
        const current = canvasRef.current;
        if (!current || canvasTypeOf(current) !== 'markdown') return;
        try {
            await notesFiles(client).saveContent(workspaceId, notesPathFor(current), current.content);
            flashExportStatus(tr('canvas.savedToNotes'));
        } catch {
            flashExportStatus(tr('canvas.saveToNotesFailed'));
        }
    }, [workspaceId, flashExportStatus]);

    // Export the canvas as a single self-contained, portable HTML file (rendered, images inlined, diagrams
    // pre-rasterized — see the html-export/ pipeline). The orchestrator never throws; the extra try/catch guarantees
    // the panel stays mounted even if building the browser deps ever fails.
    const exportHtml = useCallback(async () => {
        const current = canvasRef.current;
        if (!current) return;
        // Kusto canvases are interactive (live query + table/chart) and have no meaningful static-HTML snapshot — not
        // HTML-exportable.
        const type = canvasTypeOf(current);
        if (type === 'kusto' || type === 'copilot-extension' || type === 'html' || type === 'image') return;
        setExportOpen(false);
        try {
            const result = await exportCanvasAsHtml(
                {
                    title: current.name,
                    type: type as ExportableCanvas['type'],
                    content: current.content,
                    language: canvasLanguageOf(current),
                    workspaceId,
                },
                createHtmlExportDeps(),
            );
            if (result.ok) {
                if (result.warnings.length > 0) {
                    const n = result.warnings.length;
                    notify(tr('canvas.exportedHtmlWithCountWarnings', { count: n }), 'info');
                }
                flashExportStatus(tr('canvas.exportedHtml'));
            } else {
                notify(result.error ?? tr('canvas.exportFailed'), 'error');
                flashExportStatus(tr('canvas.exportFailed'));
            }
        } catch {
            notify(tr('canvas.exportFailed'), 'error');
            flashExportStatus(tr('canvas.exportFailed'));
        }
    }, [workspaceId, flashExportStatus, notify, client]);

    return { exportOpen, setExportOpen, exportStatus, copyContent, download, saveToNotes, exportHtml };
}

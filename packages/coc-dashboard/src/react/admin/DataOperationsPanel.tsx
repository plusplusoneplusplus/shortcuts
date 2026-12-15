/**
 * DataOperationsPanel — the admin Data tab: storage backend summary, JSON
 * backup (export / preview / import), and the destructive Danger Zone (wipe).
 *
 * The import preview reads the export file's metadata here, in the browser;
 * wipe is a two-step, token-confirmed flow. That state machine and every
 * button id live here, isolated from the routine settings cards so a change
 * to one high-risk operation can't perturb the other tabs.
 */
import { Suspense, lazy, useCallback, useState } from 'react';
import { getSpaCocClientErrorMessage } from '../api/cocClient';
import { ServerService } from '@plusplusoneplusplus/coc-api';
import { createRpcClient, rpcTargetOf } from '../api/rpc';
import { Spinner } from '../ui';
import { AdminRow, AdminSeg } from './adminControls';
import { useAdminServer } from './adminTarget';

const StorageSection = lazy(() => import('./StorageSection'));

/**
 * What an export file holds, read from its metadata. The server validates the
 * whole file (schema version included) when it is imported.
 */
export function previewExportFile(payload: unknown): { valid: true; lines: string[] } | { valid: false; error: string } {
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
        return { valid: false, error: 'Payload must be a non-null object' };
    }
    const file = payload as { metadata?: { processCount?: unknown; workspaceCount?: unknown }; processes?: unknown };
    if (typeof file.metadata !== 'object' || file.metadata === null || !Array.isArray(file.processes)) {
        return { valid: false, error: 'Not a CoC export file' };
    }
    const lines: string[] = [];
    if (typeof file.metadata.processCount === 'number') lines.push('Processes: ' + file.metadata.processCount);
    if (typeof file.metadata.workspaceCount === 'number') lines.push('Workspaces: ' + file.metadata.workspaceCount);
    return { valid: true, lines: lines.length ? lines : ['Processes: ' + file.processes.length] };
}

export interface DataOperationsPanelProps {
    addToast: (message: string, type: 'success' | 'error') => void;
    /** Called after a successful import or wipe so the host can refresh stats. */
    onDataChanged: () => void;
}

export function DataOperationsPanel({ addToast, onDataChanged }: DataOperationsPanelProps) {
    const adminServer = useAdminServer();
    // Export
    const [exportStatus, setExportStatus] = useState<string>('');
    // Import
    const [importFile, setImportFile] = useState<File | null>(null);
    const [importMode, setImportMode] = useState<'replace' | 'merge'>('replace');
    const [importPreview, setImportPreview] = useState<string | null>(null);
    const [importStatus, setImportStatus] = useState<string>('');
    // Wipe
    const [wipeConfirming, setWipeConfirming] = useState(false);
    const [wipeStatus, setWipeStatus] = useState<string>('');
    const [wipePreview, setWipePreview] = useState<string | null>(null);

    const handleExport = useCallback(async () => {
        setExportStatus('Exporting…');
        try {
            const res = await adminServer.client.admin.exportData();
            if (!res.ok) {
                const body = await res.json().catch(() => ({}));
                const message = typeof body === 'object' && body !== null && 'error' in body ? String(body.error) : res.statusText;
                throw new Error(message);
            }
            const disposition = res.headers.get('Content-Disposition') || '';
            const match = disposition.match(/filename="([^"]+)"/);
            const filename = match ? match[1] : `coc-export-${new Date().toISOString().replace(/:/g, '-')}.json`;
            const blob = await res.blob();
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
            setExportStatus('Exported successfully.');
        } catch (err: unknown) {
            setExportStatus('Export failed: ' + getSpaCocClientErrorMessage(err, 'Network error'));
        }
    }, [adminServer]);

    const handlePreviewImport = useCallback(async () => {
        if (!importFile) { setImportStatus('Please select a JSON file first.'); return; }
        setImportStatus('Loading preview…');
        try {
            const text = await importFile.text();
            const preview = previewExportFile(JSON.parse(text));
            if (!preview.valid) {
                setImportPreview('Preview failed: ' + preview.error);
                setImportStatus('Preview failed.');
                return;
            }
            setImportPreview(preview.lines.join('\n'));
            setImportStatus('Preview loaded.');
        } catch (err: unknown) {
            if (err instanceof SyntaxError) {
                setImportPreview(null);
                setImportStatus('Invalid JSON file.');
            } else {
                setImportPreview('Preview failed: ' + getSpaCocClientErrorMessage(err, 'Invalid file'));
                setImportStatus('Preview failed.');
            }
        }
    }, [importFile]);

    const handleImport = useCallback(async () => {
        if (!importFile) { setImportStatus('Please select a JSON file first.'); return; }
        let payload: unknown;
        try {
            const text = await importFile.text();
            payload = JSON.parse(text);
        } catch (err: unknown) {
            setImportStatus('Import failed: ' + getSpaCocClientErrorMessage(err, 'Invalid JSON file.'));
            return;
        }
        setImportStatus('Importing…');
        try {
            await adminServer.client.admin.importData(payload, { mode: importMode });
            setImportStatus('Import complete.');
            addToast('Import complete', 'success');
            onDataChanged();
        } catch (err: unknown) {
            setImportStatus('Import failed: ' + getSpaCocClientErrorMessage(err, 'Network error'));
        }
    }, [adminServer, importFile, importMode, addToast, onDataChanged]);

    const handlePreviewWipe = useCallback(async () => {
        try {
            const { server } = await createRpcClient(ServerService, rpcTargetOf(adminServer.client)).getServer({ readMask: { paths: ['data_stats'] } });
            const data = server?.dataStats?.stats;
            if (!data) throw new Error('no data stats');
            setWipePreview([
                'Processes: ' + data.processes,
                'Workspaces: ' + data.workspaces,
                'Queue tasks: ' + data.queues,
                'Schedules: ' + data.schedules,
                'Git operations: ' + data.gitOps,
                'Repo preferences: ' + data.repoPreferences,
            ].join('\n'));
        } catch {
            setWipePreview('Failed to load preview.');
        }
    }, [adminServer]);

    const handleWipeStep1 = useCallback(() => {
        setWipeConfirming(true);
        setWipeStatus('');
    }, []);

    const handleWipeConfirm = useCallback(async () => {
        if (!wipeConfirming) return;
        setWipeStatus('Wiping data…');
        try {
            await createRpcClient(ServerService, rpcTargetOf(adminServer.client)).wipeData({});
            setWipeStatus('Data wiped successfully.');
            addToast('Data wiped', 'success');
            setWipeConfirming(false);
            onDataChanged();
        } catch (err: unknown) {
            setWipeStatus('Wipe failed: ' + getSpaCocClientErrorMessage(err, 'Network error'));
        }
    }, [adminServer, wipeConfirming, addToast, onDataChanged]);

    const handleWipeCancel = useCallback(() => {
        setWipeConfirming(false);
        setWipeStatus('Cancelled.');
    }, []);

    return (
        <>
            <section className="ar-card">
                <div style={{ padding: 4 }}>
                    <Suspense fallback={<div className="ar-section ar-hstack ar-muted"><Spinner size="sm" /> Loading…</div>}>
                        <StorageSection />
                    </Suspense>
                </div>
            </section>

            <section className="ar-card">
                <header className="ar-card-head">
                    <div className="min-w-0 flex-1">
                        <h3>Backup</h3>
                        <p className="ar-card-desc">Export everything as JSON or restore from a previous export.</p>
                    </div>
                </header>
                <div className="ar-card-body">
                    <AdminRow
                        name="Export all data"
                        hint="Includes processes, workspaces, and preferences. Tokens are not exported."
                    >
                        <button id="admin-export-btn" type="button" className="ar-btn ar-btn-secondary ar-btn-sm" onClick={handleExport}>
                            Export JSON ↓
                        </button>
                        {exportStatus && <span id="admin-export-status" className="ar-muted" style={{ fontSize: 12 }}>{exportStatus}</span>}
                    </AdminRow>
                    <AdminRow
                        name="Import from JSON"
                        hint="Replace wipes existing rows; merge adds and updates only."
                    >
                        <div className="ar-hstack">
                            <AdminSeg<'replace' | 'merge'>
                                value={importMode}
                                onChange={setImportMode}
                                aria-label="Import mode"
                                options={[
                                    { value: 'replace', label: 'Replace', testId: 'import-mode-replace' },
                                    { value: 'merge', label: 'Merge', testId: 'import-mode-merge' },
                                ]}
                            />
                            <input
                                id="admin-import-file"
                                type="file"
                                accept=".json,application/json"
                                className="ar-input"
                                style={{ padding: '4px 8px', fontSize: 12 }}
                                onChange={e => setImportFile(e.target.files?.[0] ?? null)}
                            />
                            <button id="admin-import-preview-btn" type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={handlePreviewImport}>Preview</button>
                            <button id="admin-import-btn" type="button" className="ar-btn ar-btn-primary ar-btn-sm" onClick={handleImport}>Import</button>
                            {importStatus && <span id="admin-import-status" className="ar-muted" style={{ fontSize: 12 }}>{importStatus}</span>}
                        </div>
                    </AdminRow>
                    {importPreview && (
                        <div className="ar-section">
                            <pre id="admin-import-preview" className="ar-pre">{importPreview}</pre>
                        </div>
                    )}
                </div>
            </section>

            <section className="ar-card is-danger">
                <header className="ar-card-head">
                    <div className="min-w-0 flex-1">
                        <h3>Danger Zone</h3>
                        <p className="ar-card-desc">Permanent destructive operations. Always preview before confirming.</p>
                    </div>
                    <div className="ar-badge-row">
                        <span className="ar-badge ar-badge-danger">Irreversible</span>
                    </div>
                </header>
                <div className="ar-card-body">
                    <AdminRow
                        name="Erase everything"
                        hint="Deletes every process, conversation, and workspace. Tokens and preferences are kept."
                    >
                        <button id="admin-preview-wipe" type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={handlePreviewWipe}>Preview</button>
                        {!wipeConfirming ? (
                            <button id="admin-wipe-btn" type="button" className="ar-btn ar-btn-danger-outline ar-btn-sm" onClick={handleWipeStep1}>Wipe Data</button>
                        ) : (
                            <>
                                <button id="admin-wipe-confirm" type="button" className="ar-btn ar-btn-danger ar-btn-sm" onClick={handleWipeConfirm}>{adminServer.label ? `Confirm Wipe on ${adminServer.label}` : 'Confirm Wipe'}</button>
                                <button id="admin-wipe-cancel" type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={handleWipeCancel}>Cancel</button>
                            </>
                        )}
                        {wipeStatus && <span id="admin-wipe-status" className="ar-muted" style={{ fontSize: 12 }}>{wipeStatus}</span>}
                    </AdminRow>
                    {wipePreview && (
                        <div className="ar-section">
                            <pre id="admin-wipe-preview" className="ar-pre">{wipePreview}</pre>
                        </div>
                    )}
                </div>
            </section>
        </>
    );
}

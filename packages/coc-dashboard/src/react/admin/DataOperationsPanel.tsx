/**
 * DataOperationsPanel — the admin Data tab: storage backend summary, JSON backup (export / preview / import), and the
 * destructive Danger Zone (wipe).
 *
 * The import preview reads the export file's metadata here, in the browser; wipe is a two-step, token-confirmed flow.
 * That state machine and every button id live here, isolated from the routine settings cards so a change to one
 * high-risk operation can't perturb the other tabs.
 */
import { Suspense, lazy, useCallback, useState } from 'react';
import { getSpaCocClientErrorMessage } from '../api/cocClient';
import { ServerService } from '@plusplusoneplusplus/coc-api';
import { createRpcClient, rpcTargetOf } from '../api/rpc';
import { Spinner } from '../ui';
import { AdminRow, AdminSeg } from './adminControls';
import { useAdminServer } from './adminTarget';
import { tr } from '../../i18n';

const StorageSection = lazy(() => import('./StorageSection'));

/** What an export file holds, read from its metadata. */
export function previewExportFile(payload: unknown): { valid: true; lines: string[] } | { valid: false; error: string } {
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
        return { valid: false, error: tr('admin.payloadMustBeANonNull') };
    }
    const file = payload as { metadata?: { processCount?: unknown; workspaceCount?: unknown }; processes?: unknown };
    if (typeof file.metadata !== 'object' || file.metadata === null || !Array.isArray(file.processes)) {
        return { valid: false, error: tr('admin.notACoCExportFile') };
    }
    const lines: string[] = [];
    if (typeof file.metadata.processCount === 'number') lines.push(tr('admin.processesProcessCount', { processCount: file.metadata.processCount }));
    if (typeof file.metadata.workspaceCount === 'number') lines.push(tr('admin.workspacesWorkspaceCount', { workspaceCount: file.metadata.workspaceCount }));
    return { valid: true, lines: lines.length ? lines : [tr('admin.processesCount', { count: file.processes.length })] };
}

export interface DataOperationsPanelProps {
    addToast: (message: string, type: 'success' | 'error') => void;
    /** Called after a successful import or wipe so the host can refresh stats. */
    onDataChanged: () => void;
}

export function DataOperationsPanel({ addToast, onDataChanged }: DataOperationsPanelProps) {
    const adminServer = useAdminServer();
    const [exportStatus, setExportStatus] = useState<string>('');
    const [importFile, setImportFile] = useState<File | null>(null);
    const [importMode, setImportMode] = useState<'replace' | 'merge'>('replace');
    const [importPreview, setImportPreview] = useState<string | null>(null);
    const [importStatus, setImportStatus] = useState<string>('');
    const [wipeConfirming, setWipeConfirming] = useState(false);
    const [wipeStatus, setWipeStatus] = useState<string>('');
    const [wipePreview, setWipePreview] = useState<string | null>(null);

    const handleExport = useCallback(async () => {
        setExportStatus(tr('admin.exporting'));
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
            setExportStatus(tr('admin.exportedSuccessfully'));
        } catch (err: unknown) {
            setExportStatus(tr('admin.exportFailedErr', { err: getSpaCocClientErrorMessage(err, tr('admin.networkError')) }));
        }
    }, [adminServer]);

    const handlePreviewImport = useCallback(async () => {
        if (!importFile) { setImportStatus(tr('admin.pleaseSelectAJsonFileFirst')); return; }
        setImportStatus(tr('admin.loadingPreview'));
        try {
            const text = await importFile.text();
            const preview = previewExportFile(JSON.parse(text));
            if (!preview.valid) {
                setImportPreview(tr('admin.previewFailedError', { error: preview.error }));
                setImportStatus(tr('admin.previewFailed'));
                return;
            }
            setImportPreview(preview.lines.join('\n'));
            setImportStatus(tr('admin.previewLoaded'));
        } catch (err: unknown) {
            if (err instanceof SyntaxError) {
                setImportPreview(null);
                setImportStatus(tr('admin.invalidJsonFile'));
            } else {
                setImportPreview(tr('admin.previewFailedErr', { err: getSpaCocClientErrorMessage(err, tr('admin.invalidFile')) }));
                setImportStatus(tr('admin.previewFailed'));
            }
        }
    }, [importFile]);

    const handleImport = useCallback(async () => {
        if (!importFile) { setImportStatus(tr('admin.pleaseSelectAJsonFileFirst')); return; }
        let payload: unknown;
        try {
            const text = await importFile.text();
            payload = JSON.parse(text);
        } catch (err: unknown) {
            setImportStatus(tr('admin.importFailedErr', { err: getSpaCocClientErrorMessage(err, tr('admin.invalidJsonFile')) }));
            return;
        }
        setImportStatus(tr('admin.importing'));
        try {
            await adminServer.client.admin.importData(payload, { mode: importMode });
            setImportStatus(tr('admin.importComplete'));
            addToast(tr('admin.importComplete2'), 'success');
            onDataChanged();
        } catch (err: unknown) {
            setImportStatus(tr('admin.importFailedErr', { err: getSpaCocClientErrorMessage(err, tr('admin.networkError')) }));
        }
    }, [adminServer, importFile, importMode, addToast, onDataChanged]);

    const handlePreviewWipe = useCallback(async () => {
        try {
            const { server } = await createRpcClient(ServerService, rpcTargetOf(adminServer.client)).getServer({ readMask: { paths: ['data_stats'] } });
            const data = server?.dataStats?.stats;
            if (!data) throw new Error('no data stats');
            setWipePreview([
                tr('admin.processesProcesses', { processes: data.processes }),
                tr('admin.workspacesWorkspaces', { workspaces: data.workspaces }),
                tr('admin.queueTasksQueues', { queues: data.queues }),
                tr('admin.schedulesSchedules', { schedules: data.schedules }),
                tr('admin.gitOperationsGitOps', { gitOps: data.gitOps }),
                tr('admin.repoPreferencesRepoPreferences', { repoPreferences: data.repoPreferences }),
            ].join('\n'));
        } catch {
            setWipePreview(tr('admin.failedToLoadPreview'));
        }
    }, [adminServer]);

    const handleWipeStep1 = useCallback(() => {
        setWipeConfirming(true);
        setWipeStatus('');
    }, []);

    const handleWipeConfirm = useCallback(async () => {
        if (!wipeConfirming) return;
        setWipeStatus(tr('admin.wipingData'));
        try {
            await createRpcClient(ServerService, rpcTargetOf(adminServer.client)).wipeData({});
            setWipeStatus(tr('admin.dataWipedSuccessfully'));
            addToast(tr('admin.dataWiped'), 'success');
            setWipeConfirming(false);
            onDataChanged();
        } catch (err: unknown) {
            setWipeStatus(tr('admin.wipeFailedErr', { err: getSpaCocClientErrorMessage(err, tr('admin.networkError')) }));
        }
    }, [adminServer, wipeConfirming, addToast, onDataChanged]);

    const handleWipeCancel = useCallback(() => {
        setWipeConfirming(false);
        setWipeStatus(tr('admin.cancelled'));
    }, []);

    return (
        <>
            <section className="ar-card">
                <div style={{ padding: 4 }}>
                    <Suspense fallback={<div className="ar-section ar-hstack ar-muted"><Spinner size="sm" />{' '}{tr('common.loading')}</div>}>
                        <StorageSection />
                    </Suspense>
                </div>
            </section>

            <section className="ar-card">
                <header className="ar-card-head">
                    <div className="min-w-0 flex-1">
                        <h3>{tr('admin.backup')}</h3>
                        <p className="ar-card-desc">{tr('admin.exportEverythingAsJsonOrRestore')}</p>
                    </div>
                </header>
                <div className="ar-card-body">
                    <AdminRow
                        name={tr('admin.exportAllData')}
                        hint={tr('admin.includesProcessesWorkspacesAndPreferencesTokens')}
                    >
                        <button id="admin-export-btn" type="button" className="ar-btn ar-btn-secondary ar-btn-sm" onClick={handleExport}>
                            {tr('admin.exportJson')}
                        </button>
                        {exportStatus && <span id="admin-export-status" className="ar-muted" style={{ fontSize: 12 }}>{exportStatus}</span>}
                    </AdminRow>
                    <AdminRow
                        name={tr('admin.importFromJson')}
                        hint={tr('admin.replaceWipesExistingRowsMergeAdds')}
                    >
                        <div className="ar-hstack">
                            <AdminSeg<'replace' | 'merge'>
                                value={importMode}
                                onChange={setImportMode}
                                aria-label={tr('admin.importMode')}
                                options={[
                                    { value: 'replace', label: tr('admin.replace'), testId: 'import-mode-replace' },
                                    { value: 'merge', label: tr('admin.merge'), testId: 'import-mode-merge' },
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
                            <button id="admin-import-preview-btn" type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={handlePreviewImport}>{tr('admin.preview')}</button>
                            <button id="admin-import-btn" type="button" className="ar-btn ar-btn-primary ar-btn-sm" onClick={handleImport}>{tr('admin.import')}</button>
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
                        <h3>{tr('admin.dangerZone')}</h3>
                        <p className="ar-card-desc">{tr('admin.permanentDestructiveOperationsAlwaysPreviewBefore')}</p>
                    </div>
                    <div className="ar-badge-row">
                        <span className="ar-badge ar-badge-danger">{tr('admin.irreversible')}</span>
                    </div>
                </header>
                <div className="ar-card-body">
                    <AdminRow
                        name={tr('admin.eraseEverything')}
                        hint={tr('admin.deletesEveryProcessConversationAndWorkspace')}
                    >
                        <button id="admin-preview-wipe" type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={handlePreviewWipe}>{tr('admin.preview')}</button>
                        {!wipeConfirming ? (
                            <button id="admin-wipe-btn" type="button" className="ar-btn ar-btn-danger-outline ar-btn-sm" onClick={handleWipeStep1}>{tr('admin.wipeData')}</button>
                        ) : (
                            <>
                                <button id="admin-wipe-confirm" type="button" className="ar-btn ar-btn-danger ar-btn-sm" onClick={handleWipeConfirm}>{adminServer.label ? tr('admin.confirmWipeOnLabel', { label: adminServer.label }) : tr('admin.confirmWipe')}</button>
                                <button id="admin-wipe-cancel" type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={handleWipeCancel}>{tr('common.cancel')}</button>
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

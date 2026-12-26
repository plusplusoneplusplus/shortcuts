import { Dialog, Button } from '../../../ui';
import type { TreeEntry } from './types';
import { tr } from '../../../../i18n';

export interface ExplorerDeleteDialogProps {
    entry: TreeEntry;
    workspaceId: string;
    pending: boolean;
    blockedPaths: readonly string[];
    error: string | null;
    onConfirm: () => void;
    onCancel: () => void;
}

export function ExplorerDeleteDialog({
    entry, workspaceId, pending, blockedPaths, error, onConfirm, onCancel,
}: ExplorerDeleteDialogProps) {
    const blocked = blockedPaths.length > 0;
    return (
        <Dialog
            open
            trapFocus
            title={blocked ? tr('repoDetail.cannotDeleteUnsavedFiles') : tr('repoDetail.permanentlyDelete')}
            id="explorer-delete-dialog"
            disableClose={pending}
            onClose={() => { if (!pending) onCancel(); }}
            footer={
                <div className="flex flex-wrap justify-end gap-2">
                    <button
                        type="button"
                        data-dialog-initial-focus
                        disabled={pending}
                        onClick={onCancel}
                        className="rounded border border-[#c8c8c8] px-3 py-2 text-sm disabled:opacity-50 dark:border-line-dark-strong"
                    >{tr('common.cancel')}</button>
                    <Button variant="danger" onClick={onConfirm} disabled={blocked || pending} loading={pending}>
                        {pending ? tr('repoDetail.deleting') : tr('repoDetail.deletePermanently')}
                    </Button>
                </div>
            }
        >
            <div className="flex flex-col gap-3">
                <p className="text-xs text-ink-faint break-all">{tr('repoDetail.workspaceWorkspaceId', { workspaceId })}</p>
                <p className="font-mono text-sm break-all" data-testid="explorer-delete-path">{entry.path}</p>
                <p>{tr('repoDetail.thisDeletionIsPermanentAndCannot')}</p>
                {entry.type === 'dir' && <p>{tr('repoDetail.deletingThisFolderRemovesAllIts')}</p>}
                <p className="text-xs text-ink-faint">
                    {tr('repoDetail.unsavedEditProtectionAppliesToThis')}
                </p>
                {blocked && (
                    <div role="alert">
                        <p>{tr('repoDetail.saveOrDiscardChangesAndWait')}</p>
                        <ul className="max-h-40 overflow-auto">
                            {blockedPaths.map(path => <li key={path} className="break-all font-mono text-xs">{path}</li>)}
                        </ul>
                    </div>
                )}
                {pending && <p role="status">{tr('repoDetail.deletingTheSelectedEntry')}</p>}
                {error && <p role="alert" className="text-danger dark:text-danger-dark break-words">{error}</p>}
            </div>
        </Dialog>
    );
}

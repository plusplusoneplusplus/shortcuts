import { useState } from 'react';
import { Dialog } from '../../ui/Dialog';
import { Button } from '../../ui/Button';
import { tr, type MessageKey } from '../../../i18n';
import { MERGE_METHODS, type MergeMethod } from './pr-merge-utils';

const METHOD_LABELS: Record<MergeMethod, MessageKey> = {
    squash: 'pullRequests.squashAndMerge',
    merge: 'pullRequests.mergeCommit',
    rebase: 'pullRequests.rebaseAndMerge',
};

export interface PrMergeDialogProps {
    open: boolean;
    number?: number;
    title: string;
    sourceBranch: string;
    targetBranch: string;
    pending: boolean;
    /** The server's own reason for refusing. */
    error: string | null;
    /** The provider took the merge and finishes it shortly. */
    finishing: boolean;
    onConfirm: (options: { method: MergeMethod; deleteSourceBranch: boolean }) => void;
    onClose: () => void;
}

/** Asks before merging: names the pull request and lets the reader pick the method. */
export function PrMergeDialog({ open, number, title, sourceBranch, targetBranch, pending, error, finishing, onConfirm, onClose }: PrMergeDialogProps) {
    const [method, setMethod] = useState<MergeMethod>('squash');
    const [deleteSourceBranch, setDeleteSourceBranch] = useState(false);
    const name = number != null ? `#${number} ${title}` : title;
    return (
        <Dialog
            id="pr-merge-dialog"
            open={open}
            onClose={pending ? () => {} : onClose}
            title={tr('pullRequests.mergePullRequest')}
            disableClose={pending}
            footer={
                <>
                    <Button variant="secondary" data-testid="pr-merge-cancel" onClick={onClose} disabled={pending}>
                        {finishing ? tr('common.close') : tr('common.cancel')}
                    </Button>
                    <Button variant="primary" data-testid="pr-merge-confirm" onClick={() => onConfirm({ method, deleteSourceBranch })} disabled={pending || finishing}>
                        {pending ? tr('pullRequests.merging') : tr('pullRequests.merge')}
                    </Button>
                </>
            }
        >
            <div className="space-y-3 text-[13px]" data-testid="pr-merge-body">
                <p data-testid="pr-merge-summary">{tr('pullRequests.mergeConfirm', { name, method: tr(METHOD_LABELS[method]), target: targetBranch })}</p>
                <p className="font-mono text-[12px] text-gray-500 dark:text-gray-400">{sourceBranch} → {targetBranch}</p>
                <label className="flex items-center gap-2">
                    <span>{tr('pullRequests.mergeMethod')}</span>
                    <select
                        value={method}
                        onChange={event => setMethod(event.target.value as MergeMethod)}
                        disabled={pending || finishing}
                        data-testid="pr-merge-method"
                        className="rounded border border-gray-300 bg-white px-2 py-1 dark:border-gray-600 dark:bg-gray-900"
                    >
                        {MERGE_METHODS.map(value => <option key={value} value={value}>{tr(METHOD_LABELS[value])}</option>)}
                    </select>
                </label>
                <label className="flex items-center gap-2">
                    <input
                        type="checkbox"
                        checked={deleteSourceBranch}
                        onChange={event => setDeleteSourceBranch(event.target.checked)}
                        disabled={pending || finishing}
                        data-testid="pr-merge-delete-branch"
                    />
                    <span>{tr('pullRequests.deleteBranchAfterMerge')}</span>
                </label>
                {finishing && <p role="status" data-testid="pr-merge-finishing">{tr('pullRequests.mergeStarted')}</p>}
                {error && <div role="alert" data-testid="pr-merge-error" className="text-[12px] text-[#dc2626]">{error}</div>}
            </div>
        </Dialog>
    );
}

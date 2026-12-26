import { Dialog } from '../../../ui/Dialog';
import { Button } from '../../../ui/Button';
import { tr } from '../../../../i18n';

export interface DeleteChatConfirmDialogProps {
    open: boolean;
    /** In-flight state while the delete (or archive-instead) request runs. */
    pending?: boolean;
    /** The owning server's refusal, shown in the dialog so the user can retry or cancel. */
    error?: string | null;
    onConfirm: () => void;
    onCancel: () => void;
    /** Offers "Archive instead"; omit when the chat is already archived. */
    onArchiveInstead?: () => void;
}

/** Confirmation for the chat header's Delete action. */
export function DeleteChatConfirmDialog({ open, pending = false, error, onConfirm, onCancel, onArchiveInstead }: DeleteChatConfirmDialogProps) {
    return (
        <Dialog
            id="delete-chat-confirm-dialog"
            open={open}
            onClose={pending ? () => {} : onCancel}
            title={tr('chat.deleteChat2')}
            disableClose={pending}
            footer={
                <>
                    <Button variant="secondary" id="delete-chat-cancel-btn" onClick={onCancel} disabled={pending}>
                        {tr('common.cancel')}
                    </Button>
                    {onArchiveInstead && (
                        <Button variant="secondary" id="delete-chat-archive-btn" onClick={onArchiveInstead} disabled={pending}>
                            {tr('chat.archiveInstead')}
                        </Button>
                    )}
                    <Button variant="danger" id="delete-chat-confirm-btn" onClick={onConfirm} disabled={pending}>
                        {pending ? tr('common.deleting') : tr('common.delete')}
                    </Button>
                </>
            }
        >
            <div className="space-y-2" data-testid="delete-chat-confirm-body">
                <p>
                    {tr('chat.thisPermanentlyDeletesTheChatAnd')}
                </p>
                <p className="text-ink-faint">
                    {tr('chat.filesBranchesCommitsAndPullRequests')}
                </p>
                {error && <div role="alert" className="text-[12px] text-[#dc2626]">{error}</div>}
            </div>
        </Dialog>
    );
}

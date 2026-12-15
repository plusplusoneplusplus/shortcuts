import { Dialog } from '../../../ui/Dialog';
import { Button } from '../../../ui/Button';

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

/**
 * Confirmation for the chat header's Delete action. States what the server's
 * delete removes (the chat, its history and the chats it started) and what it
 * keeps (files, branches, commits, pull requests).
 */
export function DeleteChatConfirmDialog({ open, pending = false, error, onConfirm, onCancel, onArchiveInstead }: DeleteChatConfirmDialogProps) {
    return (
        <Dialog
            id="delete-chat-confirm-dialog"
            open={open}
            onClose={pending ? () => {} : onCancel}
            title="Delete chat?"
            disableClose={pending}
            footer={
                <>
                    <Button variant="secondary" id="delete-chat-cancel-btn" onClick={onCancel} disabled={pending}>
                        Cancel
                    </Button>
                    {onArchiveInstead && (
                        <Button variant="secondary" id="delete-chat-archive-btn" onClick={onArchiveInstead} disabled={pending}>
                            Archive instead
                        </Button>
                    )}
                    <Button variant="danger" id="delete-chat-confirm-btn" onClick={onConfirm} disabled={pending}>
                        {pending ? 'Deleting…' : 'Delete'}
                    </Button>
                </>
            }
        >
            <div className="space-y-2" data-testid="delete-chat-confirm-body">
                <p>
                    This permanently deletes the chat and its history, and any chats it started. You can't undo this.
                </p>
                <p className="text-[#848484]">
                    Files, branches, commits and pull requests are not touched.
                </p>
                {error && <div role="alert" className="text-[12px] text-[#dc2626]">{error}</div>}
            </div>
        </Dialog>
    );
}

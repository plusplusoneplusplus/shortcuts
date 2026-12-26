import { Dialog } from '../../../ui/Dialog';
import { Button } from '../../../ui/Button';
import { tr } from '../../../../i18n';
import { Tr } from '../../../../i18n/Tr';

export interface RewindConfirmDialogProps {
    /** Whether the dialog is shown (i.e. a rewind target turn is selected). */
    open: boolean;
    /** In-flight state while the rewind request runs — disables both actions. */
    pending?: boolean;
    onConfirm: () => void;
    onCancel: () => void;
}

/**
 * Confirmation for the destructive "Rewind to here" action.
 *
 * Rewinding permanently discards the target user message and every turn after it from the conversation history — chat
 * history only; workspace files, git state, and code edits are NOT reverted.
 */
export function RewindConfirmDialog({ open, pending = false, onConfirm, onCancel }: RewindConfirmDialogProps) {
    return (
        <Dialog
            id="rewind-confirm-dialog"
            open={open}
            onClose={pending ? () => {} : onCancel}
            title={tr('chat.rewindConversation')}
            disableClose={pending}
            footer={
                <>
                    <Button variant="secondary" id="rewind-cancel-btn" onClick={onCancel} disabled={pending}>
                        {tr('common.cancel')}
                    </Button>
                    <Button variant="danger" id="rewind-confirm-btn" onClick={onConfirm} disabled={pending}>
                        {pending ? tr('chat.rewinding') : tr('chat.rewind')}
                    </Button>
                </>
            }
        >
            <div className="space-y-2">
                <p><Tr k="chat.thisPermanentlyDiscardsThisMessageAnd" tags={{ b: <strong /> }} /></p>
                <p className="text-ink-faint">
                    {tr('chat.chatHistoryOnlyYourWorkspaceFiles')}
                </p>
            </div>
        </Dialog>
    );
}

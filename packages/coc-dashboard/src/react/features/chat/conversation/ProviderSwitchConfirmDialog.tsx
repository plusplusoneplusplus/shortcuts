import { Dialog } from '../../../ui/Dialog';
import { Button } from '../../../ui/Button';
import type { ConcreteChatProvider } from '../../../utils/providerSelection';
import { tr } from '../../../../i18n';

const PROVIDER_LABELS: Record<ConcreteChatProvider, string> = {
    copilot: 'Copilot',
    codex: 'Codex',
    claude: 'Claude',
    freehand: 'Freehand',
};

export interface ProviderSwitchConfirmDialogProps {
    source: ConcreteChatProvider;
    target: ConcreteChatProvider | null;
    onConfirm: () => void;
    onCancel: () => void;
}

export function ProviderSwitchConfirmDialog({ source, target, onConfirm, onCancel }: ProviderSwitchConfirmDialogProps) {
    const sourceLabel = PROVIDER_LABELS[source];
    const targetLabel = target ? PROVIDER_LABELS[target] : '';
    return (
        <Dialog
            id="provider-switch-confirm-dialog"
            open={target !== null}
            onClose={onCancel}
            title={tr('chat.switchFromSourceLabelToTargetLabel', { sourceLabel, targetLabel })}
            footer={
                <>
                    <Button variant="secondary" data-testid="provider-switch-cancel" onClick={onCancel}>{tr('common.cancel')}</Button>
                    <Button variant="primary" data-testid="provider-switch-confirm" onClick={onConfirm}>
                        {tr('chat.switchToTargetLabel', { targetLabel })}
                    </Button>
                </>
            }
        >
            <div
                className="space-y-3"
                role="alertdialog"
                aria-label={tr('chat.switchFromSourceLabelToTargetLabelThis', { sourceLabel, targetLabel })}
            >
                <p>
                    {tr('chat.thisStartsANewTargetLabelSession', { targetLabel })}
                </p>
                <p>
                    {tr('chat.someEarlierDetailsToolResultsImages')}
                </p>
                <p>
                    {tr('chat.yourVisibleChatHistoryWorkspaceFiles')}
                </p>
            </div>
        </Dialog>
    );
}

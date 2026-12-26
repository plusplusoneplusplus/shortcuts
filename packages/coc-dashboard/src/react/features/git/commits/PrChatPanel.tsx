/** PrChatPanel — AI chat panel for pull request review in the pop-out window. */

import { usePrChatBinding } from '../hooks/usePrChatBinding';
import { ReviewChatPanel } from '../reviewChat/ReviewChatPanel';
import { tr } from '../../../../i18n';

export interface PrChatPanelProps {
    workspaceId: string;
    sourceSelectionId?: string;
    newChatSeedDestinationId?: string;
    prId: string;
    /** Currently selected file path in the pop-out (for context). */
    filePath?: string;
    /** Repo identifier the PR belongs to (may differ from workspaceId). */
    repoId?: string;
    /** PR title — forwarded to the AI framing sentence. */
    prTitle?: string;
    onClose: () => void;
    hideEmptyHeader?: boolean;
}

export function PrChatPanel({ workspaceId, sourceSelectionId, newChatSeedDestinationId, prId, filePath, repoId, prTitle, onClose, hideEmptyHeader }: PrChatPanelProps) {
    const binding = usePrChatBinding({ workspaceId, prId, filePath, repoId, prTitle });
    return (
        <ReviewChatPanel
            workspaceId={workspaceId}
            sourceSelectionId={sourceSelectionId}
            newChatSeedDestinationId={newChatSeedDestinationId}
            target={{ type: 'pr', workspaceId, repoId, prId }}
            binding={binding}
            header={{
                title: tr('git.prChat'),
                badge: `#${prId}`,
                extra: filePath && (
                    <span className="text-[10px] text-ink-faint truncate max-w-[200px]" title={filePath}>
                        · {filePath.split('/').pop()}
                    </span>
                ),
            }}
            hideEmptyHeader={hideEmptyHeader}
            composer={{
                heroTitle: tr('git.chatAboutThisPr'),
                heroDescription: tr('git.askQuestionsAboutTheChanges'),
                placeholder: tr('git.askAboutThisPrOrType'),
                sourceLabel: tr('git.prReviewChatComposer'),
            }}
            chatTitle={tr('git.prChatPrId', { prId })}
            testIdPrefix="pr-chat"
            onClose={onClose}
        />
    );
}

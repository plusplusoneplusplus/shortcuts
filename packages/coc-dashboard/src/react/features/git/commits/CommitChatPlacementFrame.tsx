import { useCallback, useRef } from 'react';
import { CommitChatPanel, type BindExistingChatFn } from './CommitChatPanel';
import { ReviewChatPlacementFrame } from '../reviewChat/ReviewChatPlacementFrame';
import type { CommitChatPresentation } from './commitChatPlacement';
import { tr } from '../../../../i18n';

export interface CommitChatPlacementFrameProps {
    workspaceId: string;
    sourceSelectionId?: string;
    newChatSeedDestinationId?: string;
    commitHash: string;
    commitMessage?: string;
    presentation: CommitChatPresentation;
    onClose: () => void;
    isMinimized?: boolean;
    onMinimize?: () => void;
    onRestore?: () => void;
    onPin?: () => void;
    onUnpin?: () => void;
}

export function CommitChatPlacementFrame({
    workspaceId,
    sourceSelectionId,
    newChatSeedDestinationId,
    commitHash,
    commitMessage,
    presentation,
    onClose,
    isMinimized,
    onMinimize,
    onRestore,
    onPin,
    onUnpin,
}: CommitChatPlacementFrameProps) {
    const bindExistingChatRef = useRef<BindExistingChatFn | null>(null);

    const handleDropExistingChat = useCallback(async (processId: string) => {
        await bindExistingChatRef.current?.(processId);
    }, []);

    return (
        <ReviewChatPlacementFrame
            title={tr('git.commitChat2')}
            identifier={commitHash.slice(0, 7)}
            presentation={presentation}
            onClose={onClose}
            isMinimized={isMinimized}
            onMinimize={onMinimize}
            onRestore={onRestore}
            onPin={onPin}
            onUnpin={onUnpin}
            testIdPrefix="commit-chat"
            onDropExistingChat={handleDropExistingChat}
            dropWorkspaceId={workspaceId}
        >
            <CommitChatPanel
                sourceSelectionId={sourceSelectionId}
                newChatSeedDestinationId={newChatSeedDestinationId}
                workspaceId={workspaceId}
                commitHash={commitHash}
                commitMessage={commitMessage}
                onClose={onClose}
                hideEmptyHeader
                bindExistingChatRef={bindExistingChatRef}
            />
        </ReviewChatPlacementFrame>
    );
}

import { useEffect } from 'react';
import type { MutableRefObject } from 'react';
import { useCommitChatBinding } from '../hooks/useCommitChatBinding';
import { ReviewChatPanel } from '../reviewChat/ReviewChatPanel';
import { tr } from '../../../../i18n';

/** Rebinds this commit to an existing conversation. Resolves false on failure. */
export type BindExistingChatFn = (processIdOrTaskId: string) => Promise<boolean>;

export interface CommitChatPanelProps {
    workspaceId: string;
    sourceSelectionId?: string;
    newChatSeedDestinationId?: string;
    commitHash: string;
    commitMessage?: string;
    onClose: () => void;
    hideEmptyHeader?: boolean;
    /**
     * Filled with this panel's rebind action while mounted, so the surrounding lens frame can own the drop target
     * without a second binding hook (which would fetch twice and swap only its own copy of the state).
     */
    bindExistingChatRef?: MutableRefObject<BindExistingChatFn | null>;
}

export function CommitChatPanel({ workspaceId, sourceSelectionId, newChatSeedDestinationId, commitHash, commitMessage, onClose, hideEmptyHeader, bindExistingChatRef }: CommitChatPanelProps) {
    const binding = useCommitChatBinding({ workspaceId, commitHash, commitMessage });
    const { bindExistingChat } = binding;

    useEffect(() => {
        if (!bindExistingChatRef) return;
        bindExistingChatRef.current = bindExistingChat;
        return () => { bindExistingChatRef.current = null; };
    }, [bindExistingChatRef, bindExistingChat]);

    const commitLabel = commitHash.slice(0, 7);
    return (
        <ReviewChatPanel
            workspaceId={workspaceId}
            sourceSelectionId={sourceSelectionId}
            newChatSeedDestinationId={newChatSeedDestinationId}
            target={{ type: 'commit', workspaceId, commitHash }}
            binding={binding}
            header={{ title: tr('git.commitChat'), badge: commitLabel }}
            hideEmptyHeader={hideEmptyHeader}
            composer={{
                heroTitle: tr('git.chatAboutThisCommit'),
                heroDescription: `${commitLabel}${commitMessage ? ` · ${commitMessage}` : ''}`,
                placeholder: tr('git.askAboutThisCommitOrType'),
                sourceLabel: tr('git.commitChatComposer'),
            }}
            chatTitle={tr('git.commitChatCommitLabel', { commitLabel })}
            testIdPrefix="commit-chat"
            onClose={onClose}
        />
    );
}

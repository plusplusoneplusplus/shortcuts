/**
 * PullRequestChatPanel — side-by-side AI chat for a pull request.
 */

import { usePullRequestChatBinding } from './hooks/usePullRequestChatBinding';
import { ReviewChatPanel } from '../git/reviewChat/ReviewChatPanel';
import { tr } from '../../../i18n';

export interface PullRequestChatPanelProps {
    workspaceId: string;
    /** Remote URL used to resolve the origin-scoped PR chat binding. */
    remoteUrl?: string | null;
    /** Stringified PR identifier — stable per provider (GitHub PR number, ADO PR ID). */
    prId: string;
    prNumber?: number;
    prTitle?: string;
    /** Repo identifier the PR belongs to (typically equal to workspaceId). */
    repoId?: string;
    onClose: () => void;
    hideEmptyHeader?: boolean;
}

export function PullRequestChatPanel({
    workspaceId,
    remoteUrl,
    prId,
    prNumber,
    prTitle,
    repoId,
    onClose,
    hideEmptyHeader,
}: PullRequestChatPanelProps) {
    const binding = usePullRequestChatBinding({ workspaceId, remoteUrl, prId, prNumber, prTitle, repoId });
    const prLabel = prNumber != null ? `#${prNumber}` : prId;
    return (
        <ReviewChatPanel
            workspaceId={workspaceId}
            target={{ type: 'pr', workspaceId, repoId, prId }}
            binding={binding}
            header={{ title: tr('pullRequests.prChat'), badge: prLabel }}
            hideEmptyHeader={hideEmptyHeader}
            composer={{
                heroTitle: tr('pullRequests.chatAboutThisPr'),
                heroDescription: `${prLabel}${prTitle ? ` · ${prTitle}` : ''}`,
                placeholder: tr('pullRequests.askAboutThisPullRequestOr'),
                sourceLabel: tr('pullRequests.prChatComposer'),
            }}
            chatTitle={tr('pullRequests.prChatPrLabel', { prLabel })}
            testIdPrefix="pr-chat"
            onClose={onClose}
        />
    );
}

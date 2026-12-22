import type { DiffComment } from '../../../../comments/diff-comment-types';
import { formatDiffCommentsPrompt, formatReviewCommentsPrompt, unresolvedReviewComments, type DiffCommentPromptContext, type ReviewCommentScope } from '../../../utils/diffCommentPrompt';
import { useCurrentChatSend } from '../../repo-detail/unified-right-panel/currentChatSend';
import { tr } from '../../../../i18n';

/** Reuse the copy formatters, retaining the source repo when reviewing a group member. */
export function useSendReviewComments(
    workspaceId: string,
    comments: readonly DiffComment[],
    context: DiffCommentPromptContext | ReviewCommentScope | null,
) {
    const chat = useCurrentChatSend();
    return {
        sendDisabledReason: chat.disabledReason,
        confirmAutopilotBeforeSend: chat.requiresAutopilotConfirmation,
        onSendPrompt: async (switchToAutopilot = false) => {
            if (!context || !unresolvedReviewComments(comments).length) throw new Error(tr('git.noUnresolvedCommentsToSend'));
            const prompt = 'kind' in context
                ? formatReviewCommentsPrompt(context, comments)
                : formatDiffCommentsPrompt(context, unresolvedReviewComments(comments));
            await chat.send(`Repository workspace: ${workspaceId}\n\n${prompt}`, switchToAutopilot);
        },
    };
}

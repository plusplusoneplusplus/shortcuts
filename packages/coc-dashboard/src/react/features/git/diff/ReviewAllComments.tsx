/**
 * ReviewAllComments — full-panel list of every comment in one review (branch range or working tree), grouped by file,
 * with CRUD and Copy as prompt.
 */

import { Spinner } from '../../../ui';
import { CommentSidebar } from '../../../tasks/comments/CommentSidebar';
import { useReviewComments, type ReviewCommentScope } from '../hooks/useReviewComments';
import { resolveCloneRoute } from '../../../repos/cloneRegistry';
import { useSendReviewComments } from '../hooks/useSendReviewComments';
import { tr } from '../../../../i18n';

export interface ReviewAllCommentsProps {
    workspaceId: string;
    /** Concrete review owner; omitted uses the workspace's own clone route. */
    attachmentDestinationId?: string;
    scope: ReviewCommentScope;
    title: string;
    /** Prefix for the view's test ids (`-loading`, `-error`, `-sidebar`). */
    testId: string;
}

export function ReviewAllComments(props: ReviewAllCommentsProps) {
    const owner = props.attachmentDestinationId;
    if (owner && owner !== props.workspaceId && resolveCloneRoute(owner).kind === 'unresolved-remote') {
        return <div role="alert" className="px-4 py-4 text-xs" data-testid={`${props.testId}-error`}>{tr('git.gitReviewOwnerIsUnavailable')}</div>;
    }
    return <ReviewAllCommentsBody {...props} />;
}

function ReviewAllCommentsBody({ workspaceId, attachmentDestinationId, scope, title, testId }: ReviewAllCommentsProps) {
    const review = useReviewComments(workspaceId, scope, attachmentDestinationId === workspaceId ? null : attachmentDestinationId);
    const sendComments = useSendReviewComments(workspaceId, review.comments, scope);
    const withComment = (id: string, action: (comment: typeof review.comments[number]) => Promise<void>) => {
        const comment = review.comments.find(c => c.id === id);
        if (comment) void action(comment);
    };

    if (review.loading && review.comments.length === 0) {
        return (
            <div className="flex items-center gap-2 px-4 py-4 text-xs text-ink-faint" data-testid={`${testId}-loading`}>
                <Spinner size="sm" />{' '}{tr('git.loadingComments')}
            </div>
        );
    }

    if (review.error) {
        return (
            <div role="alert" className="px-4 py-4 text-xs text-danger dark:text-danger-dark" data-testid={`${testId}-error`}>
                {review.error}
            </div>
        );
    }

    return (
        <div className="flex flex-col h-full overflow-hidden" data-testid={testId}>
            <div className="px-4 py-2 border-b border-line dark:border-line-dark bg-[#fafafa] dark:bg-panel-dark text-xs font-semibold text-ink-soft dark:text-ink-dark-faint">
                {title}
            </div>
            <CommentSidebar
                comments={review.comments}
                loading={false}
                showFilePath
                groupByFile
                fullWidth
                onResolve={id => withComment(id, review.resolveComment)}
                onUnresolve={id => withComment(id, review.unresolveComment)}
                onDelete={id => withComment(id, review.deleteComment)}
                onEdit={(id, text) => withComment(id, c => review.updateComment(c, { comment: text }))}
                onAskAI={() => undefined}
                onCommentClick={() => undefined}
                onCopyPrompt={review.copyAllCommentsAsPrompt}
                {...sendComments}
                data-testid={`${testId}-sidebar`}
            />
        </div>
    );
}

/** BranchRangeAllComments — right-panel view showing all comments across all branch-range files, grouped by file. */

import { ReviewAllComments } from '../diff/ReviewAllComments';
import { tr } from '../../../../i18n';

export interface BranchRangeAllCommentsProps {
    workspaceId: string;
    /** Concrete review owner; omitted uses the workspace's own clone route. */
    attachmentDestinationId?: string;
    branchLabel: string;
}

export function BranchRangeAllComments({ workspaceId, attachmentDestinationId, branchLabel }: BranchRangeAllCommentsProps) {
    return <ReviewAllComments workspaceId={workspaceId} attachmentDestinationId={attachmentDestinationId}
        scope={{ kind: 'branch-range', label: branchLabel }} title={tr('git.branchChangesBranchLabelAllComments', { branchLabel })} testId="branch-range-all-comments" />;
}

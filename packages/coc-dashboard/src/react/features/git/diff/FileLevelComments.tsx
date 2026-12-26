/**
 * FileLevelComments — whole-file review comments above a file's diff, with the
 * same thread card line comments use. Line viewers never receive these.
 */

import type { ReactNode } from 'react';
import { isFileDiffComment, isLineDiffComment, type DiffComment, type LineDiffComment } from '../../../../comments/diff-comment-types';
import { tr } from '../../../../i18n';

/** Line comments for the diff viewers, file comments for this strip. */
export function splitFileComments(comments: DiffComment[]): { lineComments: LineDiffComment[]; fileComments: DiffComment[] } {
    if (!comments.some(isFileDiffComment)) return { lineComments: comments as LineDiffComment[], fileComments: [] };
    return { lineComments: comments.filter(isLineDiffComment), fileComments: comments.filter(isFileDiffComment) };
}

export function FileLevelComments({ comments, renderCommentThread }: {
    comments: readonly DiffComment[];
    renderCommentThread: (comment: DiffComment) => ReactNode;
}) {
    if (!comments.length) return null;
    return <section aria-label={tr('git.fileComments')} data-testid="file-level-comments"
        className="mb-1 flex flex-col gap-1 border-b border-line pb-1 dark:border-line-dark">
        <span className="px-1 text-[11px] font-medium text-ink-soft dark:text-ink-dark-faint">{tr('git.fileCommentsCount', { count: comments.length })}</span>
        {comments.map(comment => <div key={comment.id} data-file-comment-id={comment.id} className="rounded">{renderCommentThread(comment)}</div>)}
    </section>;
}

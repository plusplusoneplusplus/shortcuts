import { Code, ConnectError } from '@connectrpc/connect';
import {
    ReviewEvent,
    type CreateReviewThreadRequest, type GetCheckLogRequest, type ReplyToReviewThreadRequest, type ResolveReviewThreadRequest,
    type ReviewCommentPosition, type SubmitReviewRequest, type UpdateReviewerRequest,
} from './gen/coc/v1/pull_request_pb';

/** The thread states ResolveReviewThread's `status` takes (Azure DevOps has all of them). */
export const REVIEW_THREAD_STATUSES = ['active', 'resolved', 'wont-fix', 'closed', 'by-design', 'pending'] as const;
export type ReviewThreadStatus = typeof REVIEW_THREAD_STATUSES[number];

/** Whether a thread in this state counts as resolved (done with), not waiting on anyone. */
export function isResolvedThreadStatus(status: string | undefined): boolean {
    return status === 'resolved' || status === 'closed' || status === 'wont-fix' || status === 'by-design';
}

/** The state ResolveReviewThread sets: `status` when given, else from `resolved`. */
export function requestedThreadStatus(req: ResolveReviewThreadRequest): ReviewThreadStatus {
    return (req.status || (req.resolved ? 'resolved' : 'active')) as ReviewThreadStatus;
}

/** GetCheckLog's default and largest tail_lines. */
export const CHECK_LOG_DEFAULT_LINES = 200;
export const CHECK_LOG_MAX_LINES = 5000;

const invalid = (message: string) => new ConnectError(message, Code.InvalidArgument);

function need(value: string, name: string): void {
    if (!value.trim()) {throw invalid(`${name} is required`);}
}

function needNumber(number: number): void {
    if (!(number > 0)) {throw invalid('number is required');}
}

/** InvalidArgument unless the position names a file and a valid line range. */
export function validateReviewCommentPosition(p: ReviewCommentPosition, name = 'position'): void {
    need(p.path, `${name}.path`);
    if (!(p.endLine > 0)) {throw invalid(`${name}.end_line must be a positive line number`);}
    if (p.startLine < 0 || p.startLine > p.endLine) {throw invalid(`${name}.start_line must be between 0 and end_line`);}
}

/**
 * The checks the mock and the real server share for the review-writing RPCs,
 * so both answer InvalidArgument the same way.
 */
export function validateSubmitReview(req: SubmitReviewRequest, options: { requestChangesNeedsBody?: boolean } = {}): void {
    need(req.repoId, 'repo_id');
    needNumber(req.number);
    if (req.event === ReviewEvent.UNSPECIFIED) {throw invalid('event is required');}
    // GitHub refuses REQUEST_CHANGES without a body; an Azure DevOps "wait for
    // author" vote needs none, so the real server leaves this to the provider.
    if ((options.requestChangesNeedsBody ?? true) && req.event === ReviewEvent.REQUEST_CHANGES && !req.body.trim()) {
        // Keep the words "body" and "request changes": the iOS app matches them to ask for a comment.
        throw invalid('body is required to request changes');
    }
    if (req.event === ReviewEvent.COMMENT && !req.body.trim() && req.comments.length === 0) {
        throw invalid('a comment review needs a body or comments');
    }
    req.comments.forEach((c, i) => {
        if (!c.position) {throw invalid(`comments[${i}].position is required`);}
        validateReviewCommentPosition(c.position, `comments[${i}].position`);
        need(c.body, `comments[${i}].body`);
    });
}

export function validateCreateReviewThread(req: CreateReviewThreadRequest): void {
    need(req.repoId, 'repo_id');
    needNumber(req.number);
    need(req.body, 'body');
    if (req.position) {validateReviewCommentPosition(req.position);}
}

export function validateReplyToReviewThread(req: ReplyToReviewThreadRequest): void {
    need(req.repoId, 'repo_id');
    needNumber(req.number);
    need(req.threadId, 'thread_id');
    need(req.body, 'body');
}

export function validateResolveReviewThread(req: ResolveReviewThreadRequest): void {
    need(req.repoId, 'repo_id');
    needNumber(req.number);
    need(req.threadId, 'thread_id');
    if (req.status && !(REVIEW_THREAD_STATUSES as readonly string[]).includes(req.status)) {
        throw invalid(`status must be one of ${REVIEW_THREAD_STATUSES.join(', ')}`);
    }
}

export function validateUpdateReviewer(req: UpdateReviewerRequest): void {
    need(req.repoId, 'repo_id');
    needNumber(req.number);
    need(req.reviewerId, 'reviewer_id');
}

/** Validates the request and answers how many lines to return. */
export function checkLogTailLines(req: GetCheckLogRequest): number {
    need(req.repoId, 'repo_id');
    needNumber(req.number);
    need(req.checkId, 'check_id');
    if (req.tailLines < 0) {throw invalid('tail_lines must not be negative');}
    return Math.min(req.tailLines || CHECK_LOG_DEFAULT_LINES, CHECK_LOG_MAX_LINES);
}

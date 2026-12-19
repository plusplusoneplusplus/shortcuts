import { Code, ConnectError } from '@connectrpc/connect';
import {
    ReviewEvent,
    type CreateReviewCommentRequest, type GetCheckLogRequest, type UpdateReviewThreadRequest,
    type ReviewCommentPosition, type SubmitReviewRequest, type UpdateReviewerRequest,
} from './gen/coc/v1/pull_request_pb';

/** The thread states UpdateReviewThread's `status` takes (Azure DevOps has all of them). */
export const REVIEW_THREAD_STATUSES = ['active', 'resolved', 'wont-fix', 'closed', 'by-design', 'pending'] as const;
export type ReviewThreadStatus = typeof REVIEW_THREAD_STATUSES[number];

/** Whether a thread in this state counts as resolved (done with), not waiting on anyone. */
export function isResolvedThreadStatus(status: string | undefined): boolean {
    return status === 'resolved' || status === 'closed' || status === 'wont-fix' || status === 'by-design';
}

/** The state UpdateReviewThread sets: `status` when masked, else from `resolved`. */
export function requestedThreadStatus(req: UpdateReviewThreadRequest): ReviewThreadStatus {
    const paths = req.updateMask?.paths ?? [];
    if (paths.includes('status')) {return req.thread!.status as ReviewThreadStatus;}
    return req.thread!.resolved ? 'resolved' : 'active';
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

/** InvalidArgument unless this is a well-formed new thread or reply. */
export function validateCreateReviewComment(req: CreateReviewCommentRequest): void {
    need(req.repoId, 'repo_id');
    needNumber(req.number);
    need(req.body, 'body');
    if (!req.parentId && req.position) {validateReviewCommentPosition(req.position);}
}

const THREAD_MASK_PATHS = ['resolved', 'status'];

export function validateUpdateReviewThread(req: UpdateReviewThreadRequest): void {
    need(req.repoId, 'repo_id');
    needNumber(req.number);
    need(req.thread?.id ?? '', 'thread.id');
    const paths = req.updateMask?.paths ?? [];
    if (paths.length === 0) {throw invalid('update_mask is required');}
    const bad = paths.find(p => !THREAD_MASK_PATHS.includes(p));
    if (bad) {throw invalid(`update_mask path ${bad} is not supported; use ${THREAD_MASK_PATHS.join(' or ')}`);}
    if (paths.includes('status') && !(REVIEW_THREAD_STATUSES as readonly string[]).includes(req.thread!.status)) {
        throw invalid(`thread.status must be one of ${REVIEW_THREAD_STATUSES.join(', ')}`);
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

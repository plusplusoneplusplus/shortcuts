/** Shared utilities for pull request list and detail views. */

import { AttentionGroup } from './pr-attention-groups';
import { locale, tr } from '../../../i18n';

export type PrStatus = 'open' | 'closed' | 'merged' | 'draft';

export type ReviewVote = 'approved' | 'approvedWithSuggestions' | 'waitingForAuthor' | 'rejected' | 'noVote';

export interface PrIdentity {
    id?: string | number;
    displayName?: string;
    email?: string;
    avatarUrl?: string;
}

export interface Reviewer {
    identity: PrIdentity;
    vote?: string;
    isRequired?: boolean;
}

export interface ReviewerApprovalSummary {
    total: number;
    approved: Reviewer[];
    waiting: Reviewer[];
    blocked: Reviewer[];
    approvedCount: number;
    waitingCount: number;
    blockedCount: number;
}

export interface PrComment {
    id: string | number;
    author?: PrIdentity;
    body: string;
    createdAt?: string;
    updatedAt?: string;
}

export interface CommentThread {
    id: string | number;
    comments: PrComment[];
    status?: string;
    threadContext?: {
        filePath?: string;
        line?: number;
        startLine?: number;
        endLine?: number;
        side?: 'right' | 'left' | 'unknown';
    };
}

/**
 * Provider-agnostic check status as returned by the dashboard's PullRequestService checks adapter (api/pullRequests).
 */
export type PullRequestCheckStatus =
    | 'pending'
    | 'running'
    | 'success'
    | 'failure'
    | 'cancelled'
    | 'skipped'
    | 'warning'
    | 'unknown';

export type PullRequestCheckSource = 'check' | 'status';

/** Provider-agnostic check / CI status as returned by /checks. */
export interface PullRequestCheck {
    id: string;
    name: string;
    group?: string;
    status: PullRequestCheckStatus;
    source: PullRequestCheckSource;
    description?: string;
    detailsUrl?: string;
    startedAt?: string;
    completedAt?: string;
    durationMs?: number;
}

/** Shape of a single commit as returned by the dashboard's PullRequestService commits adapter (api/pullRequests). */
export interface PullRequestCommit {
    id: string;
    shortId: string;
    message: string;
    subject: string;
    author?: PrIdentity;
    committer?: PrIdentity;
    authoredAt?: string;
    committedAt?: string;
    url?: string;
}

export interface PullRequestDiffStats {
    additions: number;
    deletions: number;
    changedFiles: number;
}

export type QueueRiskBadge = 'low' | 'med' | 'high' | 'unknown';

export interface QueueRiskSignals {
    hasFailingCheck?: boolean;
    hasUnresolvedBlockingThread?: boolean;
}

export interface PullRequestAutoMerge {
    enabled: boolean;
    state: 'not-enabled' | 'armed' | 'queued' | 'blocked';
    enabledBy?: { name: string; email?: string } | null;
    mergeMethod?: 'merge' | 'squash' | 'rebase';
    blockedReason?: string;
}

/** A pull request as the dashboard reads it (PullRequestService answers mapped by api/pullRequests). */
export interface PullRequest {
    id: number | string;
    number?: number;
    title: string;
    description?: string;
    author?: PrIdentity;
    sourceBranch: string;
    targetBranch: string;
    status: PrStatus;
    isDraft?: boolean;
    createdAt: string;
    updatedAt: string;
    mergedAt?: string;
    closedAt?: string;
    url?: string;
    labels?: string[];
    reviewers?: Reviewer[];
    commentCount?: number;
    /** SHA of the PR head commit (scopes review progress and diff caches). */
    headSha?: string;
    baseSha?: string;
    /** Real diff stats enriched by the server for list/detail queue metadata. */
    diffStats?: PullRequestDiffStats;
    /** Auto-merge configuration and state. */
    autoMerge?: PullRequestAutoMerge;
}

export interface StatusBadge {
    emoji: string;
    label: string;
    className: string;
}

export interface GroupBadgeStyle {
    label: string;
    color: string;
    emoji: string;
}

export function prStatusBadge(status: PrStatus | string): StatusBadge {
    switch (status) {
        case 'open':   return { emoji: '🟢', label: tr('common.open'),   className: 'bg-green-100 text-green-800' };
        case 'draft':  return { emoji: '🟡', label: tr('pullRequests.draft'),  className: 'bg-yellow-100 text-yellow-800' };
        case 'merged': return { emoji: '🟣', label: tr('pullRequests.merged'), className: 'bg-purple-100 text-purple-800' };
        case 'closed': return { emoji: '🔴', label: tr('pullRequests.closed'), className: 'bg-red-100 text-red-800' };
        default:       return { emoji: '⚪', label: String(status), className: 'bg-gray-100 text-gray-800' };
    }
}

export function prStatusColor(status: PrStatus | string): string {
    return prStatusBadge(status).className;
}

export function autoMergeBadge(autoMerge?: PullRequestAutoMerge): StatusBadge | null {
    if (!autoMerge?.enabled) return null;

    switch (autoMerge.state) {
        case 'blocked':
            return {
                emoji: '🚫',
                label: tr('pullRequests.autoMergeBlocked'),
                className: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200',
            };
        case 'queued':
            return {
                emoji: '⏳',
                label: tr('pullRequests.autoMergeQueued'),
                className: 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/40 dark:text-yellow-200',
            };
        case 'armed':
            return {
                emoji: '🔄',
                label: tr('pullRequests.autoMergeArmed'),
                className: 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-200',
            };
        default:
            return {
                emoji: '✅',
                label: tr('pullRequests.autoMergeEnabled'),
                className: 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-200',
            };
    }
}

export function normalizeReviewVote(vote?: string | null): string {
    return (vote ?? '').toLowerCase().replace(/[-_\s]/g, '');
}

export function isApprovedReviewerVote(vote?: string | null): boolean {
    const normalized = normalizeReviewVote(vote);
    return normalized === 'approved' || normalized === 'approvedwithsuggestions';
}

export function isBlockedReviewerVote(vote?: string | null): boolean {
    const normalized = normalizeReviewVote(vote);
    return normalized === 'rejected' || normalized === 'waitingforauthor';
}

export function reviewerDisplayName(reviewer: Reviewer): string {
    return reviewer.identity.displayName?.trim() || reviewer.identity.email?.trim() || tr('common.unknown');
}

export function summarizeReviewerApprovals(reviewers: readonly Reviewer[]): ReviewerApprovalSummary {
    const approved: Reviewer[] = [];
    const waiting: Reviewer[] = [];
    const blocked: Reviewer[] = [];

    for (const reviewer of reviewers) {
        if (isApprovedReviewerVote(reviewer.vote)) {
            approved.push(reviewer);
        } else if (isBlockedReviewerVote(reviewer.vote)) {
            blocked.push(reviewer);
        } else {
            waiting.push(reviewer);
        }
    }

    return {
        total: reviewers.length,
        approved,
        waiting,
        blocked,
        approvedCount: approved.length,
        waitingCount: waiting.length,
        blockedCount: blocked.length,
    };
}

export function hasUnresolvedReviewerApproval(reviewers: readonly Reviewer[]): boolean {
    const summary = summarizeReviewerApprovals(reviewers);
    return summary.total > 0 && (summary.waitingCount > 0 || summary.blockedCount > 0);
}

export function getGroupBadgeStyle(group: AttentionGroup): GroupBadgeStyle {
    switch (group) {
        case AttentionGroup.RerunNeeded:
            return { label: tr('pullRequests.rerunNeeded'), color: 'bg-orange-100 text-orange-800', emoji: '🔁' };
        case AttentionGroup.ManualUpdateNeeded:
            return { label: tr('pullRequests.updateNeeded'), color: 'bg-yellow-100 text-yellow-800', emoji: '✏️' };
        case AttentionGroup.ReviewerNudge:
            return { label: tr('pullRequests.nudgeReviewer'), color: 'bg-blue-100 text-blue-800', emoji: '💬' };
        case AttentionGroup.MergeValidation:
            return { label: tr('pullRequests.validateMerge'), color: 'bg-purple-100 text-purple-800', emoji: '✅' };
    }
}

export function reviewVoteIcon(vote?: string | null): { icon: string; label: string } {
    switch (vote) {
        case 'approved': return { icon: '✅', label: tr('pullRequests.approved') };
        case 'approvedWithSuggestions': return { icon: '✅', label: tr('pullRequests.approvedWithSuggestions') };
        case 'waitingForAuthor': return { icon: '⏳', label: tr('pullRequests.waitingForAuthor') };
        case 'rejected': return { icon: '❌', label: tr('pullRequests.rejected') };
        default: return { icon: '⬜', label: tr('pullRequests.noVote') };
    }
}

/** Returns an exact, human-readable timestamp string such as "Jan 2, 2024, 02:00 PM". */
export function formatTimestamp(iso: string | null | undefined): string {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleString(locale, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
    });
}

/**
 * @deprecated Use formatTimestamp instead.
 * Kept for backward compatibility — now returns the same exact timestamp.
 */
export function formatRelativeTime(iso: string | null | undefined): string {
    return formatTimestamp(iso);
}

/** Deterministic queue risk heuristic from real PR diff stats. */
export function deriveQueueRisk(
    diffStats: PullRequestDiffStats | null | undefined,
    signals: QueueRiskSignals = {},
): QueueRiskBadge {
    if (!diffStats) return 'unknown';

    const changedLines = diffStats.additions + diffStats.deletions;
    let risk: QueueRiskBadge;

    if (changedLines < 200) {
        risk = 'low';
    } else if (changedLines <= 800) {
        risk = 'med';
    } else {
        risk = 'high';
    }

    if (!signals.hasFailingCheck && !signals.hasUnresolvedBlockingThread) {
        return risk;
    }

    if (risk === 'low') return 'med';
    if (risk === 'med') return 'high';
    return 'high';
}

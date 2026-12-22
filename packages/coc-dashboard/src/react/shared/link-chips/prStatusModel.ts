/**
 * PR hover card — review and merge status lines. Pure, no I/O.
 *
 * Both GitHub and Azure DevOps PRs reach the dashboard in the same canonical shape (PullRequestService): reviewers
 * with a vote, a mergeability state and an auto-merge (GitHub) / auto-complete (Azure DevOps) state. These helpers
 * turn them into the one-line summaries the card shows while a PR is open.
 */
import type { CiTone } from './PrHoverCard';
import type { CheckStatusSummary } from '../../features/pull-requests/PrChecksSummary';
import { tr } from '../../../i18n';

/** One line of CI state, or null when the PR has no checks. Failures win, then running. */
export function ciLabel(checks: CheckStatusSummary | null): { text: string; tone: CiTone } | null {
    if (!checks || checks.total === 0) {return null;}
    if (checks.failing > 0) {return { text: checks.failing === 1 ? tr('shared.n1CheckFailing') : tr('shared.failingChecksFailing', { failing: checks.failing }), tone: 'fail' };}
    if (checks.pending > 0) {return { text: tr('shared.checksRunning'), tone: 'running' };}
    if (checks.passing > 0) {return { text: tr('shared.checksPassing'), tone: 'pass' };}
    return null;
}

/** A status line's tone: the CI tones, or `neutral` for plain information. */
export type PrStatusTone = CiTone | 'neutral';

export interface PrStatusLine {
    text: string;
    tone: PrStatusTone;
}

/** A reviewer as `listReviewers` returns it (GitHub reviews or Azure DevOps votes). */
export interface PrReviewerLike {
    identity?: { id?: string | number; displayName?: string; login?: string };
    vote?: string;
    isRequired?: boolean;
}

function reviewerKey(r: PrReviewerLike, index: number): string {
    const id = r.identity?.id;
    return id !== undefined && id !== '' ? String(id) : r.identity?.login || r.identity?.displayName || `#${index}`;
}

/**
 * One entry per reviewer, with the vote that stands. GitHub lists every review in order (a comment-only review has no
 * vote and does not undo an approval), Azure DevOps lists each reviewer once.
 */
export function latestVotes(reviewers: readonly PrReviewerLike[]): PrReviewerLike[] {
    const byKey = new Map<string, PrReviewerLike>();
    reviewers.forEach((r, i) => {
        const key = reviewerKey(r, i);
        const prev = byKey.get(key);
        const voted = !!r.vote && r.vote !== 'no-vote';
        if (!prev || voted) {
            byKey.set(key, { ...r, isRequired: (prev?.isRequired ?? false) || (r.isRequired ?? false) });
        }
    });
    return [...byKey.values()];
}

const nameOf = (r: PrReviewerLike) => r.identity?.displayName || r.identity?.login || 'a reviewer';

/**
 * The review line: changes requested wins, then waiting for the author, then
 * a required reviewer who has not approved, then approvals.
 */
export function reviewLine(reviewers: readonly PrReviewerLike[] | null | undefined): PrStatusLine | null {
    if (!reviewers) {return null;}
    const votes = latestVotes(reviewers);
    const rejected = votes.filter(r => r.vote === 'rejected');
    if (rejected.length > 0) {
        return { text: rejected.length === 1 ? tr('shared.changesRequestedByRejected', { rejected: nameOf(rejected[0]) }) : tr('shared.countReviewersRequestedChanges', { count: rejected.length }), tone: 'fail' };
    }
    if (votes.some(r => r.vote === 'waiting-for-author')) {return { text: tr('shared.waitingForAuthor'), tone: 'running' };}
    const approved = votes.filter(r => r.vote === 'approved' || r.vote === 'approved-with-suggestions');
    const requiredPending = votes.filter(r => r.isRequired && !approved.includes(r));
    if (requiredPending.length > 0) {
        return {
            text: requiredPending.length === 1 ? tr('shared.waitingOnRequiredReviewerRequiredPending', { requiredPending: nameOf(requiredPending[0]) }) : tr('shared.waitingOnCountRequiredReviewers', { count: requiredPending.length }),
            tone: 'running',
        };
    }
    if (approved.length === 1) {return { text: tr('shared.approvedByApproved', { approved: nameOf(approved[0]) }), tone: 'pass' };}
    if (approved.length > 1) {return { text: tr('shared.approvedByCountReviewers', { count: approved.length }), tone: 'pass' };}
    return votes.length > 0 ? { text: tr('shared.reviewPending'), tone: 'neutral' } : { text: tr('shared.noReviewsYet'), tone: 'neutral' };
}

/** The parts of a PR detail the merge line reads. */
export interface PrMergeInfo {
    mergeability?: string;
    /** Auto-merge (GitHub) / auto-complete (Azure DevOps) state: `armed`, `queued`, `blocked`, `not-enabled`. */
    autoMerge?: string;
    provider?: 'github' | 'azure-devops';
}

/** Reads the merge fields from a PR detail payload (`toPullRequestJson(…, true)`). */
export function prMergeInfo(detail: unknown, provider?: 'github' | 'azure-devops'): PrMergeInfo {
    const d = (detail ?? {}) as { mergeability?: { state?: unknown }; autoMerge?: { state?: unknown } };
    const mergeability = typeof d.mergeability?.state === 'string' ? d.mergeability.state : undefined;
    const autoMerge = typeof d.autoMerge?.state === 'string' ? d.autoMerge.state : undefined;
    return { ...(mergeability ? { mergeability } : {}), ...(autoMerge ? { autoMerge } : {}), ...(provider ? { provider } : {}) };
}

/** The merge line: conflicts, blocked by rules/policies, or no conflicts; plus auto-merge when on. */
export function mergeLine(info: PrMergeInfo | null | undefined): PrStatusLine | null {
    if (!info) {return null;}
    const auto = info.autoMerge === 'armed' || info.autoMerge === 'queued' || info.autoMerge === 'blocked'
        ? info.provider === 'azure-devops' ? tr('shared.autoCompleteOn') : tr('shared.autoMergeOn')
        : null;
    const withAuto = (text: string) => (auto ? `${text} · ${auto}` : text);
    switch (info.mergeability) {
        case 'conflicting': return { text: withAuto(tr('shared.mergeConflicts')), tone: 'fail' };
        case 'blocked': return {
            text: withAuto(info.provider === 'azure-devops' ? tr('shared.blockedByBranchPolicies') : tr('shared.blockedByBranchRules')),
            tone: 'running',
        };
        case 'mergeable': return { text: withAuto(tr('shared.noConflicts')), tone: 'pass' };
        default: return auto ? { text: auto, tone: 'neutral' } : null;
    }
}

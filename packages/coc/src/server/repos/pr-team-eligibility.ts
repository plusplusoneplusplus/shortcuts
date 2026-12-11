/**
 * Eligibility is intentionally based on the persisted Team roster for the
 * requested workspace/repo (callers read it from `PullRequestCoworkerRosterStore`).
 * Transient SPA chip state is not stored and must not affect automatic
 * background work.
 */

import type { PullRequestCoworkerRosterEntry } from './pr-coworker-roster-store';
import {
    pullRequestMatchesPrTeamRoster,
    type PrTeamPullRequest,
} from '@plusplusoneplusplus/coc-client';

export interface TeamEligiblePullRequest extends PrTeamPullRequest {
    status?: string;
}

export function isOpenPullRequestForTeamEligibility(pr: TeamEligiblePullRequest): boolean {
    return pr.status === 'open';
}

export function filterTeamEligiblePullRequests<T extends TeamEligiblePullRequest>(
    pullRequests: readonly T[],
    roster: readonly Pick<PullRequestCoworkerRosterEntry, 'id' | 'displayName'>[],
): T[] {
    if (roster.length === 0) return [];
    return pullRequests.filter(pr =>
        isOpenPullRequestForTeamEligibility(pr) &&
        pullRequestMatchesPrTeamRoster(pr, roster),
    );
}

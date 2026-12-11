/**
 * Tests for persisted Team roster pull-request eligibility.
 */

import { describe, it, expect } from 'vitest';
import {
    filterTeamEligiblePullRequests,
    type TeamEligiblePullRequest,
} from '../../src/server/repos/pr-team-eligibility';

function pr(overrides: Partial<TeamEligiblePullRequest> & { number?: number } = {}): TeamEligiblePullRequest & { number: number } {
    return {
        number: overrides.number ?? 1,
        status: 'open',
        author: { id: 'outside', displayName: 'Outside Author' },
        ...overrides,
    };
}

describe('filterTeamEligiblePullRequests', () => {
    it('matches open PRs by provider author id and skips non-open PRs', () => {
        const roster = [{ id: '12345', displayName: 'Original Name' }];
        const pullRequests = [
            pr({ number: 1, author: { id: 12345, displayName: 'Renamed User' } }),
            pr({ number: 2, status: 'closed', author: { id: '12345', displayName: 'Renamed User' } }),
            pr({ number: 3, author: { id: '99999', displayName: 'Original Name' } }),
        ];

        expect(filterTeamEligiblePullRequests(pullRequests, roster).map(item => item.number)).toEqual([1]);
    });

    it('falls back to display-name matching when either provider id is unavailable', () => {
        const roster = [{ id: '', displayName: 'Coworker One' }];
        const pullRequests = [
            pr({ number: 1, author: { displayName: '  coworker one  ' } }),
            pr({ number: 2, author: { displayName: 'Coworker Two' } }),
        ];

        expect(filterTeamEligiblePullRequests(pullRequests, roster).map(item => item.number)).toEqual([1]);
    });

    it('returns no eligible PRs for an empty roster', () => {
        expect(filterTeamEligiblePullRequests([
            pr({ number: 1, author: { id: '12345', displayName: 'Coworker One' } }),
        ], [])).toEqual([]);
    });
});

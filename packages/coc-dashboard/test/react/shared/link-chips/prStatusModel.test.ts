import { describe, expect, it } from 'vitest';
import { latestVotes, mergeLine, prMergeInfo, reviewLine } from '../../../../src/react/shared/link-chips/prStatusModel';

const r = (id: string, vote: string, isRequired = false) => ({ identity: { id, displayName: id.toUpperCase() }, vote, isRequired });

describe('reviewLine', () => {
    it('is null when reviews were not read', () => {
        expect(reviewLine(null)).toBeNull();
    });

    it('says when nobody has reviewed', () => {
        expect(reviewLine([])).toEqual({ text: 'No reviews yet', tone: 'neutral' });
        expect(reviewLine([r('a', 'no-vote')])).toEqual({ text: 'Review pending', tone: 'neutral' });
    });

    it('puts changes requested first', () => {
        expect(reviewLine([r('a', 'approved'), r('b', 'rejected')])).toEqual({ text: 'Changes requested by B', tone: 'fail' });
        expect(reviewLine([r('a', 'rejected'), r('b', 'rejected')])?.text).toBe('2 reviewers requested changes');
    });

    it('waits for the author, then for required reviewers', () => {
        expect(reviewLine([r('a', 'approved'), r('b', 'waiting-for-author')])?.text).toBe('Waiting for author');
        expect(reviewLine([r('a', 'approved'), r('b', 'no-vote', true)])).toEqual({ text: 'Waiting on required reviewer B', tone: 'running' });
    });

    it('counts approvals', () => {
        expect(reviewLine([r('a', 'approved')])).toEqual({ text: 'Approved by A', tone: 'pass' });
        expect(reviewLine([r('a', 'approved'), r('b', 'approved-with-suggestions')])?.text).toBe('Approved by 2 reviewers');
    });

    it('keeps a GitHub approval after a later comment-only review by the same person', () => {
        const votes = latestVotes([r('a', 'rejected'), r('a', 'approved'), r('a', 'no-vote')]);
        expect(votes).toHaveLength(1);
        expect(votes[0].vote).toBe('approved');
    });
});

describe('mergeLine', () => {
    it('reads conflicts, blocked and mergeable for each provider', () => {
        expect(mergeLine({ mergeability: 'conflicting', provider: 'github' })).toEqual({ text: 'Merge conflicts', tone: 'fail' });
        expect(mergeLine({ mergeability: 'blocked', provider: 'github' })?.text).toBe('Blocked by branch rules');
        expect(mergeLine({ mergeability: 'blocked', provider: 'azure-devops' })?.text).toBe('Blocked by branch policies');
        expect(mergeLine({ mergeability: 'mergeable' })).toEqual({ text: 'No conflicts', tone: 'pass' });
    });

    it('names auto-merge or auto-complete when on', () => {
        expect(mergeLine({ mergeability: 'mergeable', autoMerge: 'armed', provider: 'github' })?.text).toBe('No conflicts · Auto-merge on');
        expect(mergeLine({ autoMerge: 'queued', provider: 'azure-devops' })).toEqual({ text: 'Auto-complete on', tone: 'neutral' });
        expect(mergeLine({ mergeability: 'unknown', autoMerge: 'not-enabled' })).toBeNull();
    });

    it('reads the detail payload', () => {
        expect(prMergeInfo({ mergeability: { state: 'conflicting' }, autoMerge: { state: 'armed' } }, 'github'))
            .toEqual({ mergeability: 'conflicting', autoMerge: 'armed', provider: 'github' });
        expect(prMergeInfo(null)).toEqual({});
    });
});

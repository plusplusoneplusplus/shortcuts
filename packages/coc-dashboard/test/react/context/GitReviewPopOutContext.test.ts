import { describe, it, expect } from 'vitest';
import {
    gitReviewPopOutKey,
    gitReviewBranchPopOutKey,
    gitReviewPrPopOutKey,
} from '../../../src/react/contexts/GitReviewPopOutContext';

describe('gitReviewPopOutKey', () => {
    it('creates composite key from workspaceId and commitHash', () => {
        expect(gitReviewPopOutKey('ws1', 'abc123')).toBe('ws1::commit::abc123');
    });
});

describe('gitReviewBranchPopOutKey', () => {
    it('creates composite key from workspaceId', () => {
        expect(gitReviewBranchPopOutKey('ws1')).toBe('ws1::branch-range');
    });
});

describe('gitReviewPrPopOutKey', () => {
    it('creates composite key from workspaceId and prId', () => {
        expect(gitReviewPrPopOutKey('ws1', '42')).toBe('ws1::pr::42');
    });
});

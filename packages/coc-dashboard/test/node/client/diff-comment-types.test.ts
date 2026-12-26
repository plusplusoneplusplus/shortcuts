/**
 * Tests for getDiffCommentCategory.
 */

import { describe, it, expect } from 'vitest';
import type {
    DiffComment,
} from '../../../src/comments/diff-comment-types';
import { ALL_COMMENT_CATEGORIES } from '../../../src/comments/comment-constants';
import { getDiffCommentCategory } from '../../../src/comments/diff-comment-types';

// ============================================================================
// getDiffCommentCategory
// ============================================================================

describe('getDiffCommentCategory', () => {
    const baseComment: DiffComment = {
        id: 'c1',
        context: { repositoryId: 'r', filePath: 'f', oldRef: 'a', newRef: 'b' },
        selection: { diffLineStart: 0, diffLineEnd: 0, side: 'added', startColumn: 0, endColumn: 0 },
        selectedText: '', comment: '', status: 'open',
        createdAt: '', updatedAt: '',
    };

    it('returns "general" for a comment with no category and no prefix', () => {
        const comment: DiffComment = { ...baseComment, comment: 'just a note' };
        expect(getDiffCommentCategory(comment)).toBe('general');
    });

    it('returns the category field when set', () => {
        const comment: DiffComment = { ...baseComment, comment: 'a bug', category: 'bug' };
        expect(getDiffCommentCategory(comment)).toBe('bug');
    });

    it('is case-insensitive for prefix parsing', () => {
        const comment: DiffComment = { ...baseComment, comment: '[Bug] uppercase' };
        expect(getDiffCommentCategory(comment)).toBe('bug');
    });

    it('supports all category values as prefixes', () => {
        for (const cat of ALL_COMMENT_CATEGORIES) {
            const comment: DiffComment = { ...baseComment, comment: `[${cat}] text` };
            expect(getDiffCommentCategory(comment)).toBe(cat);
        }
    });
});

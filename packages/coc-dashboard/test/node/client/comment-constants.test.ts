/**
 * Tests for the shared resolveCommentCategory helper.
 */

import { describe, it, expect } from 'vitest';
import {
    ALL_COMMENT_CATEGORIES,
    resolveCommentCategory,
} from '../../../src/comments/comment-constants';

describe('resolveCommentCategory', () => {
    it('returns the category field when it is a valid category', () => {
        expect(resolveCommentCategory('bug', 'anything')).toBe('bug');
    });

    it('returns "general" when category is undefined and there is no prefix', () => {
        expect(resolveCommentCategory(undefined, 'just a note')).toBe('general');
    });

    it('parses a [category] prefix from the comment text when category is undefined', () => {
        expect(resolveCommentCategory(undefined, '[question] is this right?')).toBe('question');
    });

    it('is case-insensitive when parsing prefix', () => {
        expect(resolveCommentCategory(undefined, '[SUGGESTION] do this')).toBe('suggestion');
    });

    it('supports every category value as a text prefix', () => {
        for (const cat of ALL_COMMENT_CATEGORIES) {
            expect(resolveCommentCategory(undefined, `[${cat}] text`)).toBe(cat);
        }
    });

    it('prefers the category field over a conflicting text prefix', () => {
        expect(resolveCommentCategory('praise', '[bug] text')).toBe('praise');
    });
});

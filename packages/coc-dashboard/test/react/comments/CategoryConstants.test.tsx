/**
 * Tests for category constants and getCommentCategory from task-comments-types.
 */

import { describe, it, expect } from 'vitest';
import {
    getCommentCategory,
} from '../../../src/comments/task-comments-types';
import type { TaskComment } from '../../../src/comments/task-comments-types';

function makeComment(overrides: Partial<TaskComment> = {}): TaskComment {
    return {
        id: 'c1',
        taskId: 't1',
        selection: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 2 },
        selectedText: 'a',
        comment: 'test',
        status: 'open',
        createdAt: '',
        updatedAt: '',
        ...overrides,
    };
}

describe('getCommentCategory', () => {
    it('returns explicit category field', () => {
        expect(getCommentCategory(makeComment({ category: 'bug' }))).toBe('bug');
        expect(getCommentCategory(makeComment({ category: 'question' }))).toBe('question');
        expect(getCommentCategory(makeComment({ category: 'suggestion' }))).toBe('suggestion');
    });

    it('falls back to text prefix', () => {
        expect(getCommentCategory(makeComment({ comment: '[bug] something' }))).toBe('bug');
        expect(getCommentCategory(makeComment({ comment: '[Question] why?' }))).toBe('question');
    });

    it('defaults to general when no category', () => {
        expect(getCommentCategory(makeComment())).toBe('general');
    });

    it('prefers explicit category over text prefix', () => {
        expect(getCommentCategory(makeComment({ category: 'praise', comment: '[bug] actually a bug' }))).toBe('praise');
    });
});

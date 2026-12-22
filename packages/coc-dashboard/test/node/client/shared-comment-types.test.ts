/**
 * Validates the comment type guards and category helpers
 * work correctly with both TaskComment and DiffComment.
 */

import { describe, it, expect } from 'vitest';
import type { TaskComment } from '../../../src/comments/task-comments-types';
import type { DiffComment } from '../../../src/comments/diff-comment-types';
import {
    isTaskComment,
    isDiffComment,
    getAnyCommentCategory,
    getAnyCommentCategoryInfo,
} from '../../../src/comments/shared-comment-types';
import type { AnyCommentCategory } from '../../../src/comments/shared-comment-types';

// ============================================================================
// Test fixtures
// ============================================================================

const taskComment: TaskComment = {
    id: 'tc1',
    taskId: 'task-1',
    selection: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 10 },
    selectedText: 'some text',
    comment: 'review this',
    status: 'open',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    author: 'tester',
    category: 'bug',
    replies: [{ id: 'r1', author: 'reviewer', text: 'agreed', createdAt: '2026-01-01T00:01:00Z' }],
    aiResponse: 'AI says fix it.',
};

const diffComment: DiffComment = {
    id: 'dc1',
    context: {
        repositoryId: 'https://github.com/org/repo',
        filePath: 'src/utils.ts',
        oldRef: 'main',
        newRef: 'feature-branch',
    },
    selection: {
        diffLineStart: 5,
        diffLineEnd: 7,
        side: 'added',
        startColumn: 0,
        endColumn: 40,
    },
    selectedText: 'const x = 1;',
    comment: 'looks wrong',
    status: 'open',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    author: 'reviewer',
    category: 'suggestion',
    replies: [{ id: 'r2', author: 'AI', text: 'fixed', createdAt: '2026-01-01T00:02:00Z', isAI: true }],
    aiResponse: 'Consider refactoring.',
};

// ============================================================================
// Type guards
// ============================================================================

describe('isTaskComment', () => {
    it('returns true for a TaskComment', () => {
        expect(isTaskComment(taskComment)).toBe(true);
    });

    it('returns false for a DiffComment', () => {
        expect(isTaskComment(diffComment)).toBe(false);
    });
});

describe('isDiffComment', () => {
    it('returns true for a DiffComment', () => {
        expect(isDiffComment(diffComment)).toBe(true);
    });

    it('returns false for a TaskComment', () => {
        expect(isDiffComment(taskComment)).toBe(false);
    });
});

// ============================================================================
// getAnyCommentCategory
// ============================================================================

describe('getAnyCommentCategory', () => {
    it('returns the category field from a TaskComment', () => {
        expect(getAnyCommentCategory(taskComment)).toBe('bug');
    });

    it('returns the category field from a DiffComment', () => {
        expect(getAnyCommentCategory(diffComment)).toBe('suggestion');
    });

    it('defaults to "general" for a TaskComment without category', () => {
        const c: TaskComment = { ...taskComment, category: undefined, comment: 'plain comment' };
        expect(getAnyCommentCategory(c)).toBe('general');
    });

    it('defaults to "general" for a DiffComment without category', () => {
        const c: DiffComment = { ...diffComment, category: undefined, comment: 'plain comment' };
        expect(getAnyCommentCategory(c)).toBe('general');
    });

    it('parses text prefix from a TaskComment', () => {
        const c: TaskComment = { ...taskComment, category: undefined, comment: '[question] why?' };
        expect(getAnyCommentCategory(c)).toBe('question');
    });

    it('parses text prefix from a DiffComment', () => {
        const c: DiffComment = { ...diffComment, category: undefined, comment: '[nitpick] spacing' };
        expect(getAnyCommentCategory(c)).toBe('nitpick');
    });
});

// ============================================================================
// getAnyCommentCategoryInfo
// ============================================================================

describe('getAnyCommentCategoryInfo', () => {
    it('returns "General" info for a comment without category', () => {
        const c: TaskComment = { ...taskComment, category: undefined, comment: 'no prefix' };
        const info = getAnyCommentCategoryInfo(c);
        expect(info.label).toBe('General');
        expect(info.icon).toBe('💬');
    });

    it('returns correct info for every category value', () => {
        const expected: Record<string, { label: string; icon: string }> = {
            bug: { label: 'Bug', icon: '🐛' },
            question: { label: 'Question', icon: '❓' },
            suggestion: { label: 'Suggestion', icon: '💡' },
            praise: { label: 'Praise', icon: '🌟' },
            nitpick: { label: 'Nitpick', icon: '🔍' },
            general: { label: 'General', icon: '💬' },
        };
        for (const [cat, exp] of Object.entries(expected)) {
            const c: TaskComment = { ...taskComment, category: cat as AnyCommentCategory };
            const info = getAnyCommentCategoryInfo(c);
            expect(info).toEqual(exp);
        }
    });
});

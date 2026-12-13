/**
 * Type tests for editor domain types: MarkdownComment shape and comment defaults.
 */

import { describe, it, expect } from 'vitest';
import {
    CommentType,
    CommentAnchor,
    MermaidContext,
    MarkdownComment,
    isUserComment,
    DEFAULT_COMMENTS_SETTINGS,
    DEFAULT_COMMENTS_CONFIG,
} from '../../src/editor/types';

describe('Editor types', () => {
    // -----------------------------------------------------------------
    // MarkdownComment shape
    // -----------------------------------------------------------------
    describe('MarkdownComment', () => {
        it('accepts a fully populated literal', () => {
            const comment: MarkdownComment = {
                id: 'c1',
                filePath: 'README.md',
                selection: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 10 },
                selectedText: 'hello',
                comment: 'Fix this',
                status: 'open',
                type: 'user',
                createdAt: '2025-01-01T00:00:00Z',
                updatedAt: '2025-01-01T00:00:00Z',
                author: 'dev',
                tags: ['bug'],
                mermaidContext: {
                    diagramId: 'd1',
                    nodeId: 'n1',
                    nodeLabel: 'Node 1',
                    diagramType: 'flowchart',
                    elementType: 'node',
                },
                anchor: {
                    selectedText: 'hello',
                    contextBefore: 'say ',
                    contextAfter: ' world',
                    originalLine: 1,
                    textHash: 'abc123',
                },
            };
            expect(comment.id).toBe('c1');
            expect(comment.status).toBe('open');
        });

        it('accepts a minimal literal (optional fields omitted)', () => {
            const comment: MarkdownComment = {
                id: 'c2',
                filePath: 'doc.md',
                selection: { startLine: 5, startColumn: 1, endLine: 5, endColumn: 20 },
                selectedText: 'some text',
                comment: 'Note',
                status: 'resolved',
                createdAt: '2025-06-01T00:00:00Z',
                updatedAt: '2025-06-01T00:00:00Z',
            };
            expect(comment.type).toBeUndefined();
            expect(comment.anchor).toBeUndefined();
        });
    });

    // -----------------------------------------------------------------
    // isUserComment
    // -----------------------------------------------------------------
    describe('isUserComment', () => {
        it('returns true when type is undefined', () => {
            const c = { type: undefined } as unknown as MarkdownComment;
            expect(isUserComment(c)).toBe(true);
        });

        it('returns true when type is "user"', () => {
            const c = { type: 'user' } as MarkdownComment;
            expect(isUserComment(c)).toBe(true);
        });

        it('returns false for ai types', () => {
            const types: CommentType[] = ['ai-suggestion', 'ai-clarification', 'ai-critique', 'ai-question'];
            for (const t of types) {
                expect(isUserComment({ type: t } as MarkdownComment)).toBe(false);
            }
        });
    });

    // -----------------------------------------------------------------
    // DEFAULT_COMMENTS_CONFIG
    // -----------------------------------------------------------------
    describe('DEFAULT_COMMENTS_CONFIG', () => {
        it('has version 1', () => {
            expect(DEFAULT_COMMENTS_CONFIG.version).toBe(1);
        });

        it('has empty comments array', () => {
            expect(DEFAULT_COMMENTS_CONFIG.comments).toEqual([]);
        });

        it('includes default settings', () => {
            expect(DEFAULT_COMMENTS_CONFIG.settings).toBeDefined();
            expect(DEFAULT_COMMENTS_CONFIG.settings).toEqual(DEFAULT_COMMENTS_SETTINGS);
        });

        it('default settings has showResolved true', () => {
            expect(DEFAULT_COMMENTS_SETTINGS.showResolved).toBe(true);
        });

        it('default settings has all highlight colors defined', () => {
            expect(DEFAULT_COMMENTS_SETTINGS.highlightColor).toBeTruthy();
            expect(DEFAULT_COMMENTS_SETTINGS.resolvedHighlightColor).toBeTruthy();
            expect(DEFAULT_COMMENTS_SETTINGS.aiSuggestionHighlightColor).toBeTruthy();
            expect(DEFAULT_COMMENTS_SETTINGS.aiClarificationHighlightColor).toBeTruthy();
            expect(DEFAULT_COMMENTS_SETTINGS.aiCritiqueHighlightColor).toBeTruthy();
            expect(DEFAULT_COMMENTS_SETTINGS.aiQuestionHighlightColor).toBeTruthy();
        });
    });

});

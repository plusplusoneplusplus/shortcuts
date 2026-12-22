import { describe, it, expect } from 'vitest';
import {
    escapeHtml,
    generateAnchorId,
    applySourceModeHighlighting,
    applySourceModeInlineHighlighting,
    MarkdownLineResult
} from '../../../src/editor/rendering/markdown-renderer';

describe('escapeHtml', () => {
    it('escapes ampersands', () => {
        expect(escapeHtml('a & b')).toBe('a &amp; b');
    });

    it('escapes angle brackets', () => {
        expect(escapeHtml('<div>')).toBe('&lt;div&gt;');
    });

    it('escapes quotes', () => {
        expect(escapeHtml('"hello" & \'world\'')).toBe('&quot;hello&quot; &amp; &#039;world&#039;');
    });

    it('handles empty string', () => {
        expect(escapeHtml('')).toBe('');
    });

    it('handles string with no special chars', () => {
        expect(escapeHtml('plain text')).toBe('plain text');
    });
});

describe('generateAnchorId', () => {
    it('converts to lowercase and replaces spaces', () => {
        expect(generateAnchorId('Hello World')).toBe('hello-world');
    });

    it('removes punctuation', () => {
        expect(generateAnchorId('What is this?')).toBe('what-is-this');
    });

    it('removes markdown formatting', () => {
        expect(generateAnchorId('**Bold** and *italic*')).toBe('bold-and-italic');
    });

    it('handles empty string', () => {
        expect(generateAnchorId('')).toBe('');
    });

    it('collapses multiple hyphens', () => {
        expect(generateAnchorId('a  --  b')).toBe('a-b');
    });

    it('removes leading/trailing hyphens', () => {
        expect(generateAnchorId('--hello--')).toBe('hello');
    });

    it('handles unicode characters', () => {
        expect(generateAnchorId('日本語テスト')).toBe('日本語テスト');
    });
});

describe('applySourceModeHighlighting', () => {
    it('highlights headings', () => {
        const result = applySourceModeHighlighting('## Heading', false);
        expect(result.html).toContain('src-h2');
        expect(result.inCodeBlock).toBe(false);
    });

    it('toggles code block state on fence', () => {
        const result = applySourceModeHighlighting('```', false);
        expect(result.inCodeBlock).toBe(true);
        expect(result.html).toContain('src-code-fence');
    });

    it('returns plain text inside code block', () => {
        const result = applySourceModeHighlighting('let x = 1;', true);
        expect(result.html).toBe('let x = 1;');
        expect(result.inCodeBlock).toBe(true);
    });

    it('highlights blockquotes', () => {
        const result = applySourceModeHighlighting('> quote', false);
        expect(result.html).toContain('src-blockquote');
    });

    it('highlights unordered lists', () => {
        const result = applySourceModeHighlighting('- item', false);
        expect(result.html).toContain('src-list-marker');
    });

    it('highlights ordered lists', () => {
        const result = applySourceModeHighlighting('1. item', false);
        expect(result.html).toContain('src-list-marker');
    });
});

describe('applySourceModeInlineHighlighting', () => {
    it('handles empty string', () => {
        expect(applySourceModeInlineHighlighting('')).toBe('');
    });

    it('highlights inline code', () => {
        expect(applySourceModeInlineHighlighting('`code`')).toContain('src-inline-code');
    });

    it('highlights bold', () => {
        expect(applySourceModeInlineHighlighting('**bold**')).toContain('src-bold');
    });
});

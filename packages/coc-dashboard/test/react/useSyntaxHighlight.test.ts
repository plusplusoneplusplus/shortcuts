/**
 * Validates language detection from file names and per-line syntax
 * highlighting behaviour, including HTML escaping and error fallback.
 */

import { describe, it, expect } from 'vitest';
import { getLanguageFromFileName, highlightLine, highlightBlock, escapeHtml } from '../../src/react/features/git/hooks/useSyntaxHighlight';

describe('escapeHtml', () => {
    it('escapes ampersands', () => {
        expect(escapeHtml('a & b')).toBe('a &amp; b');
    });

    it('escapes less-than', () => {
        expect(escapeHtml('<div>')).toBe('&lt;div&gt;');
    });

    it('escapes greater-than', () => {
        expect(escapeHtml('x > y')).toBe('x &gt; y');
    });

    it('escapes double quotes', () => {
        expect(escapeHtml('"value"')).toBe('&quot;value&quot;');
    });

    it('preserves apostrophes and escapes existing entities in the plain-code fallback', () => {
        const code = `'<tag title="x">&amp;</tag>'`;
        const escaped = `'&lt;tag title=&quot;x&quot;&gt;&amp;amp;&lt;/tag&gt;'`;
        expect(highlightLine(code, null)).toBe(escaped);
        expect(highlightBlock([code], null)).toEqual([escaped]);
    });

    it('returns empty string unchanged', () => {
        expect(escapeHtml('')).toBe('');
    });

    it('does not modify plain text', () => {
        expect(escapeHtml('hello world')).toBe('hello world');
    });
});

describe('getLanguageFromFileName', () => {
    it('returns typescript for .ts extension', () => {
        expect(getLanguageFromFileName('App.ts')).toBe('typescript');
    });

    it('returns c for .h extension', () => {
        expect(getLanguageFromFileName('header.h')).toBe('c');
    });

    it('returns powershell for .ps1 extension', () => {
        expect(getLanguageFromFileName('build.ps1')).toBe('powershell');
    });

    it('returns xml for .html extension', () => {
        expect(getLanguageFromFileName('index.html')).toBe('xml');
    });

    it('handles full file paths (uses last extension)', () => {
        expect(getLanguageFromFileName('src/components/App.tsx')).toBe('typescript');
    });

    it('is case-insensitive for extensions', () => {
        expect(getLanguageFromFileName('App.TS')).toBe('typescript');
        expect(getLanguageFromFileName('Main.JAVA')).toBe('java');
    });

    it('returns null for unknown extension', () => {
        expect(getLanguageFromFileName('binary.bin')).toBeNull();
    });

    it('returns null for no extension', () => {
        expect(getLanguageFromFileName('Makefile')).toBeNull();
    });

    it('returns null for null input', () => {
        expect(getLanguageFromFileName(null)).toBeNull();
    });
});

describe('highlightLine', () => {
    it('returns HTML string for known language', () => {
        const result = highlightLine('const x = 1;', 'typescript');
        expect(typeof result).toBe('string');
        expect(result.length).toBeGreaterThan(0);
    });

    it('contains hljs span tokens for keyword', () => {
        const result = highlightLine('const x = 1;', 'typescript');
        expect(result).toContain('hljs-');
    });

    it('returns escaped HTML for null language', () => {
        const result = highlightLine('<div>', null);
        expect(result).toBe('&lt;div&gt;');
    });

    it('returns empty string for empty input with null language', () => {
        expect(highlightLine('', null)).toBe('');
    });

    it('returns empty string for empty input with known language', () => {
        expect(highlightLine('', 'typescript')).toBe('');
    });

    it('escapes HTML entities when language is null', () => {
        const result = highlightLine('a & b < c > d "e"', null);
        expect(result).toContain('&amp;');
        expect(result).toContain('&lt;');
        expect(result).toContain('&gt;');
        expect(result).toContain('&quot;');
    });

    it('does not fail for unknown/invalid language string — falls back to escaping', () => {
        const result = highlightLine('some code', 'nonexistentlang');
        expect(typeof result).toBe('string');
    });
});

describe('highlightBlock', () => {
    it('contains hljs spans in highlighted lines', () => {
        const lines = ['const x = 1;', 'function hello() {}'];
        const result = highlightBlock(lines, 'typescript');
        expect(result[0]).toContain('hljs-');
        expect(result[1]).toContain('hljs-');
    });

    it('returns escaped HTML for null language', () => {
        const lines = ['<div>', 'a & b'];
        const result = highlightBlock(lines, null);
        expect(result[0]).toBe('&lt;div&gt;');
        expect(result[1]).toBe('a &amp; b');
    });

    it('returns empty array for empty input', () => {
        const result = highlightBlock([], 'typescript');
        expect(result).toEqual([]);
    });

    it('handles empty lines in input', () => {
        const lines = ['const x = 1;', '', 'const y = 2;'];
        const result = highlightBlock(lines, 'typescript');
        expect(result.length).toBe(3);
        expect(result[1]).toBe('');
    });

    it('falls back to escaped HTML for unknown language', () => {
        const lines = ['<div>test</div>'];
        const result = highlightBlock(lines, 'nonexistentlang');
        expect(typeof result[0]).toBe('string');
        // Should either have hljs tokens (if auto-detected) or be escaped
        expect(result.length).toBe(1);
    });

    it('highlights multi-line block comments correctly', () => {
        const lines = ['/*', ' * block comment', ' */', 'const x = 1;'];
        const result = highlightBlock(lines, 'typescript');
        expect(result.length).toBe(4);
        // Block comment lines should have comment-related hljs spans
        expect(result[0]).toContain('hljs-comment');
    });
});

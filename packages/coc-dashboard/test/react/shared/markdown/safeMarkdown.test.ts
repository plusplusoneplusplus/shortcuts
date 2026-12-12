import { describe, it, expect } from 'vitest';
import { renderSafeMarkdown, renderSafeMarkdownInline, sanitizeMarkdownUrl } from '../../../../src/shared/markdown/safeMarkdown';

describe('safeMarkdown', () => {
    it('renders block markdown', () => {
        const html = renderSafeMarkdown('# Title\n\n- **one**\n- `two`');
        expect(html).toContain('<h1');
        expect(html).toContain('<strong>one</strong>');
        expect(html).toContain('<code>two</code>');
    });

    it('escapes raw HTML but keeps a bare <br>', () => {
        const html = renderSafeMarkdown('<script>alert(1)</script>\n\nline<br>next');
        expect(html).not.toContain('<script>');
        expect(html).toContain('&lt;script&gt;');
        expect(html).toContain('<br>');
    });

    it('neutralizes unsafe link and image URLs', () => {
        const html = renderSafeMarkdown('[a](javascript:alert(1)) ![b](data:image/png;base64,xx)');
        expect(html).toContain('<a href="#"');
        expect(html).toContain('<img src="#"');
    });

    it('opens external links in a new tab, not relative ones', () => {
        expect(renderSafeMarkdownInline('[x](https://example.com)')).toContain('target="_blank" rel="noopener noreferrer"');
        expect(renderSafeMarkdownInline('[x](./file.md)')).not.toContain('target=');
    });

    it('treats single newlines as breaks only when asked', () => {
        expect(renderSafeMarkdown('a\nb')).not.toContain('<br>');
        expect(renderSafeMarkdown('a\nb', { breaks: true })).toContain('<br>');
    });

    it('keeps mailto links unless asked to show them as text', () => {
        expect(renderSafeMarkdownInline('[mail](mailto:a@b.c)')).toContain('<a href="mailto:a@b.c"');
        expect(renderSafeMarkdownInline('[mail](mailto:a@b.c)', { mailtoAsText: true })).toBe('<span>mail</span>');
    });

    it('renders inline without a paragraph', () => {
        expect(renderSafeMarkdownInline('**bold**')).toBe('<strong>bold</strong>');
    });

    it('returns empty output for empty input', () => {
        expect(renderSafeMarkdown('')).toBe('');
        expect(renderSafeMarkdownInline('')).toBe('');
    });

    it('allows only safe URL schemes', () => {
        expect(sanitizeMarkdownUrl('https://a.b')).toBe('https://a.b');
        expect(sanitizeMarkdownUrl('mailto:x@y.z')).toBe('mailto:x@y.z');
        expect(sanitizeMarkdownUrl('#top')).toBe('#top');
        expect(sanitizeMarkdownUrl('vbscript:x')).toBe('#');
        expect(sanitizeMarkdownUrl(' ')).toBe('#');
    });
});

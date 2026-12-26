import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { render } from '@testing-library/react';
import { renderSafeMarkdown, renderSafeMarkdownInline, sanitizeMarkdownUrl } from '../../../../src/shared/markdown/safeMarkdown';
import { AskUserMarkdown } from '../../../../src/react/features/chat/AskUserMarkdown';

const HTML_SAMPLE = '<!-- note -->\n<details>\n<summary>More</summary>\n<ul><li><a href="https://e.com">e</a></li></ul>\n</details>\n\n'
    + 'Text <a href="javascript:alert(1)">x</a> <script>alert(1)</script>';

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

    it('keeps raw HTML escaped by default, as Ask User questions need', () => {
        const html = renderSafeMarkdown(HTML_SAMPLE);
        expect(html).toContain('&lt;!-- note --&gt;');
        expect(html).toContain('&lt;details&gt;');
        expect(html).toContain('&lt;a href=');
        expect(html).not.toMatch(/<(?:details|summary|ul|li|script)\b/);
        expect(html).toBe(renderSafeMarkdown(HTML_SAMPLE, { html: false }));
        expect(renderSafeMarkdownInline('a <b>b</b>')).toBe('a &lt;b&gt;b&lt;/b&gt;');
    });

    it('renders raw HTML through the safe subset only when asked', () => {
        const html = renderSafeMarkdown(HTML_SAMPLE, { html: true });
        expect(html).not.toContain('note');
        expect(html).toContain('<details>');
        expect(html).toContain('<summary>More</summary>');
        expect(html).toContain('<a href="https://e.com" target="_blank" rel="noopener noreferrer">e</a>');
        expect(html).toContain('<a href="#">x</a>');
        expect(html).not.toContain('script');
        expect(html).not.toContain('alert');
    });

    it('shows Ask User questions with raw HTML as text', () => {
        const { container } = render(createElement('div', null,
            createElement(AskUserMarkdown, { markdown: HTML_SAMPLE, 'data-testid': 'block' }),
            createElement(AskUserMarkdown, { markdown: '<b>bold</b> <img src="https://e.com/a.png">', inline: true, 'data-testid': 'inline' }),
        ));
        const block = container.querySelector('[data-testid="block"]')!;
        expect(block.querySelector('details, summary, ul, li, script')).toBeNull();
        expect(block.querySelectorAll('a')).toHaveLength(0);
        expect(block.textContent).toContain('<!-- note -->');
        expect(block.textContent).toContain('<details>');
        expect(block.textContent).toContain('<a href="javascript:alert(1)">x</a>');
        const inline = container.querySelector('[data-testid="inline"]')!;
        expect(inline.querySelector('b, img')).toBeNull();
        expect(inline.textContent).toBe('<b>bold</b> <img src="https://e.com/a.png">');
    });

    it('allows only safe URL schemes', () => {
        expect(sanitizeMarkdownUrl('https://a.b')).toBe('https://a.b');
        expect(sanitizeMarkdownUrl('mailto:x@y.z')).toBe('mailto:x@y.z');
        expect(sanitizeMarkdownUrl('#top')).toBe('#top');
        expect(sanitizeMarkdownUrl('vbscript:x')).toBe('#');
        expect(sanitizeMarkdownUrl(' ')).toBe('#');
    });
});

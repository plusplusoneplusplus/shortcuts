import { describe, it, expect } from 'vitest';
import { createMarkdown, sanitizeMarkdownUrl, getLocalFileLinkKind } from '../../../../src/shared/markdown/markdownCore';
import { chatMarkdownToHtml } from '../../../../src/react/features/chat/conversation/markdownHtml';
import { renderSafeMarkdown } from '../../../../src/shared/markdown/safeMarkdown';
import { renderMarkdown } from '../../../../src/shared/markdown/renderMarkdown';

const parse = (flavor: Parameters<typeof createMarkdown>[0], src: string) => createMarkdown(flavor).parse(src) as string;

describe('markdownCore flavors', () => {
    it('escapes raw HTML in chat and safe text, and drops scripts in documents', () => {
        const src = '<script>alert(1)</script>\n\ntext';
        for (const html of [chatMarkdownToHtml(src), renderSafeMarkdown(src)]) {
            expect(html).not.toContain('<script>');
            expect(html).toContain('&lt;script&gt;');
        }
        expect(renderMarkdown(src)).not.toContain('script');
        expect(renderMarkdown(src)).toContain('text');
    });

    it('never emits script links in any flavor', () => {
        const src = '[x](javascript:alert(1))';
        expect(chatMarkdownToHtml(src)).not.toContain('javascript:');
        expect(renderMarkdown(src)).not.toContain('javascript:');
        expect(renderSafeMarkdown(src)).not.toContain('javascript:');
    });

    it('renders mermaid fences as diagram containers in chat and documents, not in safe text', () => {
        const src = '```mermaid\ngraph TD; A-->B\n```';
        expect(chatMarkdownToHtml(src)).toContain('mermaid-container');
        expect(renderMarkdown(src)).toContain('mermaid-container');
        expect(renderSafeMarkdown(src)).not.toContain('mermaid-container');
    });

    it('keeps code block styles per flavor', () => {
        const src = '```ts\nconst a = 1;\n```';
        expect(chatMarkdownToHtml(src)).toContain('code-block-compact');
        expect(renderMarkdown(src)).toContain('class="line-number"');
        expect(renderSafeMarkdown(src)).toContain('<pre><code class="language-ts">');
    });

    it('breaks lines in chat but joins paragraphs in documents', () => {
        expect(chatMarkdownToHtml('one\ntwo')).toContain('<br>');
        expect(renderMarkdown('one\ntwo')).not.toContain('<br>');
    });

    it('gives heading ids only when asked', () => {
        expect(parse({ breaks: false, code: 'plain', headingIds: true }, '# Hi there')).toContain('id="hi-there"');
        expect(parse({ breaks: false, code: 'plain' }, '# Hi there')).not.toContain('id=');
    });

    it('renders inert text without active links, images or diagrams', () => {
        const html = parse({ breaks: true, code: 'compact', inert: true }, '[a](https://x.test) ![b](https://x.test/i.png)\n\n```mermaid\ngraph TD\n```');
        expect(html).not.toContain('<a ');
        expect(html).not.toContain('<img');
        expect(html).not.toContain('mermaid-container');
    });

    it('sanitizes URLs and classifies local links', () => {
        expect(sanitizeMarkdownUrl('data:text/html,x')).toBe('#');
        expect(sanitizeMarkdownUrl('./a.md')).toBe('./a.md');
        expect(getLocalFileLinkKind('docs/page.html')).toBe('html');
        expect(getLocalFileLinkKind('src/a.ts')).toBe('source');
        expect(getLocalFileLinkKind('https://x.test')).toBeNull();
    });
});

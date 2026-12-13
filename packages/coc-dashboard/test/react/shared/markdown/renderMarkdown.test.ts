import { describe, it, expect, afterEach, vi } from 'vitest';
import { renderMarkdown, headingSlug } from '../../../../src/shared/markdown/renderMarkdown';

function dom(html: string): HTMLElement {
    const root = document.createElement('div');
    root.innerHTML = html;
    return root;
}

function blocks(html: string): { tag: string; start: number; end: number }[] {
    return Array.from(dom(html).children).map(el => ({
        tag: el.tagName.toLowerCase(),
        start: Number(el.getAttribute('data-line-start')),
        end: Number(el.getAttribute('data-line-end')),
    }));
}

describe('renderMarkdown', () => {
    afterEach(() => { delete (globalThis as any).hljs; });

    it('renders real markdown instead of showing the markers', () => {
        const root = dom(renderMarkdown('# Title\n\nSome **bold** and `code`.\n'));
        expect(root.querySelector('h1')?.textContent).toBe('Title');
        expect(root.querySelector('strong')?.textContent).toBe('bold');
        expect(root.querySelector('code')?.textContent).toBe('code');
        expect(root.textContent).not.toContain('#');
        expect(root.textContent).not.toContain('`');
        expect(root.textContent).not.toContain('**');
    });

    it('returns an empty string for empty input', () => {
        expect(renderMarkdown('')).toBe('');
    });

    it('stamps every top-level block with its source lines', () => {
        const src = [
            '# Title',          // 1
            '',                 // 2
            'para line one',    // 3
            'para line two',    // 4
            '',                 // 5
            '- a',              // 6
            '- b',              // 7
            '',                 // 8
            '```ts',            // 9
            'const x = 1;',     // 10
            '```',              // 11
        ].join('\n');
        expect(blocks(renderMarkdown(src))).toEqual([
            { tag: 'h1', start: 1, end: 1 },
            { tag: 'p', start: 3, end: 4 },
            { tag: 'ul', start: 6, end: 7 },
            { tag: 'div', start: 9, end: 11 },
        ]);
    });

    it('counts stripped frontmatter in the line numbers', () => {
        const html = renderMarkdown('---\ntitle: x\n---\n# Heading\n\nText', { stripFrontmatter: true });
        expect(html).not.toContain('title: x');
        expect(blocks(html)).toEqual([
            { tag: 'h1', start: 4, end: 4 },
            { tag: 'p', start: 6, end: 6 },
        ]);
    });

    it('keeps frontmatter as content when not stripping', () => {
        expect(renderMarkdown('---\ntitle: x\n---\nbody')).toContain('title: x');
    });

    it('does not break paragraphs on single newlines (GitHub style)', () => {
        const root = dom(renderMarkdown('one\ntwo'));
        expect(root.querySelector('br')).toBeNull();
        expect(root.querySelectorAll('p')).toHaveLength(1);
    });

    it('highlights fenced code with highlight.js and keeps the code block chrome', () => {
        (globalThis as any).hljs = {
            highlight: (code: string, { language }: { language: string }) => ({ value: `<span class="hljs-${language}">${code}</span>` }),
            highlightAuto: (code: string) => ({ value: code }),
        };
        const root = dom(renderMarkdown('```ts\nconst x = 1;\n```'));
        const container = root.querySelector('.code-block-container');
        expect(container).not.toBeNull();
        expect(container?.querySelector('.hljs-ts')).not.toBeNull();
        expect(container?.querySelector('.line-number')).not.toBeNull();
    });

    it('escapes code when highlight.js is missing', () => {
        const html = renderMarkdown('```html\n<script>x</script>\n```');
        expect(html).not.toContain('<script>');
        expect(dom(html).textContent).toContain('<script>x</script>');
    });

    it('turns mermaid fences into diagram containers', () => {
        const root = dom(renderMarkdown('```mermaid\ngraph TD; A-->B\n```'));
        expect(root.querySelector('.mermaid-container')).not.toBeNull();
        expect(root.querySelector('.code-block-container')).toBeNull();
    });

    it('wraps tables with the shared styling and a copy button', () => {
        const src = '| a | b |\n|---|---|\n| 1 | **2** |';
        const root = dom(renderMarkdown(src));
        const container = root.querySelector('.md-table-container');
        expect(container?.getAttribute('data-line-start')).toBe('1');
        expect(container?.getAttribute('data-line-end')).toBe('3');
        expect(container?.querySelector('table.md-table strong')?.textContent).toBe('2');
        expect(container?.querySelector('.md-table-copy-btn')?.getAttribute('data-table-markdown')).toBe(src);
    });

    it('keeps a safe subset of raw HTML and drops the rest', () => {
        const root = dom(renderMarkdown('<img src=x onerror=alert(1)>\n\ntext <b>bold</b> <span onclick="x()">s</span><script>alert(1)</script>'));
        expect(root.innerHTML).not.toContain('onerror');
        expect(root.innerHTML).not.toContain('onclick');
        expect(root.querySelector('script')).toBeNull();
        expect(root.querySelector('img')).toBeNull();
        expect(root.querySelector('b')?.textContent).toBe('bold');
    });

    it('renders a README header: centered logo, heading and badges', () => {
        const src = [
            '<p align="center">',
            '  <img src="packages/app/icon.png" alt="Logo" width="128" />',
            '</p>',
            '',
            '<h1 align="center">App</h1>',
            '',
            '<p align="center"><a href="https://example.com"><img src="https://img.shields.io/x.svg" alt="badge"></a></p>',
            '',
            'Body',
        ].join('\n');
        const root = dom(renderMarkdown(src, { resolveImage: path => `/img?path=${path}` }));
        expect(root.textContent).not.toContain('<p');
        const logo = root.querySelector('p[align="center"] img');
        expect(logo?.getAttribute('src')).toBe('/img?path=packages/app/icon.png');
        expect(logo?.getAttribute('width')).toBe('128');
        const heading = root.querySelector('h1[align="center"]');
        expect(heading?.textContent).toBe('App');
        expect(heading?.closest('[data-line-start]')?.getAttribute('data-line-start')).toBe('5');
        const link = root.querySelector('a[href="https://example.com"]');
        expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
        expect(link?.querySelector('img')?.getAttribute('src')).toBe('https://img.shields.io/x.svg');
        expect(root.querySelector('[data-line-start="9"]')?.textContent).toBe('Body');
    });

    it('resolves relative Markdown and picture/source images through resolveImage', () => {
        const src = '![shot](docs/a.png)\n\n<picture><source media="(prefers-color-scheme: dark)" srcset="docs/dark.png"><img src="docs/light.png" alt="x"></picture>';
        const root = dom(renderMarkdown(src, { resolveImage: path => `/img/${path}` }));
        expect(root.querySelector('img[alt="shot"]')?.getAttribute('src')).toBe('/img/docs/a.png');
        expect(root.querySelector('source')?.getAttribute('srcset')).toBe('/img/docs/dark.png');
        expect(root.querySelector('picture img')?.getAttribute('src')).toBe('/img/docs/light.png');
    });

    it('shows the alt text for a relative HTML image when no resolver is given', () => {
        const root = dom(renderMarkdown('<p><img src="a.png" alt="Logo"></p>'));
        expect(root.querySelector('img')).toBeNull();
        expect(root.textContent).toBe('Logo');
    });

    it('gives headings unique GitHub-style ids and renders in-page links as anchor links', () => {
        const root = dom(renderMarkdown('# Hello World!\n\n## Hello World!\n\n[jump](#hello-world)'));
        expect(Array.from(root.querySelectorAll('h1, h2')).map(h => h.id)).toEqual(['hello-world', 'hello-world-1']);
        const link = root.querySelector('a.md-anchor-link');
        expect(link?.getAttribute('data-anchor')).toBe('hello-world');
    });

    it('opens external links in a new tab and tags local file links', () => {
        const root = dom(renderMarkdown('[ext](https://example.com) [file](./docs/a.md)'));
        const ext = root.querySelector('a[href="https://example.com"]');
        expect(ext?.getAttribute('target')).toBe('_blank');
        expect(ext?.getAttribute('rel')).toContain('noopener');
        expect(root.querySelector('a[href="./docs/a.md"]')?.classList.contains('md-local-file-link')).toBe(true);
    });

    it('drops script URLs from links and images', () => {
        const root = dom(renderMarkdown('[bad](javascript:alert(1)) ![img](javascript:alert(2))'));
        expect(root.querySelector('a')).toBeNull();
        expect(root.querySelector('img')).toBeNull();
        expect(root.textContent).toContain('bad');
    });

    it('renders local images by path for the image loader and html embeds when enabled', () => {
        expect(dom(renderMarkdown('![shot](img/a.png)')).querySelector('img')?.getAttribute('data-local-path')).toBe('img/a.png');
        expect(dom(renderMarkdown('![page](demo.html)', { htmlEmbedEnabled: true })).querySelector('.md-html-embed')).not.toBeNull();
    });

    it('renders inline math with KaTeX', () => {
        expect(renderMarkdown('Area $a^2$ here')).toContain('katex');
    });

    it('resolves reference-style links across blocks', () => {
        const root = dom(renderMarkdown('See [docs][d].\n\n[d]: https://example.com/docs'));
        expect(root.querySelector('a')?.getAttribute('href')).toBe('https://example.com/docs');
    });
});

describe('headingSlug', () => {
    it('matches GitHub slugs', () => {
        expect(headingSlug('Hello, World!')).toBe('hello-world');
        expect(headingSlug('API v2 `config`')).toBe('api-v2-config');
    });
});

describe('in-document anchor links', () => {
    it('scroll to the heading in their own markdown view without changing the location hash', async () => {
        await import('../../../../src/react/shared/file-path/file-path-preview');
        const root = document.createElement('div');
        root.className = 'markdown-body';
        root.innerHTML = renderMarkdown('[Go](#target)\n\n## Target');
        document.body.appendChild(root);
        const heading = root.querySelector('h2')!;
        const scrollIntoView = vi.fn();
        heading.scrollIntoView = scrollIntoView;
        const hash = location.hash;
        const event = new MouseEvent('click', { bubbles: true, cancelable: true });
        root.querySelector('a.md-anchor-link')!.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(true);
        expect(scrollIntoView).toHaveBeenCalled();
        expect(location.hash).toBe(hash);
        root.remove();
    });
});

describe('file paths', () => {
    it('turns bare absolute file paths in prose into hover links, but not in code', () => {
        const root = dom(renderMarkdown('See /repo/src/main.ts:12 for details.\n\n`/repo/src/other.ts`\n\n```\n/repo/src/code.ts\n```'));
        const link = root.querySelector('.file-path-link');
        expect(link?.getAttribute('data-full-path')).toBe('/repo/src/main.ts');
        expect(link?.getAttribute('data-line')).toBe('12');
        expect(root.querySelectorAll('.file-path-link')).toHaveLength(1);
    });
});

import { describe, it, expect } from 'vitest';
import {
    buildImageMarkdown,
    insertTextAtSelection,
    openRichMarkdown,
} from '../../../src/react/shared/markdown-document/markdownRichConversion';
import type { MarkdownDocumentIO } from '../../../src/react/shared/markdown-document/MarkdownDocumentIO';

// Deterministic I/O stub — only the URL builders are exercised by conversion.
const io: MarkdownDocumentIO = {
    loadContent: async () => ({ content: '', path: '', mtime: 0 }),
    saveContent: async () => ({ path: '', updated: true, mtime: 0 }),
    uploadImage: async () => ({ path: '' }),
    imageApiUrl: (wsId, relPath, root) =>
        `/api/ws/${wsId}/image?path=${encodeURIComponent(relPath)}${root ? `&root=${encodeURIComponent(root)}` : ''}`,
    localImageApiUrl: (wsId, absPath) =>
        `/api/ws/${wsId}/local?path=${encodeURIComponent(absPath)}`,
};

const open = (markdown: string, overrides: Partial<Parameters<typeof openRichMarkdown>[0]> = {}) =>
    openRichMarkdown({ markdown, io, workspaceId: 'ws1', normalizeHtml: (html) => html, ...overrides });

describe('openRichMarkdown', () => {
    it('converts the full markdown when there is no front matter', () => {
        const document = open('# Title\n\nHello world');
        expect(document.frontMatter.kind).toBe('none');
        expect(document.html).toContain('Title');
        expect(document.html).toContain('Hello world');
    });

    it('strips valid front matter and converts only the body', () => {
        const document = open('---\ntitle: My Note\nstatus: done\n---\n\n# Body Heading\n\nBody text');
        expect(document.frontMatter.kind).toBe('valid');
        expect(document.html).toContain('Body Heading');
        expect(document.html).not.toContain('title:');
    });

    it('falls back to the full markdown when front matter is invalid', () => {
        const markdown = '---\nfoo: [1, 2\n---\n\nBody text';
        const document = open(markdown);
        expect(document.frontMatter.kind).toBe('invalid');
        expect(document.html).toContain('foo');
        expect(document.toMarkdown(document.html)).toBe(markdown);
    });

    it('rewrites relative .attachments image URLs through io.imageApiUrl', () => {
        const document = open('![alt](.attachments/pic.png)', { root: 'notes' });
        expect(document.html).toContain(io.imageApiUrl('ws1', '.attachments/pic.png', 'notes'));
    });

    it('rewrites absolute local image URLs through io.localImageApiUrl', () => {
        const document = open('![chart](/home/user/chart.png)');
        expect(document.html).toContain(io.localImageApiUrl('ws1', '/home/user/chart.png'));
    });

    it('serializes new content', () => {
        expect(open('').toMarkdown('<p>Hello world</p>')).toBe('Hello world\n');
    });

    it.each([
        ['LF', '---\ntitle: X\n---\n\nold body\n', '---\ntitle: X\n---\n\nnew body\n'],
        ['no blank line', '---\ntitle: X\n---\nold body\n', '---\ntitle: X\n---\nnew body\n'],
        ['CRLF', '---\r\ntitle: X\r\n---\r\n\r\nold body\r\n', '---\r\ntitle: X\r\n---\r\n\r\nnew body\r\n'],
    ])('keeps the front matter block as written (%s)', (_name, markdown, expected) => {
        expect(open(markdown).toMarkdown('<p>new body</p>')).toBe(expected);
    });

    it('adds a body to a document that was only front matter', () => {
        const saved = open('---\ntitle: X\n---').toMarkdown('<p>first line</p>');
        expect(saved).toBe('---\ntitle: X\n---\n\nfirst line\n');
    });
});

describe('image and PDF URLs through the rich-editor pipeline', () => {
    // Saving turns API URLs back into paths using the production
    // `/api/raw?root=notes&id=<ws>&path=` shape, so this io mints that shape.
    const rawIo: MarkdownDocumentIO = {
        ...io,
        imageApiUrl: (wsId, relPath) => `/api/raw?root=notes&id=${wsId}&path=${encodeURIComponent(relPath)}`,
        localImageApiUrl: (wsId, absPath) => `/api/raw?root=repo&id=${wsId}&path=${encodeURIComponent(absPath)}`,
    };

    it('saves a new image under its relative path', () => {
        const html = '<p><img src="/api/raw?root=notes&amp;id=ws1&amp;path=.attachments%2Fpic.png" alt="a"></p>';
        expect(open('', { io: rawIo }).toMarkdown(html)).toContain('![a](.attachments/pic.png)');
    });

    it.each([
        '![chart_one](.attachments/pic.png "A title")',
        '![chart](/home/user/my%20chart.png)',
        '![chart](C:\\src\\repo\\chart.png)',
        '![OSDI_2026_Survey.pdf](.attachments/a.pdf)',
    ])('keeps %s as written when another block is edited', (image) => {
        const document = open(`${image}\n\nold\n`, { io: rawIo, root: 'notes' });
        expect(document.html).toContain('/api/raw?');
        expect(document.toMarkdown(document.html.replace('old', 'new'))).toBe(`${image}\n\nnew\n`);
    });

    it('loads an escaped PDF label literally and saves one escape layer', () => {
        const label = 'data-pdf-label="OSDI_2026_Paper_Survey.pdf"';
        const loaded = open('![OSDI\\_2026\\_Paper\\_Survey.pdf](.attachments/a.pdf)\n', { io: rawIo, root: 'notes' });
        expect(loaded.html).toContain(label);

        const saved = open('', { io: rawIo }).toMarkdown(loaded.html);
        expect(saved).toContain('](.attachments/a.pdf)');
        expect(saved).not.toContain('\\\\_');
        expect(open(saved, { io: rawIo, root: 'notes' }).html).toContain(label);
    });
});

describe('buildImageMarkdown', () => {
    it('builds a markdown image tag from a filename and path', () => {
        expect(buildImageMarkdown('pic.png', '.attachments/x.png')).toBe('![pic.png](.attachments/x.png)');
    });

    it('tolerates an empty filename (blank alt text)', () => {
        expect(buildImageMarkdown('', '.attachments/x.png')).toBe('![](.attachments/x.png)');
    });
});

describe('insertTextAtSelection', () => {
    it('replaces the selected range', () => {
        expect(insertTextAtSelection('abcdef', 2, 4, 'XY')).toBe('abXYef');
    });

    it('inserts at the caret when start equals end', () => {
        expect(insertTextAtSelection('abc', 3, 3, 'Z')).toBe('abcZ');
    });

    it('inserts at the start of the document', () => {
        expect(insertTextAtSelection('abc', 0, 0, 'Z')).toBe('Zabc');
    });
});

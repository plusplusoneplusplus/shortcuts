/**
 * The dashboard's read-only Markdown renderer for documents: file previews,
 * release notes, AI replies on comments, work item text and rendered diffs.
 * The Tiptap notes editor is the only other Markdown surface that renders
 * documents, and it is an editor.
 *
 *  - GFM (tables, task lists, strikethrough, autolinks); single newlines do
 *    not break a paragraph, as on GitHub.
 *  - Fenced code goes through forge's `renderCodeBlock` with highlight.js
 *    (line numbers, copy, collapse); `mermaid` fences become diagram
 *    containers that `useMermaid` renders after mount.
 *  - Raw HTML is escaped; only a bare `<br>` survives. Math renders through
 *    KaTeX.
 *  - Tables get the shared `md-table` styling and a copy-as-Markdown button.
 *  - Headings get GitHub-style ids; `#anchor` links scroll to them through the
 *    delegated `.md-anchor-link` handler instead of touching the router hash.
 *  - Local file links keep their href and open through the shared file-link
 *    click delegation; bare file paths in prose become `.file-path-link`
 *    hover previews, as in chat.
 *  - Every top-level block carries `data-line-start` / `data-line-end`, the
 *    1-based lines it spans in the original text (frontmatter included), so
 *    line ranges and selections map back to the source.
 */
import { Marked, type Token, type Tokens } from 'marked';
import { mathMarkedExtension } from '@plusplusoneplusplus/tiptap-kit/math';
import { escapeHtmlText as escapeHtml } from '@plusplusoneplusplus/tiptap-kit/html';
import { renderCodeBlock, renderMermaidContainer, DEFAULT_HTML_EMBED_HEIGHT, isEmbeddableHtmlPath } from '../../diff/markdown-renderer';
import { htmlLineBreakMarkedExtension } from '../htmlLineBreaks';
import { getLocalFileLinkKind } from '../../react/features/chat/conversation/markdownHtml';
import { linkifyFilePaths } from '../../react/shared/file-path-utils';

export interface RenderMarkdownOptions {
    /** Drop a leading YAML frontmatter block from the output (line numbers still count it). */
    stripFrontmatter?: boolean;
    /** Render image links to local `.html` files as live HTML embeds. */
    htmlEmbedEnabled?: boolean;
}

// highlight.js is loaded globally by the dashboard (see MarkdownView).
declare const hljs: {
    highlight: (code: string, options: { language: string }) => { value: string };
    highlightAuto: (code: string) => { value: string };
} | undefined;

const FRONTMATTER_PATTERN = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;

function escapeAttr(value: string): string {
    return escapeHtml(value).replace(/"/g, '&quot;').replace(/\n/g, '&#10;');
}

function highlight(code: string, language: string): string {
    if (typeof hljs === 'undefined') return escapeHtml(code);
    try {
        return language && language !== 'plaintext'
            ? hljs.highlight(code, { language }).value
            : hljs.highlightAuto(code).value;
    } catch {
        return escapeHtml(code);
    }
}

/** GitHub-style heading slug: lower case, punctuation dropped, spaces to dashes. */
export function headingSlug(text: string): string {
    return text
        .toLowerCase()
        .replace(/<[^>]*>/g, '')
        .replace(/&[a-z0-9#]+;/g, '')
        .replace(/[^\p{L}\p{N}\s_-]/gu, '')
        .trim()
        .replace(/\s/g, '-');
}

function createMarked(options: RenderMarkdownOptions, state: { slugs: Map<string, number>; blocks: number }): Marked {
    return new Marked({
        gfm: true,
        breaks: false,
        renderer: {
            code(code: string, infostring: string | undefined): string {
                const language = (infostring ?? '').trim().split(/\s+/)[0] || '';
                const id = `md-block-${++state.blocks}`;
                const lineCount = code.split('\n').length;
                if (language.toLowerCase() === 'mermaid') {
                    return renderMermaidContainer({ language: 'mermaid', startLine: 1, endLine: lineCount + 2, code, id, isMermaid: true });
                }
                return renderCodeBlock(
                    { language: language || 'plaintext', startLine: 1, endLine: lineCount + 2, code, id, isMermaid: false },
                    { highlight, showLineNumbers: true, showCopyButton: true, showLanguageLabel: true, collapsible: true, defaultExpanded: true },
                );
            },
            html(raw: string): string {
                return escapeHtml(raw);
            },
            heading(text: string, level: number, raw: string): string {
                const base = headingSlug(raw) || 'section';
                const seen = state.slugs.get(base) ?? 0;
                state.slugs.set(base, seen + 1);
                const id = seen === 0 ? base : `${base}-${seen}`;
                return `<h${level} id="${escapeAttr(id)}">${text}</h${level}>\n`;
            },
            link(href: string, title: string | null | undefined, text: string): string {
                const url = (href ?? '').trim();
                const titleAttr = title ? ` title="${escapeAttr(title)}"` : '';
                if (url.startsWith('#')) {
                    const anchor = url.slice(1);
                    return `<a href="${escapeAttr(url)}" class="md-anchor-link" data-anchor="${escapeAttr(anchor)}"${titleAttr}>${text}</a>`;
                }
                if (/^\s*(?:javascript|vbscript|data):/i.test(url)) return text;
                if (/^https?:\/\/|^mailto:/i.test(url)) {
                    return `<a href="${escapeAttr(url)}"${titleAttr} target="_blank" rel="noopener noreferrer">${text}</a>`;
                }
                const kind = getLocalFileLinkKind(url);
                const classAttr = kind ? ` class="md-local-file-link md-local-file-link--${kind}"` : '';
                return `<a href="${escapeAttr(url)}"${titleAttr}${classAttr}>${text}</a>`;
            },
            image(href: string, title: string | null | undefined, text: string): string {
                const url = (href ?? '').trim();
                if (options.htmlEmbedEnabled && isEmbeddableHtmlPath(url)) {
                    return `<div class="md-html-embed" data-html-path="${escapeAttr(url)}" data-embed-height="${DEFAULT_HTML_EMBED_HEIGHT}"></div>`;
                }
                const alt = escapeAttr(text || title || 'Image');
                const titleAttr = title ? ` title="${escapeAttr(title)}"` : '';
                if (/^\s*(?:javascript|vbscript):/i.test(url)) return alt;
                if (/^https?:\/\/|^data:image\//i.test(url)) {
                    return `<img src="${escapeAttr(url)}" alt="${alt}"${titleAttr} class="chat-inline-image" loading="lazy">`;
                }
                return `<img data-local-path="${escapeAttr(url)}" alt="${alt}"${titleAttr} class="chat-inline-image">`;
            },
        },
    }).use(mathMarkedExtension, htmlLineBreakMarkedExtension);
}

/** Add source-line attributes to the first element of a block's HTML. */
function stampLines(html: string, start: number, end: number): string {
    return html.replace(/^(\s*<[a-zA-Z][\w-]*)/, `$1 data-line-start="${start}" data-line-end="${end}"`);
}

function countNewlines(text: string): number {
    let n = 0;
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
    return n;
}

function renderTableBlock(token: Tokens.Table, html: string): string {
    const table = html.replace(/^<table>/, '<table class="md-table">');
    const copy = `<button class="md-table-copy-btn" title="Copy as Markdown" data-table-markdown="${escapeAttr(token.raw.trimEnd())}">⧉ Copy</button>`;
    return `<div class="md-table-container">${table.trimEnd()}${copy}</div>\n`;
}

/** Render Markdown to HTML for a read-only document view. */
export function renderMarkdown(content: string, options: RenderMarkdownOptions = {}): string {
    if (!content) return '';
    let text = content.replace(/\r\n/g, '\n');
    let line = 1;
    const frontmatter = FRONTMATTER_PATTERN.exec(text);
    if (frontmatter && options.stripFrontmatter) {
        line += countNewlines(frontmatter[0]);
        text = text.slice(frontmatter[0].length);
    }

    const state = { slugs: new Map<string, number>(), blocks: 0 };
    const marked = createMarked(options, state);
    const tokens = marked.lexer(text);
    const parts: string[] = [];
    for (const token of tokens as Token[]) {
        const raw = token.raw ?? '';
        const start = line;
        line += countNewlines(raw);
        if (token.type === 'space') continue;
        // A block's raw text can carry the blank lines after it; they are not its lines.
        const end = start + countNewlines(raw.replace(/\n+$/, ''));
        const single = Object.assign([token], { links: tokens.links });
        let html = marked.parser(single);
        if (token.type === 'table') html = renderTableBlock(token as Tokens.Table, html);
        if (token.type !== 'code') html = linkifyFilePaths(html);
        parts.push(stampLines(html.trim(), start, end));
    }
    return parts.join('');
}

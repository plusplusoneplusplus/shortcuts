/**
 * The dashboard's read-only Markdown renderer for documents: file previews, release notes, AI replies on comments,
 * work item text and rendered diffs. The Tiptap notes editor is the only other Markdown surface that renders
 * documents, and it is an editor.
 *
 *  - GFM (tables, task lists, strikethrough, autolinks); single newlines do not break a paragraph, as on GitHub.
 *  - Fenced code goes through forge's `renderCodeBlock` with highlight.js (line numbers, copy, collapse); `mermaid`
 *    fences become diagram containers that `useMermaid` renders after mount.
 *  - Raw HTML keeps a safe subset (README-style centered paragraphs, headings, images, picture/source, links,
 *    details, tables); other tags are dropped with their text kept. Relative image paths load through `resolveImage`
 *    when the host gives one. Math renders through KaTeX.
 *  - Tables get the shared `md-table` styling and a copy-as-Markdown button.
 *  - Headings get GitHub-style ids; `#anchor` links scroll to them through the delegated `.md-anchor-link` handler
 *    instead of touching the router hash.
 *  - Local file links keep their href and open through the shared file-link click delegation; bare file paths in
 *    prose become `.file-path-link` hover previews, as in chat.
 *  - Every top-level block carries `data-line-start` / `data-line-end`, the 1-based lines it spans in the original
 *    text (frontmatter included), so line ranges and selections map back to the source.
 */
import type { Token, Tokens } from 'marked';
import { linkifyFilePaths } from '../../react/shared/file-path-utils';
import { tr } from '../../i18n';
import { createMarkdown, escapeAttr } from './markdownCore';
import type { ResolveImageSrc } from './safeHtml';

export { headingSlug } from './markdownCore';

export interface RenderMarkdownOptions {
    /** Drop a leading YAML frontmatter block from the output (line numbers still count it). */
    stripFrontmatter?: boolean;
    /** Render image links to local `.html` files as live HTML embeds. */
    htmlEmbedEnabled?: boolean;
    /** Maps a relative image path in the document to a loadable URL; without it such images stay hidden. */
    resolveImage?: ResolveImageSrc;
}

const FRONTMATTER_PATTERN = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;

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
    const copy = `<button class="md-table-copy-btn" title="${tr('shared.copyAsMarkdown')}" data-table-markdown="${escapeAttr(token.raw.trimEnd())}">${tr('shared.copyTable')}</button>`;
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

    const marked = createMarkdown({
        breaks: false, code: 'document', headingIds: true, safeHtml: true,
        htmlEmbeds: options.htmlEmbedEnabled === true, resolveImage: options.resolveImage,
    });
    const tokens = marked.lexer(text);
    // `parse()` runs the flavor's token hooks; lexing and parsing by block has to run them itself.
    const walk = marked.defaults.walkTokens;
    if (walk) marked.walkTokens(tokens, walk);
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
        // A raw HTML block may sanitize down to bare text; wrap it so it can carry its lines.
        if (token.type === 'html') html = `<div class="md-html-block">${html.trim()}</div>`;
        if (token.type !== 'code') html = linkifyFilePaths(html);
        parts.push(stampLines(html.trim(), start, end));
    }
    return parts.join('');
}

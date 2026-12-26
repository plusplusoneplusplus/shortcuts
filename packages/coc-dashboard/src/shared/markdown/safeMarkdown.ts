/**
 * Safe Markdown for text CoC did not write: AI-supplied questions, pull request descriptions from GitHub or Azure
 * DevOps, and similar.
 *
 *  - Raw HTML is escaped by default; only a bare `<br>` survives, as in chat. With `html: true` (PR descriptions, which
 *    GitHub renders with HTML) it goes through the document sanitizer in safeHtml.ts instead: only allowed tags are
 *    rebuilt, with allowed attributes only (no event handlers, no `style`); scripts, styles and frames go with their
 *    content; forms, inputs and other tags go but keep their text; comments go.
 *  - Link and image URLs with schemes other than http(s), mailto, anchors and relative paths are neutralized to `#`, so
 *    `javascript:`, `data:` and `vbscript:` cannot run. URLs in HTML tags go through the very same rule (after their
 *    entities are decoded), so `<a href>` and `<img src>` end exactly like `[text](url)` and `![alt](url)`.
 *  - External links open in a new tab with rel="noopener noreferrer"; with `mailtoAsText`, `mailto:` links are text.
 *  - Math renders through the shared KaTeX extension.
 */
import type { Marked } from 'marked';
import { createMarkdown } from './markdownCore';

export { sanitizeMarkdownUrl } from './markdownCore';

export interface SafeMarkdownOptions {
    /** Treat single newlines as line breaks (GitHub comment style). Default false. */
    breaks?: boolean;
    /** Show `mailto:` links as plain text instead of links. Default false. */
    mailtoAsText?: boolean;
    /** Render raw HTML through the safe subset instead of escaping it. Default false. */
    html?: boolean;
}

const instances = new Map<string, Marked>();
function marked(options?: SafeMarkdownOptions): Marked {
    const breaks = options?.breaks === true;
    const mailtoAsText = options?.mailtoAsText === true;
    const html = options?.html === true;
    const key = `${breaks}|${mailtoAsText}|${html}`;
    let instance = instances.get(key);
    if (!instance) {
        instance = createMarkdown({ breaks, code: 'plain', safeUrls: true, mailtoAsText, safeHtml: html });
        instances.set(key, instance);
    }
    return instance;
}

/** Block Markdown (paragraphs, lists, code, tables) to safe HTML. */
export function renderSafeMarkdown(src: string, options?: SafeMarkdownOptions): string {
    if (!src) return '';
    return marked(options).parse(src) as string;
}

/** Inline-only Markdown (bold, italic, code, links, images) with no surrounding <p>. */
export function renderSafeMarkdownInline(src: string, options?: SafeMarkdownOptions): string {
    if (!src) return '';
    return marked(options).parseInline(src) as string;
}

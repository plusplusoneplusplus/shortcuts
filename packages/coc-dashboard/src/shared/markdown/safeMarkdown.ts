/**
 * Safe Markdown for text CoC did not write: AI-supplied questions, pull request
 * descriptions from GitHub or Azure DevOps, and similar.
 *
 *  - Raw HTML in the source is escaped (no <script>, no event handlers); only a
 *    bare `<br>` survives, as in chat.
 *  - Link and image URLs with schemes other than http(s), mailto, anchors and
 *    relative paths are neutralized, so `javascript:`, `data:` and `vbscript:`
 *    cannot run.
 *  - External links open in a new tab with rel="noopener noreferrer".
 *  - Math renders through the shared KaTeX extension.
 *
 * It is the `safeUrls` flavor of the shared engine in `markdownCore.ts`.
 */
import type { Marked } from 'marked';
import { createMarkdown } from './markdownCore';

export { sanitizeMarkdownUrl } from './markdownCore';

export interface SafeMarkdownOptions {
    /** Treat single newlines as line breaks (GitHub comment style). Default false. */
    breaks?: boolean;
    /** Show `mailto:` links as plain text instead of links. Default false. */
    mailtoAsText?: boolean;
}

const instances = new Map<string, Marked>();
function marked(options?: SafeMarkdownOptions): Marked {
    const breaks = options?.breaks === true;
    const mailtoAsText = options?.mailtoAsText === true;
    const key = `${breaks}|${mailtoAsText}`;
    let instance = instances.get(key);
    if (!instance) {
        instance = createMarkdown({ breaks, code: 'plain', safeUrls: true, mailtoAsText });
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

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
 * Chat keeps its own renderer in `chat/conversation/markdownHtml.ts`, because it
 * adds embeds, diagrams and file links that only make sense for chat output.
 */
import { Marked } from 'marked';
import { mathMarkedExtension } from '@plusplusoneplusplus/tiptap-kit/math';
import { escapeHtmlText as escapeHtml } from '@plusplusoneplusplus/tiptap-kit/html';
import { htmlLineBreakMarkedExtension } from '../htmlLineBreaks';

export interface SafeMarkdownOptions {
    /** Treat single newlines as line breaks (GitHub comment style). Default false. */
    breaks?: boolean;
    /** Show `mailto:` links as plain text instead of links. Default false. */
    mailtoAsText?: boolean;
}

function escapeAttr(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

const SAFE_URL_RE = /^(?:https?:\/\/|mailto:|#|\/|\.\.?\/)/i;

/** The URL when its scheme is safe to follow, otherwise `#`. */
export function sanitizeMarkdownUrl(href: string | null | undefined): string {
    const raw = (href ?? '').trim();
    if (!raw) return '#';
    if (SAFE_URL_RE.test(raw)) return raw;
    return '#';
}

function createSafeMarked(breaks: boolean, mailtoAsText: boolean): Marked {
    return new Marked({
        gfm: true,
        breaks,
        renderer: {
            html(raw: string): string {
                return escapeHtml(raw);
            },
            link(href: string, title: string | null | undefined, text: string): string {
                if (mailtoAsText && /^mailto:/i.test((href ?? '').trim())) return `<span>${text}</span>`;
                const safeHref = sanitizeMarkdownUrl(href);
                const titleAttr = title ? ` title="${escapeAttr(title)}"` : '';
                const isExternal = /^https?:\/\//i.test(safeHref);
                const target = isExternal ? ' target="_blank" rel="noopener noreferrer"' : '';
                return `<a href="${escapeAttr(safeHref)}"${titleAttr}${target}>${text}</a>`;
            },
            image(href: string, title: string | null | undefined, text: string): string {
                const safeHref = sanitizeMarkdownUrl(href);
                const alt = escapeAttr(text || title || '');
                const titleAttr = title ? ` title="${escapeAttr(title)}"` : '';
                return `<img src="${escapeAttr(safeHref)}" alt="${alt}"${titleAttr} loading="lazy">`;
            },
        },
    }).use(mathMarkedExtension, htmlLineBreakMarkedExtension);
}

const instances = new Map<string, Marked>();
function marked(options?: SafeMarkdownOptions): Marked {
    const breaks = options?.breaks === true;
    const mailtoAsText = options?.mailtoAsText === true;
    const key = `${breaks}|${mailtoAsText}`;
    let instance = instances.get(key);
    if (!instance) {
        instance = createSafeMarked(breaks, mailtoAsText);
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

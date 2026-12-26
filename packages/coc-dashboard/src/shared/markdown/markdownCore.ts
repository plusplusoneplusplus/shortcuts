/**
 * The dashboard's one Markdown engine. Every read-only Markdown view builds its `marked` instance here, so code
 * blocks, diagrams, math, raw HTML handling and link safety behave the same everywhere. The Tiptap notes editor is
 * the only other Markdown surface, and it is an editor.
 *
 * Callers pick a flavor, not a different renderer:
 *  - `renderMarkdown` (documents: file previews, release notes, AI replies, reviews) — GitHub paragraphs, full code
 *    blocks, heading ids, line stamps.
 *  - `chatMarkdownToHtml` (chat turns, canvases) — chat line breaks, compact code blocks, embeds and file-path links.
 *  - `renderSafeMarkdown` (text CoC did not write: Ask User questions, PR descriptions) — every URL sanitized, plain
 *    code; raw HTML escaped, or reduced to the safe subset for PR descriptions.
 */
import { Marked, type Lexer, type MarkedExtension, type Token, type Tokens } from 'marked';
import { mathMarkedExtension } from '@plusplusoneplusplus/tiptap-kit/math';
import { escapeHtmlText as escapeHtml } from '@plusplusoneplusplus/tiptap-kit/html';
import { htmlLineBreakMarkedExtension } from '../htmlLineBreaks';
import { parseCanvasLink } from '../../react/shared/canvasLink';
import { parseFilePathRef, recoverDashboardFileHref } from '../../react/shared/file-path-utils';
import { renderCodeBlock, renderMermaidContainer, type CodeBlockText } from '@plusplusoneplusplus/coc-shared/editor/parsing';
import {
    DEFAULT_HTML_EMBED_HEIGHT,
    isEmbeddableHtmlPath,
} from '@plusplusoneplusplus/coc-shared/editor/rendering';
import { tr } from '../../i18n';
import { isHiddenContentTag, sanitizeHtmlFragment, type ResolveImageSrc, type SanitizeHtmlOptions } from './safeHtml';

const CODE_BLOCK_TEXT: CodeBlockText = {
    lineCount: count => tr('shared.codeLineCount', { count }),
    copyCode: tr('shared.copyCode'),
    collapse: tr('common.collapse'),
    expand: tr('common.expand'),
    showMoreLines: count => tr('shared.showMoreLines', { count }),
    mermaidTitle: tr('shared.mermaidDiagramTitle'),
    loadingDiagram: tr('shared.loadingDiagramDots'),
};

export interface MarkdownFlavor {
    /** Single newlines break lines (chat) instead of joining a paragraph (GitHub). */
    breaks: boolean;
    /**
     * `document`: forge code block with highlight.js, line numbers, copy and collapse. `plain`: `<pre><code>` only.
     * Mermaid fences become diagram containers unless `plain` or `inert`.
     */
    code: 'document' | 'compact' | 'plain';
    /** Give headings GitHub-style ids and render `#anchor` links as in-page scroll links. */
    headingIds?: boolean;
    /** Neutralize every URL that is not http(s), mailto, an anchor or a relative path (also in `safeHtml` tags). */
    safeUrls?: boolean;
    /** Show `mailto:` links as plain text (also in `safeHtml` tags). */
    mailtoAsText?: boolean;
    /** Readable untrusted data: no active links, images, diagrams or embeds. */
    inert?: boolean;
    /** Raw HTML blocks keep their line structure as `<br>` (chat). */
    htmlNewlinesAsBreaks?: boolean;
    /**
     * Raw HTML keeps a safe subset (paragraphs, headings, images, links, picture/source, details, tables, inline
     * styling); other tags are dropped with their text kept. Without it raw HTML is shown escaped.
     */
    safeHtml?: boolean;
    /** Maps a relative image path to a loadable URL (Markdown and HTML images). */
    resolveImage?: ResolveImageSrc;
    /** Image links to local `.html` files render as live embeds. */
    htmlEmbeds?: boolean;
    /** `excalidraw://` links render as diagram embeds. */
    excalidrawEmbeds?: boolean;
    /** `canvas://` / `artifact://` links and bare markers render as canvas embeds. */
    canvasEmbeds?: boolean;
    /** ```svg fences render as live SVG previews. */
    svgFences?: boolean;
}

export function escapeAttr(value: string): string {
    return escapeHtml(value).replace(/"/g, '&quot;').replace(/\n/g, '&#10;');
}

const SAFE_URL_RE = /^(?:https?:\/\/|mailto:|#|\/|\.\.?\/)/i;
const SCRIPT_URL_RE = /^\s*(?:javascript|vbscript|data):/i;

/** The URL when its scheme is safe to follow, otherwise `#`. */
export function sanitizeMarkdownUrl(href: string | null | undefined): string {
    const raw = (href ?? '').trim();
    if (!raw) return '#';
    if (SAFE_URL_RE.test(raw)) return raw;
    return '#';
}

/**
 * Classify a markdown link href that points at a local file so the anchor can show a trailing file-kind icon. Returns
 * null for external URLs, in-page anchors, and other URL schemes (a single-letter "scheme" is a Windows drive).
 */
export function getLocalFileLinkKind(href: string | null | undefined): 'html' | 'source' | null {
    const trimmed = (href ?? '').trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) return null;
    if (/^[a-z][a-z0-9+.-]+:/i.test(trimmed) && !/^file:/i.test(trimmed)) {
        const ref = parseFilePathRef(trimmed);
        if (ref.line === undefined || ref.path.includes(':') || !ref.path.includes('.')) return null;
    }
    return isEmbeddableHtmlPath(trimmed) ? 'html' : 'source';
}

/** Parse an `excalidraw://workspaceId/filename` URL. Returns null if the URL doesn't match the expected format. */
export function parseExcalidrawLink(url: string): { workspaceId: string; diagramPath: string } | null {
    const match = url.match(/^excalidraw:\/\/([^/]+)\/(.+)$/i);
    if (!match) return null;
    const workspaceId = decodeURIComponent(match[1]);
    const diagramPath = decodeURIComponent(match[2]);
    if (!workspaceId || !diagramPath) return null;
    return { workspaceId, diagramPath };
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

// highlight.js is loaded globally by the dashboard (see MarkdownView).
declare const hljs: {
    highlight: (code: string, options: { language: string }) => { value: string };
    highlightAuto: (code: string) => { value: string };
} | undefined;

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

let svgFenceIndex = 0;

/**
 * Inline raw HTML arrives one tag per token, so the text inside an inline `<script>…</script>` would survive as plain
 * text.
 */
function dropHiddenInlineContent(token: Token): void {
    if (token.type === 'table') {
        const table = token as Tokens.Table;
        for (const cell of [...table.header, ...table.rows.flat()]) dropHiddenContent(cell.tokens);
    }
    dropHiddenContent((token as { tokens?: Token[] }).tokens);
}

function dropHiddenContent(children: Token[] | undefined): void {
    if (!children?.some(child => child.type === 'html')) return;
    // Compact in place in one pass: a splice per dropped token made thousands of `<svg>` tags quadratic.
    let closing: RegExp | null = null;
    let kept = 0;
    for (const child of children) {
        if (closing) {
            if (child.type === 'html' && closing.test(child.raw.trim())) closing = null;
            continue;
        }
        children[kept++] = child;
        const open = child.type === 'html' ? /^<([a-z][\w-]*)\b[^>]*?(\/?)>$/i.exec(child.raw.trim()) : null;
        if (open && !open[2] && isHiddenContentTag(open[1])) closing = new RegExp(`^</${open[1]}\\s*>$`, 'i');
    }
    children.length = kept;
}

/**
 * The `safeUrls` rule for one link `href` or image `src`, used by Markdown links and images and by raw HTML tags under
 * `safeHtml`, so both spellings of a link or image end the same way. Returns the URL to write (`#` once neutralized),
 * or null when a link shows only its text (`mailto:` under `mailtoAsText`).
 */
function safeUrl(flavor: MarkdownFlavor, href: string, kind: 'href' | 'src'): string | null {
    const url = href.trim();
    if (kind === 'href' && flavor.mailtoAsText && /^mailto:/i.test(url)) return null;
    return sanitizeMarkdownUrl(url);
}

/** Options for raw HTML under `safeHtml`. With `safeUrls`, HTML link and image URLs follow the Markdown rule exactly. */
function htmlOptions(flavor: MarkdownFlavor): SanitizeHtmlOptions {
    if (!flavor.safeUrls) return { resolveImage: flavor.resolveImage };
    return { urlPolicy: (url, kind) => safeUrl(flavor, url, kind) };
}

/** Cache delimiter searches within one inline source, never across nested sources or parses. */
function cachedMathExtension(): MarkedExtension {
    type Search = { end?: number };
    const searches = new WeakMap<Lexer, () => Search>();
    function searchFor(lexer: Lexer): Search {
        let current = searches.get(lexer);
        if (!current) {
            let search: Search = {};
            current = () => search;
            searches.set(lexer, current);
            const inlineTokens = lexer.inlineTokens;
            // Marked consumes suffixes inside inlineTokens, but recursively calls it with
            // unrelated strings for emphasis and links. Give each call its own cache.
            lexer.inlineTokens = function (...args) {
                const parent = search;
                search = {};
                try {
                    return inlineTokens.apply(this, args);
                } finally {
                    search = parent;
                }
            };
        }
        return current();
    }
    return {
        ...mathMarkedExtension,
        extensions: mathMarkedExtension.extensions?.map(extension => {
            if (!('level' in extension) || extension.level !== 'inline' || !extension.start) return extension;
            return {
                ...extension,
                tokenizer(this: { lexer: Lexer }, source: string, tokens: Token[]) {
                    // Initialize before built-in tokenizers can recurse into bold or links,
                    // even when the first start hint is requested inside that nested text.
                    searchFor(this.lexer);
                    return extension.tokenizer?.call(this, source, tokens);
                },
                start(this: { lexer: Lexer }, source: string) {
                    const search = searchFor(this.lexer);
                    if (search.end === undefined || source.length < search.end) {
                        // A conservative start hint: the unchanged tokenizer decides whether a
                        // delimiter is escaped, a price, or a real formula. Zero means none left.
                        const index = source.search(/\$|\\[([]/);
                        search.end = index < 0 ? 0 : source.length - index;
                    }
                    return search.end === 0 ? undefined : source.length - search.end;
                },
            };
        }),
    };
}

/** A `marked` instance for one flavor. */
export function createMarkdown(flavor: MarkdownFlavor): Marked {
    const inert = flavor.inert === true;
    const sanitizeOptions = htmlOptions(flavor);
    const slugs = new Map<string, number>();
    let blockIndex = 0;
    let mermaidIndex = 0;

    const marked = new Marked({
        gfm: true,
        breaks: flavor.breaks,
        renderer: {
            code(code: string, infostring: string | undefined, escaped: boolean): string {
                const language = (infostring ?? '').trim().split(/\s+/)[0] || '';
                const source = escaped ? code : escapeHtml(code);
                if (inert) return `<pre><code>${source}</code></pre>\n`;
                if (flavor.svgFences && language.toLowerCase() === 'svg') {
                    svgFenceIndex++;
                    return `<div class="md-svg-fence" data-fence-id="md-svg-${svgFenceIndex}">`
                        + `<pre class="md-svg-source" style="display:none"><code>${source}</code></pre></div>\n`;
                }
                const classAttr = language ? ` class="language-${escapeAttr(language)}"` : '';
                if (flavor.code === 'plain') return `<pre><code${classAttr}>${source}\n</code></pre>\n`;
                const lineCount = code.split('\n').length;
                if (language.toLowerCase() === 'mermaid') {
                    const id = `${flavor.code === 'compact' ? 'chat' : 'md'}-mermaid-${++mermaidIndex}`;
                    return renderMermaidContainer({ language: 'mermaid', startLine: 1, endLine: lineCount + 2, code, id, isMermaid: true }, CODE_BLOCK_TEXT);
                }
                const id = `md-block-${++blockIndex}`;
                if (flavor.code === 'document') {
                    return renderCodeBlock(
                        { language: language || 'plaintext', startLine: 1, endLine: lineCount + 2, code, id, isMermaid: false },
                        { text: CODE_BLOCK_TEXT, highlight, showLineNumbers: true, showCopyButton: true, showLanguageLabel: true, collapsible: true, defaultExpanded: true },
                    );
                }
                return `<div class="code-block-container code-block-compact" data-raw="${escapeAttr(code).replace(/&#10;/g, '\n')}">`
                    + `<button type="button" class="code-block-copy" title="${tr('servers.copyAll')}" aria-label="${tr('servers.copyAll')}" aria-live="polite">${tr('common.copy')}</button>`
                    + `<pre class="code-block-content"><code${classAttr}>${source}</code></pre></div>\n`;
            },
            html(raw: string): string {
                if (flavor.safeHtml && !inert) return sanitizeHtmlFragment(raw, sanitizeOptions);
                const escaped = escapeHtml(raw);
                return flavor.htmlNewlinesAsBreaks ? escaped.replace(/\n/g, '<br>') : escaped;
            },
            ...(flavor.headingIds ? {
                heading(text: string, level: number, raw: string): string {
                    const base = headingSlug(raw) || 'section';
                    const seen = slugs.get(base) ?? 0;
                    slugs.set(base, seen + 1);
                    const id = seen === 0 ? base : `${base}-${seen}`;
                    return `<h${level} id="${escapeAttr(id)}">${text}</h${level}>\n`;
                },
            } : {}),
            link(href: string, title: string | null | undefined, text: string): string {
                const titleAttr = title ? ` title="${escapeAttr(title)}"` : '';
                let url = (href ?? '').trim();
                // Repo and server mentions in messages sent to retired Sentinel chats.
                if (url.startsWith('#sentinel-targets/v1/')) {
                    return `<span class="sentinel-target-token" style="border-radius:4px;background:rgba(20,184,166,.16);padding:1px 3px" title="Target context only">${text}</span>`;
                }
                if (inert) return `${text} (${escapeHtml(url)})`;
                if (flavor.safeUrls) {
                    const safe = safeUrl(flavor, url, 'href');
                    if (safe === null) return `<span>${text}</span>`;
                    url = safe;
                } else if (flavor.mailtoAsText && /^mailto:/i.test(url)) return `<span>${text}</span>`;
                else if (SCRIPT_URL_RE.test(url)) return text;
                if (flavor.headingIds && url.startsWith('#') && url.length > 1) {
                    return `<a href="${escapeAttr(url)}" class="md-anchor-link" data-anchor="${escapeAttr(url.slice(1))}"${titleAttr}>${text}</a>`;
                }
                // A pasted copy of a rendered file link carries the dashboard origin.
                if (!flavor.safeUrls) url = recoverDashboardFileHref(url) ?? url;
                if (flavor.excalidrawEmbeds && /^excalidraw:\/\//i.test(url)) {
                    const parsed = parseExcalidrawLink(url);
                    if (parsed) return `<div class="md-excalidraw-embed" data-ws-id="${escapeAttr(parsed.workspaceId)}" data-diagram-path="${escapeAttr(parsed.diagramPath)}"></div>`;
                }
                // A labeled link stays inline; only an unlabeled one becomes a block embed.
                const labeled = text.trim() !== '' && text.trim() !== url;
                if (flavor.canvasEmbeds && /^(canvas|artifact):\/\//i.test(url)) {
                    const parsed = parseCanvasLink(url);
                    if (parsed && labeled) {
                        return `<a href="${escapeAttr(url)}"${titleAttr} class="md-canvas-link" data-canvas-id="${escapeAttr(parsed.canvasId)}"${parsed.owner ? ` data-canvas-reference="${escapeAttr(url)}"` : ''}>${text}</a>`;
                    }
                    if (parsed) return `<div class="md-canvas-embed" data-canvas-id="${escapeAttr(parsed.canvasId)}"${parsed.owner ? ` data-canvas-reference="${escapeAttr(url)}"` : ''}></div>`;
                }
                if (/^https?:\/\/|^mailto:/i.test(url)) {
                    const target = /^https?:/i.test(url) || !flavor.safeUrls ? ' target="_blank" rel="noopener noreferrer"' : '';
                    return `<a href="${escapeAttr(url)}"${titleAttr}${target}>${text}</a>`;
                }
                const kind = flavor.safeUrls ? null : getLocalFileLinkKind(url);
                const classAttr = kind ? ` class="md-local-file-link md-local-file-link--${kind}"` : '';
                return `<a href="${escapeAttr(url)}"${titleAttr}${classAttr}>${text}</a>`;
            },
            image(href: string, title: string | null | undefined, text: string): string {
                const url = (href ?? '').trim();
                if (inert) return escapeHtml(text || title || 'Image');
                const titleAttr = title ? ` title="${escapeAttr(title)}"` : '';
                if (flavor.safeUrls) {
                    return `<img src="${escapeAttr(safeUrl(flavor, url, 'src') ?? '#')}" alt="${escapeAttr(text || title || '')}"${titleAttr} loading="lazy">`;
                }
                if (flavor.htmlEmbeds && isEmbeddableHtmlPath(url)) {
                    return `<div class="md-html-embed" data-html-path="${escapeAttr(url)}" data-embed-height="${DEFAULT_HTML_EMBED_HEIGHT}"></div>`;
                }
                const alt = escapeAttr(text || title || 'Image');
                if (/^\s*(?:javascript|vbscript):/i.test(url)) return alt;
                if (/^https?:\/\/|^data:image\//i.test(url)) {
                    return `<img src="${escapeAttr(url)}" alt="${alt}"${titleAttr} class="chat-inline-image" loading="lazy" onerror="this.onerror=null;this.classList.add('chat-inline-image--error');this.alt='\\u26A0\\uFE0F Image failed to load';">`;
                }
                const resolved = flavor.resolveImage?.(url);
                if (resolved) return `<img src="${escapeAttr(resolved)}" alt="${alt}"${titleAttr} class="chat-inline-image" loading="lazy">`;
                return `<img data-local-path="${escapeAttr(url)}" alt="${alt}"${titleAttr} class="chat-inline-image">`;
            },
        },
    }).use(cachedMathExtension(), htmlLineBreakMarkedExtension);

    if (flavor.safeHtml && !inert) marked.use({ walkTokens: dropHiddenInlineContent });

    if (flavor.canvasEmbeds && !inert) {
        // Tokenize prose only: code spans/fences and link attributes stay literal.
        marked.use({ extensions: [{
            name: 'canvasEmbed',
            level: 'inline',
            start: (source: string) => source.search(/(canvas|artifact):\/\//i),
            tokenizer(source: string) {
                const match = source.match(/^(?:canvas|artifact):\/\/[a-z0-9][a-z0-9-]{0,127}(?:\?[a-z0-9%_=&-]+)?(?=$|[\s<>"'`*\[\](),.!?;:])/i);
                if (!match) return undefined;
                const parsed = parseCanvasLink(match[0]);
                return parsed ? { type: 'canvasEmbed', raw: match[0], canvasId: parsed.canvasId, reference: parsed.owner ? match[0] : undefined } : undefined;
            },
            renderer(token) {
                const embed = token as unknown as { canvasId: string; reference?: string };
                return `<div class="md-canvas-embed" data-canvas-id="${escapeAttr(embed.canvasId)}"${embed.reference ? ` data-canvas-reference="${escapeAttr(embed.reference)}"` : ''}></div>`;
            },
        }] });
    }
    return marked;
}

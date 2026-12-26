/**
 * Raw HTML inside Markdown documents (README-style `<p align="center">`, `<img>`, `<picture>`, `<details>`), reduced
 * to a safe subset.
 *
 * marked hands raw HTML over in fragments: a whole HTML block, or a single inline tag such as `<em>` whose text and
 * closing tag come as separate tokens. So this works tag by tag instead of parsing a tree: every allowed tag is
 * rebuilt from scratch with only allowed attributes and safe URLs, every other tag is dropped with its text kept
 * (script-like elements drop their content too), comments go, and text is escaped.
 */
import { escapeHtmlText } from '@plusplusoneplusplus/tiptap-kit/html';

function escapeAttr(value: string): string {
    return escapeHtmlText(value).replace(/"/g, '&quot;');
}

/** Maps an image `src` that is not http(s) or `data:image` to a URL, or null to drop it. */
export type ResolveImageSrc = (src: string) => string | null;

export interface SanitizeHtmlOptions {
    resolveImage?: ResolveImageSrc;
    /**
     * Replaces the built-in URL checks (and `resolveImage`): every link `href` and image `src` URL, entities decoded,
     * goes through it. Returns the URL to write, or null to drop the attribute (a link then keeps only its text, an
     * image only its alt text). A `srcset` keeps only the candidates it returns unchanged.
     */
    urlPolicy?: (url: string, kind: 'href' | 'src') => string | null;
}

/**
 * The only tags raw HTML may keep: text formatting, headings, lists, tables, quotes, links, images and details. Each
 * is rebuilt with the few attributes below. PR descriptions from anyone use this list too, so keep it small.
 */
export const ALLOWED_TAGS: ReadonlySet<string> = new Set([
    'a', 'abbr', 'b', 'blockquote', 'br', 'center', 'code', 'dd', 'del', 'details', 'div', 'dl', 'dt',
    'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'ins', 'kbd', 'li', 'ol', 'p',
    'picture', 'pre', 'q', 's', 'samp', 'small', 'source', 'span', 'strong', 'sub', 'summary', 'sup',
    'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'tt', 'u', 'ul',
]);

/** Elements whose content is never shown, so it goes with the tag. */
const DROP_WITH_CONTENT = new Set([
    'script', 'style', 'iframe', 'object', 'embed', 'template', 'textarea', 'noscript', 'title',
    'head', 'svg', 'math', 'select', 'xmp', 'noembed', 'noframes',
]);

/** Whether an element's content is never shown (script, style, iframe, svg, ...). */
export function isHiddenContentTag(tag: string): boolean {
    return DROP_WITH_CONTENT.has(tag.toLowerCase());
}

const COMMON_ATTRS = new Set(['align', 'title', 'dir']);
const TAG_ATTRS: Record<string, Set<string>> = {
    a: new Set(['href']),
    img: new Set(['src', 'alt', 'width', 'height']),
    source: new Set(['srcset', 'media', 'type']),
    details: new Set(['open']),
    td: new Set(['colspan', 'rowspan']),
    th: new Set(['colspan', 'rowspan']),
    ol: new Set(['start']),
};

const SIZE_RE = /^\d{1,5}(?:%|px)?$/;
const NUMBER_RE = /^\d{1,4}$/;
const REMOTE_IMAGE_RE = /^(?:https?:\/\/|data:image\/(?:png|gif|jpe?g|webp|avif|bmp);)/i;
const SAFE_HREF_RE = /^(?:https?:|mailto:|#|\/(?!\/)|\.{0,2}\/|[^:/?#]+(?:[/?#]|$))/i;

/**
 * An attribute name or unquoted value never holds `<`, so an unfinished tag stops at the next `<` instead of reading
 * on to the end of the text for each `<` (which took seconds on `<div <a <a <a …`).
 */
const TAG_RE = /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<![^>]*>?|<\?[^>]*>?|<(\/?)([a-zA-Z][\w-]*)((?:\s+[^\s"'<>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/g;
const ATTR_RE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

/** A numeric character reference as browsers read it: 0, surrogates and anything past U+10FFFF become U+FFFD. */
function charFromCode(code: number): string {
    return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : '\uFFFD';
}

function decodeEntities(value: string): string {
    return value
        .replace(/&#x([0-9a-f]+);?/gi, (_m, hex: string) => charFromCode(parseInt(hex, 16)))
        .replace(/&#(\d+);?/g, (_m, dec: string) => charFromCode(Number(dec)))
        .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
}

/** Escape text between tags, keeping well-formed entity references. */
function escapeText(text: string): string {
    return text
        .replace(/&(?!(?:#\d{1,7}|#x[0-9a-f]{1,6}|[a-z][a-z0-9]{1,31});)/gi, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function safeHref(value: string, options: SanitizeHtmlOptions): string | null {
    if (options.urlPolicy) return options.urlPolicy(value, 'href');
    // Strip control characters and whitespace browsers ignore inside schemes.
    const href = value.replace(/[\u0000- \u007f]+/g, '');
    return href && SAFE_HREF_RE.test(href) ? value.trim() : null;
}

function imageSrc(value: string, options: SanitizeHtmlOptions): string | null {
    if (options.urlPolicy) return options.urlPolicy(value, 'src');
    const src = value.trim();
    if (!src || src.startsWith('//')) return null;
    if (REMOTE_IMAGE_RE.test(src)) return src;
    if (/^[a-z][a-z0-9+.-]*:/i.test(src)) return null;
    return options.resolveImage ? options.resolveImage(src) : null;
}

function srcsetValue(value: string, options: SanitizeHtmlOptions): string | null {
    const candidates = value.split(',').map(part => part.trim()).filter(Boolean).flatMap(part => {
        const [url, ...descriptor] = part.split(/\s+/);
        const resolved = options.urlPolicy
            ? (options.urlPolicy(url, 'src') === url ? url : null)
            : imageSrc(url, options);
        return resolved ? [[resolved, ...descriptor].join(' ')] : [];
    });
    return candidates.length ? candidates.join(', ') : null;
}

function buildTag(tag: string, attrText: string, options: SanitizeHtmlOptions): string | null {
    const allowed = TAG_ATTRS[tag];
    const attrs: string[] = [];
    const seen = new Set<string>();
    let alt = '';
    for (const match of attrText.matchAll(ATTR_RE)) {
        const name = match[1].toLowerCase();
        if (seen.has(name) || !(COMMON_ATTRS.has(name) || allowed?.has(name))) continue;
        seen.add(name);
        const value = decodeEntities(match[2] ?? match[3] ?? match[4] ?? '');
        let out: string | null = value;
        switch (name) {
            case 'href': out = safeHref(value, options); break;
            case 'src': out = imageSrc(value, options); break;
            case 'srcset': out = srcsetValue(value, options); break;
            case 'width': case 'height': out = SIZE_RE.test(value.trim()) ? value.trim() : null; break;
            case 'colspan': case 'rowspan': case 'start': out = NUMBER_RE.test(value.trim()) ? value.trim() : null; break;
            case 'open': out = ''; break;
            case 'alt': alt = value; break;
        }
        if (out === null) continue;
        attrs.push(name === 'open' ? 'open' : `${name}="${escapeAttr(out)}"`);
    }
    if (tag === 'img') {
        if (!seen.has('src') || !attrs.some(a => a.startsWith('src='))) return alt ? escapeText(alt) : '';
        attrs.push('loading="lazy"');
    }
    if (tag === 'source' && !attrs.some(a => a.startsWith('srcset='))) return '';
    if (tag === 'a' && attrs.some(a => /^href="https?:/i.test(a))) attrs.push('target="_blank"', 'rel="noopener noreferrer"');
    return `<${tag}${attrs.length ? ' ' + attrs.join(' ') : ''}>`;
}

/** Sanitize one raw HTML fragment from a Markdown document. A bare resolver is the same as `{ resolveImage }`. */
export function sanitizeHtmlFragment(raw: string, options?: ResolveImageSrc | SanitizeHtmlOptions): string {
    const opts: SanitizeHtmlOptions = typeof options === 'function' ? { resolveImage: options } : options ?? {};
    let out = '';
    let last = 0;
    let dropUntil: string | null = null;
    for (const match of raw.matchAll(TAG_RE)) {
        const index = match.index ?? 0;
        if (dropUntil === null) out += escapeText(raw.slice(last, index));
        last = index + match[0].length;
        const name = match[2]?.toLowerCase();
        if (!name) continue; // comment, doctype, CDATA, processing instruction
        const closing = match[1] === '/';
        if (dropUntil !== null) {
            if (closing && name === dropUntil) dropUntil = null;
            continue;
        }
        if (DROP_WITH_CONTENT.has(name)) {
            if (!closing && match[4] !== '/') dropUntil = name;
            continue;
        }
        if (!ALLOWED_TAGS.has(name)) continue;
        if (closing) {
            if (name !== 'br' && name !== 'hr' && name !== 'img' && name !== 'source') out += `</${name}>`;
            continue;
        }
        out += buildTag(name, match[3] ?? '', opts) ?? '';
    }
    if (dropUntil === null) out += escapeText(raw.slice(last));
    return out;
}

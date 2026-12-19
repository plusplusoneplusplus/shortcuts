/**
 * Chat flavor of the shared Markdown engine (`shared/markdown/markdownCore.ts`):
 * chat line breaks, compact code blocks, embeds, Windows path normalization,
 * file-path links, local image proxying and workspace-stamped canvas embeds.
 */
import { rawFilePath } from '@plusplusoneplusplus/coc-shared/coc';
import { parseCanvasLink } from '../../../shared/canvasLink';
import { linkifyFilePaths } from '../../../shared/file-path-utils';
import { toForwardSlashes } from '@plusplusoneplusplus/coc-core/platform/path-utils';
import { createMarkdown, escapeAttr, parseExcalidrawLink } from '../../../../shared/markdown/markdownCore';

export { getLocalFileLinkKind, parseExcalidrawLink } from '../../../../shared/markdown/markdownCore';

/**
 * Parse a `canvas://<id>` or `artifact://<id>` reference marker.
 *
 * The record type is resolved from its persisted descriptor before rendering,
 * so the same marker supports diagram, extension, markdown, and code canvases.
 */
export const parseCanvasEmbedLink = parseCanvasLink;

/**
 * Stamp the workspace id onto canvas embed placeholders. The link renderer and
 * bare-marker tokenizer emit `data-canvas-id` only (they don't know the workspace), so this
 * pass adds `data-ws-id` from the render context once it is available.
 */
function injectCanvasEmbedWorkspace(html: string, wsId: string): string {
    return html.replace(
        /<div class="md-canvas-embed" data-canvas-id="([^"]*)"([^>]*)><\/div>/g,
        (_match, canvasId, reference) => `<div class="md-canvas-embed" data-canvas-id="${canvasId}"${reference} data-ws-id="${escapeAttr(wsId)}"></div>`,
    ).replace(
        /<a href="([^"]*)"([^>]*) class="md-canvas-link"/g,
        (_match, href, rest) => `<a href="${href}"${rest} class="md-canvas-link" data-ws-id="${escapeAttr(wsId)}"`,
    );
}

/**
 * Post-processing: convert bare `excalidraw://...` text in HTML (not already
 * inside a tag attribute or an existing placeholder) into embed divs.
 */
function rewriteBareExcalidrawLinks(html: string): string {
    return html.replace(
        /(?<!="|=')excalidraw:\/\/([^\s<>"']+)/gi,
        (match) => {
            const parsed = parseExcalidrawLink(match);
            if (!parsed) {
                return match;
            }
            return `<div class="md-excalidraw-embed" data-ws-id="${escapeAttr(parsed.workspaceId)}" data-diagram-path="${escapeAttr(parsed.diagramPath)}"></div>`;
        },
    );
}

/**
 * Pre-pass: for every ![alt](url) and [text](url) whose url is a Windows
 * absolute path, normalize backslashes to forward slashes and, if the url
 * contains whitespace, wrap it in <...> so CommonMark parses it correctly.
 */
export function normalizeMarkdownLinkUrls(text: string): string {
    return text.replace(
        /(!?)\[([^\]]*)\]\(([^)\n]+)\)/g,
        (match, bang: string, label: string, url: string) => {
            if (!/^[A-Za-z]:[\\\/]/.test(url)) {
                return match;
            }
            const fwd = toForwardSlashes(url);
            const wrapped = /\s/.test(fwd) ? `<${fwd}>` : fwd;
            return `${bang}[${label}](${wrapped})`;
        },
    );
}

function normalizeWindowsPathsInText(text: string): string {
    return text.replace(/[A-Za-z]:[\\\/][\w.\\/@-]+/g, (match) => toForwardSlashes(match));
}

/**
 * Rewrites `data-local-path` attributes emitted by the image() renderer into
 * proxy URLs served by /api/raw?root=repo&id=<wsId>&path=...
 * Only runs when wsId is available; local-path images remain invisible otherwise.
 */
function rewriteLocalImagePaths(html: string, wsId: string): string {
    return html.replace(
        /(<img\b[^>]*?) data-local-path="([^"]*)"([^>]*>)/g,
        (_match, before, localPath, after) => {
            const proxyUrl = `/api${rawFilePath({ root: 'repo', id: wsId, path: localPath })}`;
            return `${before} src="${proxyUrl}" onerror="this.onerror=null;this.classList.add('chat-inline-image--error');this.removeAttribute('src');"${after}`;
        },
    );
}

/**
 * Convert markdown to semantic HTML using `marked` for chat messages.
 * Produces proper `<h3>`, `<strong>`, `<ul>`, `<pre><code>`, etc.
 * File paths are linkified for hover previews.
 */
export function chatMarkdownToHtml(
    content: string,
    wsId?: string,
    options?: {
        htmlEmbedEnabled?: boolean; excalidrawEmbedEnabled?: boolean; canvasEmbedEnabled?: boolean; svgFenceEnabled?: boolean;
        /** Readable untrusted data without active links, images, diagrams or embeds. */
        inert?: boolean;
    },
): string {
    if (!content || !content.trim()) {
        return '';
    }
    const linkNormalized = normalizeMarkdownLinkUrls(content);
    const normalized = normalizeWindowsPathsInText(linkNormalized);
    const inert = options?.inert === true;
    const excalidrawEnabled = !inert && options?.excalidrawEmbedEnabled === true;
    const canvasEnabled = !inert && (options?.canvasEmbedEnabled === true || excalidrawEnabled);
    const svgEnabled = !inert && options?.svgFenceEnabled === true;
    const rendered = createMarkdown({
        breaks: true,
        code: 'compact',
        inert,
        htmlNewlinesAsBreaks: true,
        htmlEmbeds: !inert && options?.htmlEmbedEnabled === true,
        excalidrawEmbeds: excalidrawEnabled,
        canvasEmbeds: canvasEnabled,
        svgFences: svgEnabled,
    }).parse(normalized) as string;
    let html = inert ? rendered : linkifyFilePaths(rendered);
    if (wsId) {
        html = rewriteLocalImagePaths(html, wsId);
    }
    if (excalidrawEnabled) {
        html = rewriteBareExcalidrawLinks(html);
    }
    if (canvasEnabled && wsId) {
        html = injectCanvasEmbedWorkspace(html, wsId);
    }
    return html;
}

/**
 * Drops a trailing Markdown link that is not closed yet (`[text`, `[text]`,
 * `[text](ur`, `![alt](im`) so a streaming reply never shows it as raw text
 * that then turns into a link. Text inside code fences or inline code is kept.
 */
export function holdIncompleteLink(markdown: string): string {
    const fences = markdown.split('\n').filter(line => /^[ \t]*(```|~~~)/.test(line)).length;
    if (fences % 2 !== 0) return markdown;
    const open = markdown.lastIndexOf('[');
    if (open < 0) return markdown;
    const tail = markdown.slice(open + 1);
    if (tail.length > 1000 || tail.includes('\n\n') || tail.includes('`')) return markdown;
    const close = tail.indexOf(']');
    const after = close < 0 ? null : tail.slice(close + 1);
    const incomplete = after === null || after === '' || (after.startsWith('(') && !after.includes(')'));
    if (!incomplete) return markdown;
    const cut = open > 0 && markdown[open - 1] === '!' ? open - 1 : open;
    return markdown.slice(0, cut);
}

export function toContentHtml(
    content: string,
    wsId?: string,
    options?: { htmlEmbedEnabled?: boolean; excalidrawEmbedEnabled?: boolean; canvasEmbedEnabled?: boolean },
): string {
    return chatMarkdownToHtml(content, wsId, options);
}

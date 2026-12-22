/**
 * markdownRichConversion — pure helpers shared by markdown editor surfaces.
 *
 * These compose the lower-level primitives (front matter split/compose,
 * markdown⇄HTML conversion, and image URL rewriting) into the two directions
 * every rich/source markdown editor needs:
 *
 *   markdown  ──openRichMarkdown──▶  HTML for Tiptap `setContent()`
 *   Tiptap HTML ──`toMarkdown()` of the opened document──▶ markdown for saving
 *
 * Keeping the sequence in one place means load, mode-switch, conflict, and
 * live-reload paths cannot drift apart on front matter handling or image URL
 * policy. The helpers are dependency-free of React so they unit-test in
 * isolation.
 */

import type { MarkdownDocumentIO } from './MarkdownDocumentIO';
import {
    composeMarkdownWithFrontMatter,
    parseFrontMatter,
} from '@plusplusoneplusplus/tiptap-kit/front-matter';
import type { FrontMatterParseResult } from '@plusplusoneplusplus/tiptap-kit/front-matter';
import {
    openMarkdownDocument,
    rewriteImageSrcToRelative,
} from '../../features/notes/editor/noteMarkdown';
import { rewriteHtmlImageSrc } from '../../features/notes/editor/NoteEditorIO';

export interface OpenRichMarkdownParams {
    /** Full document markdown, potentially including YAML front matter. */
    markdown: string;
    /** I/O adapter used to resolve image `src` attributes to API URLs. */
    io: MarkdownDocumentIO;
    workspaceId: string;
    root?: string;
    /** The editor's own rendering of an HTML string: `createHtmlNormalizer(editor)`. */
    normalizeHtml: (html: string) => string;
}

export interface RichMarkdownDocument {
    /** HTML suitable for Tiptap `setContent()`, with image `src` rewritten. */
    html: string;
    /** Parsed front matter; `kind: 'valid'` means the block is not part of `html`. */
    frontMatter: FrontMatterParseResult;
    /** `editor.getHTML()` → full document markdown. Blocks that were not edited keep their source text. */
    toMarkdown: (html: string) => string;
}

/**
 * Open document markdown in the rich editor.
 *
 * When the document has valid YAML front matter, only the body is converted; the front matter is returned so callers
 * can surface metadata, and is put back unchanged on save. Invalid or absent front matter falls back to converting
 * the full markdown.
 */
export function openRichMarkdown(params: OpenRichMarkdownParams): RichMarkdownDocument {
    const { markdown, io, workspaceId, root, normalizeHtml } = params;
    const toEditorHtml = (html: string) => rewriteHtmlImageSrc(html, io, workspaceId, root);
    const frontMatter = parseFrontMatter(markdown);
    const body = frontMatter.kind === 'valid' ? frontMatter.frontMatter.body : markdown;
    // The body is the end of the file, so everything before it is the front matter block and its blank lines.
    const beforeBody = markdown.slice(0, markdown.length - body.length);
    const document = openMarkdownDocument(body, {
        // Unedited images must compare equal to what comes back from the editor.
        normalizeHtml: (html) => rewriteImageSrcToRelative(normalizeHtml(toEditorHtml(html))),
    });
    return {
        html: toEditorHtml(document.html),
        frontMatter,
        toMarkdown(html) {
            const edited = document.toMarkdown(rewriteImageSrcToRelative(html));
            if (frontMatter.kind === 'valid' && !body) {
                return composeMarkdownWithFrontMatter(frontMatter.frontMatter, edited);
            }
            return beforeBody + edited;
        },
    };
}

/** Build a markdown image tag for a freshly uploaded image path. */
export function buildImageMarkdown(fileName: string, path: string): string {
    return `![${fileName}](${path})`;
}

/** Insert `insert` into `source` replacing the `[start, end)` range. */
export function insertTextAtSelection(
    source: string,
    start: number,
    end: number,
    insert: string,
): string {
    return source.slice(0, start) + insert + source.slice(end);
}

export { parseFrontMatter };
export type { FrontMatterParseResult };

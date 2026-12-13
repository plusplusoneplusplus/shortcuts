import {
    createAnchorData,
    DEFAULT_ANCHOR_MATCH_CONFIG,
} from '@plusplusoneplusplus/coc-shared/editor/anchor';
import { selectionToSource } from './sourceAnchors';

export interface MarkdownReviewSelection {
    text: string;
    range: Range;
    startLine: number;
    startColumn: number;
    endLine: number;
    endColumn: number;
}

export function buildMarkdownCommentAnchor(
    rawContent: string,
    startLine: number,
    endLine: number,
    startColumn: number,
    endColumn: number,
) {
    try {
        return createAnchorData(rawContent, startLine, endLine, startColumn, endColumn, DEFAULT_ANCHOR_MATCH_CONFIG);
    } catch {
        return undefined;
    }
}

/**
 * Resolve a rendered markdown selection back to source coordinates through the
 * renderer's block line stamps (see `sourceAnchors.ts`). `lineShift` is how many
 * lines the rendered text sits below the stored source (a code file rendered
 * inside a fence is one). Null when the selection is outside the document.
 */
export function resolveMarkdownReviewSelection(
    renderedSource: string,
    previewEl: HTMLElement,
    range: Range,
    text: string,
    lineShift = 0,
): MarkdownReviewSelection | null {
    const pos = selectionToSource(renderedSource, previewEl, range);
    if (!pos) return null;
    return {
        text,
        range: range.cloneRange(),
        startLine: Math.max(1, pos.startLine - lineShift),
        startColumn: pos.startColumn,
        endLine: Math.max(1, pos.endLine - lineShift),
        endColumn: pos.endColumn,
    };
}

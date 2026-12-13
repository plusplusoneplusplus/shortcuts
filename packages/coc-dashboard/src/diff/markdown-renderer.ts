/**
 * Raw Markdown source view: per-line syntax highlighting with a line-number
 * gutter, for the review editor's and work item description's Source mode.
 * Rendered Markdown goes through `shared/markdown/renderMarkdown.ts`.
 */

import { applySourceModeHighlighting } from '@plusplusoneplusplus/coc-shared/editor/rendering';

/**
 * Convert markdown content to a source-mode HTML view with per-line syntax
 * highlighting and line-number gutters.
 *
 * Each line is wrapped in a `source-line` div with a `data-line` attribute
 * (1-based) and two child spans: `line-number` and `line-content`.
 * Empty lines render as `<br>` inside the `line-content` span.
 */
export function renderSourceModeToHtml(content: string): string {
    if (!content) return '';

    // Normalize Windows line endings so that \r does not produce extra blank
    // lines or misaligned data-line numbers.
    const text = content.replace(/\r\n/g, '\n');
    const lines = text.split('\n');

    let inCodeBlock = false;
    const htmlParts: string[] = [];

    for (let i = 0; i < lines.length; i++) {
        const lineNum = i + 1;
        const result = applySourceModeHighlighting(lines[i], inCodeBlock);
        inCodeBlock = result.inCodeBlock;

        const lineContent = result.html === '' ? '<br>' : result.html;
        htmlParts.push(
            `<div class="source-line" data-line="${lineNum}">` +
            `<span class="line-number">${lineNum}</span>` +
            `<span class="line-content">${lineContent}</span>` +
            `</div>`
        );
    }

    return '<div class="source-mode-body">' + htmlParts.join('') + '</div>';
}

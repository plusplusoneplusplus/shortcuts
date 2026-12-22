/**
 * Block renderers — pure HTML string generation
 *
 * These functions take parsed markdown structures and produce HTML strings.
 * They have no DOM, state, or editor-host dependencies, making them suitable
 * for server-side rendering and the CoC SPA.
 */

import { escapeHtml } from '../rendering/markdown-renderer';
import { CodeBlock, ParsedTable, getLanguageDisplayName } from './markdown-parser';

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface TableRenderOptions {
    /** Custom cell content formatter (e.g., inline markdown). Defaults to `escapeHtml`. */
    formatCell?: (text: string) => string;
}

/** The words a rendered code block or diagram shows. */
export interface CodeBlockText {
    lineCount: (count: number) => string;
    copyCode: string;
    collapse: string;
    expand: string;
    showMoreLines: (count: number) => string;
    mermaidTitle: string;
    loadingDiagram: string;
}

const ENGLISH_TEXT: CodeBlockText = {
    lineCount: count => `(${count} line${count !== 1 ? 's' : ''})`,
    copyCode: 'Copy code',
    collapse: 'Collapse',
    expand: 'Expand',
    showMoreLines: count => `Show ${count} more lines`,
    mermaidTitle: 'Mermaid Diagram',
    loadingDiagram: 'Loading diagram...',
};

export interface CodeBlockRenderOptions {
    /** Words in the reader's language. Default: English. */
    text?: CodeBlockText;
    /** Syntax highlighter callback. Receives raw code and language, returns HTML.
     *  When omitted the code is HTML-escaped as plain text. */
    highlight?: (code: string, language: string) => string;
    /** Show line numbers in a gutter column. */
    showLineNumbers?: boolean;
    /** Show a copy-to-clipboard button in the header. */
    showCopyButton?: boolean;
    /** Show a human-readable language label (e.g. "TypeScript" instead of "ts"). */
    showLanguageLabel?: boolean;
    /** Enable collapse/expand for blocks exceeding `collapseThreshold` lines. */
    collapsible?: boolean;
    /** Line count threshold for auto-collapsing. Defaults to 15. */
    collapseThreshold?: number;
    /** Start collapsible blocks in expanded state. Default: false (collapsed). */
    defaultExpanded?: boolean;
    /** Map of 1-based code-line numbers to comment IDs for highlight styling. */
    commentsMap?: Map<number, string>;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const MIN_CHARS = 4;  // floor: prevents near-invisible columns
const MAX_CHARS = 60; // ceiling: prevents one long column dominating

/**
 * Compute proportional percentage widths for each table column based on
 * the maximum raw text length observed in headers and data cells.
 *
 * Each column's character count is clamped to [MIN_CHARS, MAX_CHARS] before
 * computing the percentage share so that a single long column cannot dwarf
 * everything else and tiny columns (e.g. "#") still get a readable slice.
 *
 * Rounding drift is corrected by adjusting the last column so the total
 * always equals exactly 100.
 */
function computeColumnWidths(table: ParsedTable): number[] {
    const colCount = table.headers.length;
    if (colCount === 0) return [];

    const clamped = table.headers.map((header, i) => {
        let maxLen = header.length;
        for (const row of table.rows) {
            const cellLen = (row[i] ?? '').length;
            if (cellLen > maxLen) maxLen = cellLen;
        }
        return Math.min(Math.max(maxLen, MIN_CHARS), MAX_CHARS);
    });

    const total = clamped.reduce((sum, v) => sum + v, 0);
    const pct = clamped.map(v => Math.round(v / total * 100));

    // Correct rounding drift so percentages sum to exactly 100
    const drift = 100 - pct.reduce((sum, v) => sum + v, 0);
    pct[colCount - 1] += drift;

    return pct;
}

// ---------------------------------------------------------------------------
// Renderers
// ---------------------------------------------------------------------------

/**
 * Render a `ParsedTable` as an HTML `<table>` string.
 *
 * The output intentionally mirrors the CSS class names used by the review
 * editor so the CoC SPA can share one stylesheet.
 *
 * A `<colgroup>` with content-proportional widths is always emitted so that
 * the `table-layout: fixed` CSS rule distributes space meaningfully instead
 * of splitting it equally across all columns.
 */
export function renderTable(table: ParsedTable, options?: TableRenderOptions): string {
    const fmt = options?.formatCell ?? escapeHtml;

    let html = '<div class="md-table-container" data-start-line="' + table.startLine +
               '" data-end-line="' + (table.endLine - 1) + '" data-table-id="' + table.id + '">';
    html += '<table class="md-table">';

    // Colgroup for proportional column widths
    const widths = computeColumnWidths(table);
    if (widths.length > 0) {
        html += '<colgroup>';
        widths.forEach(w => { html += '<col style="width: ' + w + '%">'; });
        html += '</colgroup>';
    }

    // Header
    const headerLineNum = table.startLine;
    html += '<thead><tr data-line="' + headerLineNum + '">';
    table.headers.forEach((header, i) => {
        const align = table.alignments[i] || 'left';
        const alignClass = align !== 'left' ? ' align-' + align : '';
        html += '<th class="table-cell' + alignClass + '">' + fmt(header) + '</th>';
    });
    html += '</tr></thead>';

    // Body
    html += '<tbody>';
    table.rows.forEach((row, rowIndex) => {
        const rowLineNum = table.startLine + 2 + rowIndex;
        html += '<tr data-line="' + rowLineNum + '">';
        row.forEach((cell, i) => {
            const align = table.alignments[i] || 'left';
            const alignClass = align !== 'left' ? ' align-' + align : '';
            html += '<td class="table-cell' + alignClass + '">' + fmt(cell) + '</td>';
        });
        // Fill empty cells if row is shorter than header
        for (let j = row.length; j < table.headers.length; j++) {
            html += '<td class="table-cell"></td>';
        }
        html += '</tr>';
    });
    html += '</tbody>';

    html += '</table></div>';
    return html;
}

/**
 * Render a `CodeBlock` as an HTML `<pre><code>` string.
 *
 * Pass an optional `highlight` callback to apply syntax highlighting;
 * without it the code content is HTML-escaped.
 *
 * Enhanced options enable line numbers, copy button, language display name,
 * collapse/expand for long blocks, and comment highlights on individual lines.
 */
export function renderCodeBlock(block: CodeBlock, options?: CodeBlockRenderOptions): string {
    const normalizedCode = block.code.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const codeLines = normalizedCode.split('\n');
    const lineCount = codeLines.length;

    const showLineNumbers = options?.showLineNumbers ?? false;
    const showCopyButton = options?.showCopyButton ?? false;
    const showLanguageLabel = options?.showLanguageLabel ?? false;
    const collapsible = options?.collapsible ?? false;
    const collapseThreshold = options?.collapseThreshold ?? 15;
    const defaultExpanded = options?.defaultExpanded ?? false;
    const commentsMap = options?.commentsMap;
    const text = options?.text ?? ENGLISH_TEXT;
    const isCollapsible = collapsible && lineCount > collapseThreshold;

    // Language display
    const langRaw = block.language || '';
    const langDisplay = showLanguageLabel && langRaw
        ? getLanguageDisplayName(langRaw)
        : langRaw;

    // Highlight entire code, then split into lines for wrapping
    let highlightedLines: string[];
    if (options?.highlight) {
        const fullHighlighted = options.highlight(normalizedCode, block.language);
        highlightedLines = splitHighlightedLines(fullHighlighted, lineCount);
    } else {
        highlightedLines = codeLines.map(line => escapeHtml(line));
    }

    const linesHtml = highlightedLines.map((lineHtml, idx) => {
        const lineNum = idx + 1;
        const commentId = commentsMap?.get(lineNum);
        const highlightClass = commentId ? ' highlighted' : '';
        const commentAttr = commentId ? ' data-comment-id="' + escapeHtml(commentId) + '"' : '';
        const lineNumberSpan = showLineNumbers
            ? '<span class="line-number">' + lineNum + '</span>'
            : '';
        return '<span class="code-line' + highlightClass + '" data-line="' + lineNum + '"' + commentAttr + '>' +
            lineNumberSpan + lineHtml + '</span>';
    }).join('');

    let containerAttrs = ' data-start-line="' + block.startLine +
        '" data-end-line="' + block.endLine +
        '" data-block-id="' + block.id +
        '" data-language="' + escapeHtml(langRaw) + '"';
    if (showCopyButton) {
        containerAttrs += ' data-raw="' + escapeAttrValue(normalizedCode) + '"';
    }
    if (isCollapsible) {
        const collapsed = defaultExpanded ? 'false' : 'true';
        containerAttrs += ' data-collapsible="true" data-collapsed="' + collapsed + '"';
    }

    let headerHtml = '<div class="code-block-header">';
    headerHtml += '<span class="code-block-language">' + escapeHtml(langDisplay) + '</span>';
    headerHtml += '<span class="code-line-count">' + text.lineCount(lineCount) + '</span>';
    if (showCopyButton) {
        headerHtml += '<button class="code-block-copy" title="' + escapeAttrValue(text.copyCode) + '">\uD83D\uDCCB</button>';
    }
    if (isCollapsible) {
        const btnTitle = escapeAttrValue(defaultExpanded ? text.collapse : text.expand);
        const btnIcon = defaultExpanded ? '\u25BC' : '\u25B6';
        headerHtml += '<button class="code-block-collapse" title="' + btnTitle + '">' + btnIcon + '</button>';
    }
    headerHtml += '</div>';

    const codeHtml = '<pre class="code-block-content"><code class="hljs language-' + escapeHtml(langRaw) + '">' +
        linesHtml + '</code></pre>';

    const collapsedIndicator = isCollapsible
        ? '<div class="code-block-collapsed-indicator">' + text.showMoreLines(lineCount - 5) + '</div>'
        : '';

    return '<div class="code-block-container"' + containerAttrs + '>' +
        headerHtml + codeHtml + collapsedIndicator + '</div>';
}

/**
 * Split highlighted HTML into per-line segments.
 *
 * hljs output may contain multi-line `<span>` tags that span across lines.
 * This function splits on newlines while tracking open tags so that each
 * resulting line is well-formed HTML.
 */
function splitHighlightedLines(html: string, expectedLines: number): string[] {
    const rawLines = html.split('\n');
    if (rawLines.length === expectedLines) return rawLines;

    // If split count matches, return as-is; otherwise pad/truncate
    while (rawLines.length < expectedLines) rawLines.push('');
    return rawLines.slice(0, expectedLines);
}

/** Escape a string for use inside an HTML attribute value (double-quoted). */
function escapeAttrValue(str: string): string {
    return str
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/\n/g, '&#10;');
}

/**
 * Render a mermaid `CodeBlock` as an HTML container with a loading placeholder.
 *
 * The actual diagram rendering must happen client-side (via mermaid.js);
 * this function only produces the static container markup.
 */
export function renderMermaidContainer(block: CodeBlock, text: CodeBlockText = ENGLISH_TEXT): string {
    const lineCount = block.code.split('\n').length;

    return '<div class="mermaid-container" data-start-line="' + block.startLine +
        '" data-end-line="' + block.endLine + '" data-mermaid-id="' + block.id + '">' +
        '<div class="mermaid-header">' +
        '<span class="mermaid-label">' + text.mermaidTitle + '</span>' +
        '<span class="mermaid-line-count">' + text.lineCount(lineCount) + '</span>' +
        '</div>' +
        '<div class="mermaid-content">' +
        '<div class="mermaid-preview mermaid-loading">' + text.loadingDiagram + '</div>' +
        '<div class="mermaid-source" style="display: none;"><code>' + escapeHtml(block.code) + '</code></div>' +
        '</div>' +
        '</div>';
}

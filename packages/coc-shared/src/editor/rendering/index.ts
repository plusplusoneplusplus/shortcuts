/**
 * Pure TypeScript rendering primitives for markdown content.
 * These functions have no DOM or editor-host dependencies, so they are
 * string-in, string-out transformations suitable for any environment.
 */

// Markdown rendering
export {
    MarkdownLineResult,
    MarkdownRenderInlineOptions,
    applyInlineMarkdown,
    applyMarkdownHighlighting,
    applySourceModeHighlighting,
    applySourceModeInlineHighlighting,
    escapeHtml,
    generateAnchorId,
    resolveImagePath
} from './markdown-renderer';

export {
    DEFAULT_HTML_EMBED_HEIGHT,
    MAX_HTML_EMBED_HEIGHT,
    MIN_HTML_EMBED_HEIGHT,
    isEmbeddableHtmlPath,
    parseHtmlEmbedTitle,
    type HtmlEmbedOptions,
} from './html-embed';

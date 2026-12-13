/**
 * useMarkdownPreview — shared hook for rendering markdown content with
 * highlight.js syntax highlighting and mermaid diagram support.
 */

import { useEffect } from 'react';
import { renderMarkdownToHtml, renderSourceModeToHtml, type RenderOptions } from '../../../diff/markdown-renderer';
import { renderMarkdown } from '../../../shared/markdown/renderMarkdown';
import { useMermaid } from './useMermaid';
import { useCodeBlockActions } from './useCodeBlockActions';

export interface UseMarkdownPreviewOptions extends RenderOptions {
    /** Raw markdown content to render. */
    content: string;
    /** Ref to the container element that holds the rendered HTML. */
    containerRef: React.RefObject<HTMLElement | null>;
    /** Whether the content is still loading (skip rendering). */
    loading?: boolean;
    /**
     * Controls which rendering pipeline is used.
     * - 'review' (default): full pipeline — renderMarkdownToHtml, hljs, mermaid, code-block handlers
     * - 'source': lightweight source view — renderSourceModeToHtml only, no post-render effects
     */
    viewMode?: 'review' | 'source';
    /**
     * Render with the per-line `div.md-line` highlighter that inline review
     * comments still anchor to. Everything else uses the shared renderer.
     */
    lineAnchoredComments?: boolean;
}

export interface UseMarkdownPreviewResult {
    /** Rendered HTML string ready for dangerouslySetInnerHTML. */
    html: string;
}

export function useMarkdownPreview({
    content,
    containerRef,
    loading,
    viewMode,
    lineAnchoredComments,
    ...renderOptions
}: UseMarkdownPreviewOptions): UseMarkdownPreviewResult {
    const isSourceMode = viewMode === 'source';

    const html = !loading && content
        ? isSourceMode
            ? renderSourceModeToHtml(content)
            : lineAnchoredComments
                ? renderMarkdownToHtml(content, renderOptions)
                : renderMarkdown(content, renderOptions)
        : '';

    // Trigger highlight.js on code blocks NOT already rendered by renderCodeBlock.
    // renderCodeBlock applies hljs.highlight() at render time and wraps lines in
    // .code-line spans with .line-number gutters. Calling hljs.highlightElement()
    // on those blocks would replace the innerHTML and destroy that structure.
    useEffect(() => {
        if (!html || !containerRef.current || isSourceMode) return;
        const hljs = (window as any).hljs;
        if (hljs) {
            containerRef.current.querySelectorAll('pre code').forEach((block: Element) => {
                if (block.closest('.code-block-container')) return;
                hljs.highlightElement(block);
            });
        }
    }, [html, containerRef]);

    // Mermaid diagram rendering — pass a null ref in source mode to suppress
    // mermaid without conditionally calling the hook (Rules of Hooks).
    const mermaidRef = isSourceMode ? { current: null } : containerRef;
    useMermaid(mermaidRef, html);

    // Code block copy/collapse/expand handlers
    useCodeBlockActions(containerRef, [html]);

    return { html };
}

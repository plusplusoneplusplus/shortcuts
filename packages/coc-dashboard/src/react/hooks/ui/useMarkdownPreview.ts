/**
 * useMarkdownPreview — shared hook for rendering markdown content with
 * highlight.js syntax highlighting, mermaid diagrams and inline comment marks.
 */

import { useEffect } from 'react';
import { renderSourceModeToHtml } from '../../../diff/markdown-renderer';
import { renderMarkdown, type RenderMarkdownOptions } from '../../../shared/markdown/renderMarkdown';
import { applyCommentMarks, type CommentMark } from '../../shared/markdown-document/sourceAnchors';
import { useMermaid } from './useMermaid';
import { useCodeBlockActions } from './useCodeBlockActions';

export interface UseMarkdownPreviewOptions extends RenderMarkdownOptions {
    /** Raw markdown content to render. */
    content: string;
    /** Ref to the container element that holds the rendered HTML. */
    containerRef: React.RefObject<HTMLElement | null>;
    /** Whether the content is still loading (skip rendering). */
    loading?: boolean;
    /**
     * Controls which rendering pipeline is used.
     * - 'review' (default): the shared renderer, hljs, mermaid, code-block handlers, comment marks
     * - 'source': lightweight source view — renderSourceModeToHtml only, no post-render effects
     */
    viewMode?: 'review' | 'source';
    /** Inline comments to highlight, in `content` line/column coordinates. */
    comments?: CommentMark[];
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
    comments,
    ...renderOptions
}: UseMarkdownPreviewOptions): UseMarkdownPreviewResult {
    const isSourceMode = viewMode === 'source';

    const html = !loading && content
        ? isSourceMode
            ? renderSourceModeToHtml(content)
            : renderMarkdown(content, renderOptions)
        : '';

    // Mermaid diagram rendering — pass a null ref in source mode to suppress
    // mermaid without conditionally calling the hook (Rules of Hooks).
    const mermaidRef = isSourceMode ? { current: null } : containerRef;
    useMermaid(mermaidRef, html);

    // Code block copy/collapse/expand handlers
    useCodeBlockActions(containerRef, [html]);

    // Comment highlights go on after render, so they never change the HTML string;
    // the cleanup unwraps them before the next pass.
    useEffect(() => {
        const root = containerRef.current;
        if (!html || !root || isSourceMode || !comments?.length) return undefined;
        return applyCommentMarks(root, content, comments);
    }, [html, comments, content, containerRef, isSourceMode]);

    return { html };
}

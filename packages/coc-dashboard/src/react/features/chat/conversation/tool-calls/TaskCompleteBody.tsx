/**
 * TaskCompleteBody — the expanded body of a `task_complete` tool call.
 *
 * The summary is authored by the model as chat markdown, so it goes through the
 * same pipeline an assistant message uses: `chatMarkdownToHtml` for the HTML and
 * the shared `MarkdownView` for rendering. That keeps code highlighting,
 * mermaid/svg fences, interactive tables, canvas embeds and the image lightbox
 * working here exactly as they do in a chat bubble. Workspace-scoped behavior
 * (local image URLs, canvas embeds) comes from the surrounding conversation's
 * `ChatRenderContext`, so nothing global is consulted.
 *
 * Both the card and whisper-row variants render this same component.
 */
import React, { useMemo } from 'react';
import { MarkdownView } from '../../../../shared/MarkdownView';
import { chatMarkdownToHtml } from '../markdownHtml';
import { useChatRenderContext } from '../ChatRenderContext';

export function TaskCompleteBody({ summary }: { summary: string }) {
    const { wsId, htmlEmbedEnabled, excalidrawEmbedEnabled, canvasEmbedEnabled } = useChatRenderContext();

    const html = useMemo(
        () => chatMarkdownToHtml(summary, wsId, { htmlEmbedEnabled, excalidrawEmbedEnabled, canvasEmbedEnabled }),
        [summary, wsId, htmlEmbedEnabled, excalidrawEmbedEnabled, canvasEmbedEnabled],
    );

    if (!html) return null;

    return (
        <div className="task-complete-body" data-testid="task-complete-markdown">
            <MarkdownView html={html} tableWrapToggle />
        </div>
    );
}

/**
 * Inline form of a finished `task_complete` call: the summary is the agent's
 * answer, so it renders as reply text (normal chat type scale, no tool card)
 * under a thin "Task complete" divider. It is always shown in full, even when
 * the turn already ends with assistant text, because the two often differ.
 */
export function TaskCompleteMessage({ summary }: { summary: string }) {
    const { wsId, htmlEmbedEnabled, excalidrawEmbedEnabled, canvasEmbedEnabled } = useChatRenderContext();

    const html = useMemo(
        () => chatMarkdownToHtml(summary, wsId, { htmlEmbedEnabled, excalidrawEmbedEnabled, canvasEmbedEnabled }),
        [summary, wsId, htmlEmbedEnabled, excalidrawEmbedEnabled, canvasEmbedEnabled],
    );

    if (!html) return null;

    return (
        <div className="task-complete-message mt-3" data-testid="task-complete-message">
            <div
                className="flex items-center gap-2 text-xs font-semibold text-[#1a7f37] dark:text-[#3fb950] after:content-[''] after:flex-1 after:border-t after:border-[#d8dee4] dark:after:border-[#3c3c3c]"
                data-testid="task-complete-divider"
            >
                <span aria-hidden="true">✓</span>
                <span>Task complete</span>
            </div>
            <div data-testid="task-complete-markdown">
                <MarkdownView html={html} tableWrapToggle />
            </div>
        </div>
    );
}

/** Status values that still show the regular tool card (no final summary yet). */
const NON_FINAL_STATUSES = new Set(['running', 'pending', 'failed', 'error', 'cancelled']);

/**
 * The summary to show inline for a `task_complete` call, or '' when the call
 * should keep its regular tool card (still running, failed, or empty).
 * Prefers the tool result over `args.summary`, matching the card body.
 */
export function getInlineTaskCompleteSummary(toolCall: {
    toolName?: string;
    name?: string;
    status?: string;
    error?: string;
    result?: unknown;
    args?: unknown;
}): string {
    if ((toolCall.toolName ?? toolCall.name) !== 'task_complete') return '';
    if (toolCall.error || (toolCall.status && NON_FINAL_STATUSES.has(toolCall.status))) return '';
    const fromResult = typeof toolCall.result === 'string' ? toolCall.result.trim() : '';
    if (fromResult) return fromResult;
    let args: unknown = toolCall.args;
    if (typeof args === 'string') {
        try { args = JSON.parse(args); } catch { return ''; }
    }
    const summary = args && typeof args === 'object' ? (args as { summary?: unknown }).summary : undefined;
    return typeof summary === 'string' ? summary.trim() : '';
}

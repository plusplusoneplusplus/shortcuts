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

/** Remove only complete blocks, sentences or lines already visible in this reply. */
export function hideRepeatedTaskCompleteHtml(html: string, visibleHtml: readonly string[]): string {
    const normalize = (text: string) => text.replace(/\s+/g, '');
    const parse = (source: string) => new DOMParser().parseFromString(source, 'text/html').body;
    const seen = visibleHtml.map(source => {
        const previous = parse(source);
        previous.querySelectorAll('script, style, template, [hidden], [aria-hidden="true"], details:not([open])').forEach(node => node.remove());
        previous.querySelectorAll('br').forEach(node => node.replaceWith('\n'));
        return previous.textContent ?? '';
    }).filter(Boolean);
    if (!seen.length) return html;
    const repeated = (text: string) => {
        const value = normalize(text);
        if (!value) return false;
        const escaped = [...value].map(char => char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*');
        const word = /[\p{L}\p{N}_]/u;
        const pattern = new RegExp(`${word.test(value[0]) ? '(?<![\\p{L}\\p{N}_])' : ''}${escaped}${word.test(value[value.length - 1]) ? '(?![\\p{L}\\p{N}_])' : ''}`, 'u');
        return seen.some(previous => pattern.test(previous));
    };
    const body = parse(html);
    // Keep resources and interactive content even when their labels repeat.
    const textOnly = (element: Element) => [element, ...element.querySelectorAll('*')]
        .every(node => /^(P|STRONG|EM|DEL|S|CODE|PRE|SPAN|BLOCKQUOTE|UL|OL|LI|H[1-6]|BR)$/.test(node.tagName)
            && !node.hasAttribute('data-canvas-id'));
    for (const block of body.querySelectorAll('p, pre, blockquote, li, h1, h2, h3, h4, h5, h6')) {
        if (!body.contains(block) || !textOnly(block)) continue;
        const breaks = block.tagName === 'P' ? [...block.querySelectorAll('br')].map(br => {
            const marker = document.createTextNode('\n');
            br.before(marker);
            return { br, marker };
        }) : [];
        const text = block.textContent ?? '';
        if (repeated(text)) {
            block.remove();
        } else if (block.tagName === 'P') {
            // Match across emphasis/code marks, while retaining the new text's HTML.
            const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
            const nodes: { node: Node; start: number; end: number }[] = [];
            let offset = 0;
            while (walker.nextNode()) {
                const node = walker.currentNode;
                nodes.push({ node, start: offset, end: offset + (node.textContent?.length ?? 0) });
                offset = nodes[nodes.length - 1].end;
            }
            const parts = [...text.matchAll(/[^.!?\n]+(?:[.!?]+(?=\s|$)|\n|$)/g)];
            for (const part of parts.reverse()) {
                if (!repeated(part[0])) continue;
                const start = part.index!;
                const end = start + part[0].length;
                for (const entry of nodes) {
                    const from = Math.max(start, entry.start) - entry.start;
                    const to = Math.min(end, entry.end) - entry.start;
                    if (to > from) {
                        const value = entry.node.textContent ?? '';
                        entry.node.textContent = value.slice(0, from) + value.slice(to);
                    }
                }
            }
            if (!block.textContent?.trim()) block.remove();
        }
        for (const { br, marker } of breaks) {
            if (!marker.textContent) br.remove();
            marker.remove();
        }
    }
    for (const list of body.querySelectorAll('ul, ol')) {
        if (!list.textContent?.trim()) list.remove();
    }
    return body.innerHTML.trim();
}

/** A finished call keeps its completion divider even when its summary repeats. */
export function TaskCompleteMessage({ summary, visibleHtml = [] }: { summary: string; visibleHtml?: readonly string[] }) {
    const { wsId, htmlEmbedEnabled, excalidrawEmbedEnabled, canvasEmbedEnabled } = useChatRenderContext();

    const html = useMemo(
        () => hideRepeatedTaskCompleteHtml(
            chatMarkdownToHtml(summary, wsId, { htmlEmbedEnabled, excalidrawEmbedEnabled, canvasEmbedEnabled }), visibleHtml,
        ),
        [summary, wsId, htmlEmbedEnabled, excalidrawEmbedEnabled, canvasEmbedEnabled, visibleHtml],
    );

    return (
        <div className="task-complete-message mt-3" data-testid="task-complete-message">
            <div
                className="flex items-center gap-2 text-xs font-semibold text-[#1a7f37] dark:text-[#3fb950] after:content-[''] after:flex-1 after:border-t after:border-[#d8dee4] dark:after:border-[#3c3c3c]"
                data-testid="task-complete-divider"
            >
                <span aria-hidden="true">✓</span>
                <span>Task complete</span>
            </div>
            {html && <div data-testid="task-complete-markdown">
                <MarkdownView html={html} tableWrapToggle />
            </div>}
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

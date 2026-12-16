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
import React, { useMemo, useState } from 'react';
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
 * '' when every block of the summary is already shown in `visibleHtml`, else the
 * summary unchanged: a part of it is never cut, or a lead-in would end mid-sentence.
 */
export function hideRepeatedTaskCompleteHtml(html: string, visibleHtml: readonly string[]): string {
    const parse = (source: string) => new DOMParser().parseFromString(source, 'text/html').body;
    const normalize = (text: string | null) => (text ?? '').replace(/\s+/g, '');
    const blockKey = (block: Element): string | undefined => {
        // The chat renderer wraps code with a Copy button. Compare the code,
        // and remove its whole wrapper when it repeats.
        const content = block.matches('.code-block-container') ? block.querySelector('pre') : block;
        if (!content?.matches('p, pre, blockquote, ul, ol, table, h1, h2, h3, h4, h5, h6')) return;
        // Resources and interactive embeds stay visible even if their labels match.
        if (![content, ...content.querySelectorAll('*')].every(node =>
            /^(P|STRONG|EM|DEL|S|CODE|PRE|SPAN|BLOCKQUOTE|UL|OL|LI|TABLE|THEAD|TBODY|TFOOT|TR|TH|TD|H[1-6]|BR)$/.test(node.tagName))) return;
        const text = normalize(content.textContent);
        if (!text) return;
        // Keep list membership and table cells distinct from prose and from
        // differently structured lists/tables with the same flattened text.
        return content.matches('ul, ol, table') || content.querySelector('ul, ol, table')
            ? JSON.stringify([content.tagName, [...content.querySelectorAll('ul, ol, li, tr, th, td')]
                .map(node => [node.tagName, normalize(node.textContent)])])
            : JSON.stringify(['text', text]);
    };
    const seen = new Set(visibleHtml.flatMap(source => {
        const previous = parse(source);
        previous.querySelectorAll('script, style, template, [hidden], [aria-hidden="true"], details:not([open])').forEach(node => node.remove());
        return [...previous.children].map(blockKey).filter((key): key is string => key !== undefined);
    }));
    if (!seen.size) return html;
    const body = parse(html);
    const blocks = [...body.children];
    const headingLevel = (block: Element) => /^H[1-6]$/.test(block.tagName) ? Number(block.tagName[1]) : 0;
    const hidden = new Set(blocks.filter(block => {
        const key = blockKey(block);
        return !headingLevel(block) && key !== undefined && seen.has(key);
    }));
    // Work backwards so parent headings see whether their subsections remain.
    for (let i = blocks.length - 1; i >= 0; i--) {
        const level = headingLevel(blocks[i]);
        if (!level) continue;
        let end = i + 1;
        while (end < blocks.length && (!headingLevel(blocks[end]) || headingLevel(blocks[end]) > level)) end++;
        const section = blocks.slice(i + 1, end);
        if (section.length && section.every(block => hidden.has(block))) hidden.add(blocks[i]);
    }
    return blocks.length > 0 && blocks.every(block => hidden.has(block)) ? '' : html;
}

const EMPTY_VISIBLE_HTML: readonly string[] = [];

/** Closing text shorter than this is an announcement, not a report. */
const REPORT_MIN_CHARS = 80;
/** The closing text must also be at least this share of the summary's length to stand in for it. */
const REPORT_MIN_SHARE = 0.5;

function plainTextLength(html: string): number {
    const text = new DOMParser().parseFromString(html, 'text/html').body.textContent ?? '';
    return text.replace(/\s+/g, ' ').trim().length;
}

/** Whether the reply text after the last other tool call is a written report that can stand in for the summary. */
export function endsWithReport(closingHtml: readonly string[], summaryHtml: string): boolean {
    if (closingHtml.length === 0) return false;
    const closing = closingHtml.reduce((n, h) => n + plainTextLength(h), 0);
    return closing >= REPORT_MIN_CHARS && closing >= REPORT_MIN_SHARE * plainTextLength(summaryHtml);
}

/**
 * A finished call keeps its completion divider. The summary shows under it,
 * unless the turn's own report already ends it (folded, one click opens) or
 * every block of it is already shown (nothing under the divider).
 */
export function TaskCompleteMessage({ summary, visibleHtml = EMPTY_VISIBLE_HTML, closingHtml = EMPTY_VISIBLE_HTML }: { summary: string; visibleHtml?: readonly string[]; closingHtml?: readonly string[] }) {
    const [open, setOpen] = useState(false);
    const { wsId, htmlEmbedEnabled, excalidrawEmbedEnabled, canvasEmbedEnabled } = useChatRenderContext();

    const html = useMemo(
        () => hideRepeatedTaskCompleteHtml(
            chatMarkdownToHtml(summary, wsId, { htmlEmbedEnabled, excalidrawEmbedEnabled, canvasEmbedEnabled }), visibleHtml,
        ),
        [summary, wsId, htmlEmbedEnabled, excalidrawEmbedEnabled, canvasEmbedEnabled, visibleHtml],
    );

    const folded = !!html && endsWithReport(closingHtml, html);
    const dividerClass = "flex items-center gap-2 text-xs font-semibold text-[#1a7f37] dark:text-[#3fb950] after:content-[''] after:flex-1 after:border-t after:border-[#d8dee4] dark:after:border-[#3c3c3c]";
    return (
        <div className="task-complete-message mt-3" data-testid="task-complete-message">
            {folded ? (
                <button type="button" onClick={() => setOpen(v => !v)} aria-expanded={open} data-testid="task-complete-divider"
                    className={`${dividerClass} w-full cursor-pointer border-0 bg-transparent p-0 text-left`}>
                    <span aria-hidden="true">✓</span>
                    <span>Task complete</span>
                    <span aria-hidden="true" className="font-normal text-[#8a8a8a]">{open ? '▾' : '▸'}</span>
                </button>
            ) : (
                <div className={dividerClass} data-testid="task-complete-divider">
                    <span aria-hidden="true">✓</span>
                    <span>Task complete</span>
                </div>
            )}
            {html && (!folded || open) && <div data-testid="task-complete-markdown">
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

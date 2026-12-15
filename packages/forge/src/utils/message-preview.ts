import { visiblePromptText } from '@plusplusoneplusplus/coc-shared/chat/visible-prompt-text';

/**
 * Compute a single-line, markdown-stripped preview of a conversation message
 * suitable for display in sidebar rows.
 *
 * Strips: server-injected prompt blocks (chat style, mode, skills), fenced code blocks, inline code spans, image markdown, html tags,
 * and link wrappers (kept as visible text). Collapses all whitespace runs
 * to a single space and truncates to `maxLength` chars (default 120).
 *
 * Returns `undefined` if the cleaned content is empty.
 */
export function computeMessagePreview(content: string | undefined | null, maxLength: number = 120): string | undefined {
    if (!content) return undefined;

    let text = visiblePromptText(content);

    // Drop fenced code blocks entirely (``` ... ```)
    text = text.replace(/```[\s\S]*?```/g, ' ');
    // Drop inline code spans (`code`)
    text = text.replace(/`[^`\n]*`/g, ' ');
    // Drop image markdown ![alt](url)
    text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');
    // Unwrap links [text](url) -> text
    text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
    // Strip raw HTML tags
    text = text.replace(/<[^>]+>/g, ' ');
    // Collapse all whitespace (including newlines) to single spaces
    text = text.replace(/\s+/g, ' ').trim();

    if (text.length === 0) return undefined;
    if (text.length <= maxLength) return text;
    return text.slice(0, maxLength).trimEnd();
}

/** Report section labels a reply leads with ("Outcome:", "**Summary**:"); the row shows what follows. */
const REPLY_LABEL = /^(?:\*\*|__)?(?:outcome|summary|result|results|findings|finding|answer|status|tl;dr|done)(?:\*\*|__)?\s*:\s*(?:\*\*|__)?\s*/i;
/** A line that is only a label: "Outcome:", "**Findings:**". */
const LABEL_LINE = /^(?:\*\*|__)?[\p{L}][\p{L}\p{N} ()/&'-]{0,40}:(?:\*\*|__)?$/u;

/**
 * Drop what reads as layout rather than words in a reply: heading lines,
 * label-only lines, a leading report label, list / quote / table marks,
 * emphasis marks and bare URLs. Each line's words are kept.
 */
function replyWords(content: string): string {
    const text = content
        .replace(/```[\s\S]*?```/g, '\n')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
    const lines: string[] = [];
    for (const raw of text.split('\n')) {
        let line = raw.trim();
        if (!line || /^#{1,6}(\s|$)/.test(line) || LABEL_LINE.test(line)) continue;
        if (/^([-*_]\s*){3,}$/.test(line) || /^\|?[\s:|-]+\|[\s:|-]*$/.test(line)) continue;
        line = line
            .replace(/^(?:>\s*)+/, '')
            .replace(/^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '')
            .replace(REPLY_LABEL, '')
            .replace(/\|/g, ' ');
        if (line) lines.push(line);
    }
    return lines.join('\n')
        .replace(/<?\bhttps?:\/\/[^\s<>()]+>?/g, ' ')
        .replace(/\(\s*\)/g, ' ')
        .replace(/(\*\*|__|~~)/g, '')
        .replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,;:!?]|$)/g, '$1$2')
        .replace(/\s+([.,;:!?])(?=\s|$)/g, '$1');
}

/**
 * A chat row's reply preview: inline code keeps its text (a reply often names
 * files and functions that way), markdown marks, headings, report labels and
 * bare URLs drop, then the usual 200-character preview. When nothing but those
 * is left, the plain preview stands.
 */
export function computeReplyPreview(content: string | undefined | null): string | undefined {
    const code = content?.replace(/`([^`\n]+)`/g, '$1');
    if (!code) return undefined;
    return computeMessagePreview(replyWords(visiblePromptText(code)), 200) ?? computeMessagePreview(code, 200);
}

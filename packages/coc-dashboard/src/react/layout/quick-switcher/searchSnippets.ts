import type { ProcessSearchResult } from '@plusplusoneplusplus/coc-shared/coc';

const HIT_OPEN = '\u0001';
const HIT_CLOSE = '\u0002';

/**
 * Plain, one-line text for a stored message excerpt. Messages are markdown and
 * span lines; shown inline, `## ` headings and table pipes read as noise and
 * paragraphs run together ("…the conversation.Shortcuts still…"), so markdown
 * syntax is dropped and each line break becomes a visible " … " separator.
 */
export function plainSnippetText(text: string): string {
    const lines = text.split(/\r?\n/).map((line) => line
        // Table separator rows (|---|:--:|) carry no text at all.
        .replace(/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/, '')
        .replace(/^\s{0,3}#{1,6}\s+/, '')          // headings
        .replace(/^\s{0,3}>\s?/, '')                // quotes
        .replace(/^\s*(?:[-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?/, '') // list items, task boxes
        .replace(/^\s*(?:```|~~~).*$/, '')          // code fences
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')  // links and images keep their text
        .replace(/\s*\|\s*/g, ' · ')                // table cells
        .replace(/(\*\*|__|~~|`)/g, '')             // bold, strike, code spans
        .replace(/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s).,;:!?]|$)/g, '$1$2') // emphasis
        // Older replies saved the text around a tool call with no break
        // ("help.I'm"); give the run-on sentence its space back.
        .replace(new RegExp(`([a-z][.!?])([${HIT_OPEN}${HIT_CLOSE}]?)(?=[A-Z])`, 'g'), '$1 $2')
        .replace(/^[\s·]+|[\s·]+$/g, '')
        .replace(/\s+/g, ' '));
    return lines.filter((line) => line.replace(new RegExp(`[${HIT_OPEN}${HIT_CLOSE}]`, 'g'), '').length > 0)
        .join(' … ');
}

/**
 * Split an FTS snippet (`<mark>` highlights) into plain text runs; any other
 * markup is dropped, and the text is cleaned by {@link plainSnippetText}.
 */
export function snippetParts(snippet: string): Array<{ text: string; hit: boolean }> {
    // Highlights become sentinels so line-level cleanup sees whole lines.
    const marked = snippet
        .replace(/<mark>/gi, HIT_OPEN)
        .replace(/<\/mark>/gi, HIT_CLOSE)
        .replace(/<[^>]*>/g, '');
    const plain = plainSnippetText(marked);
    const parts: Array<{ text: string; hit: boolean }> = [];
    let hit = false;
    for (const piece of plain.split(new RegExp(`([${HIT_OPEN}${HIT_CLOSE}])`))) {
        if (piece === HIT_OPEN) { hit = true; continue; }
        if (piece === HIT_CLOSE) { hit = false; continue; }
        if (piece) parts.push({ text: piece, hit });
    }
    return parts;
}

/** Best (first-ranked) result per chat, in rank order. */
export function onePerChat(results: readonly ProcessSearchResult[]): ProcessSearchResult[] {
    const seen = new Set<string>();
    return results.filter(r => (seen.has(r.processId) ? false : (seen.add(r.processId), true)));
}

import type { ProcessSearchResult } from '@plusplusoneplusplus/coc-client';

/** Split an FTS snippet (`<mark>` highlights) into plain text runs; any other markup is dropped. */
export function snippetParts(snippet: string): Array<{ text: string; hit: boolean }> {
    const parts: Array<{ text: string; hit: boolean }> = [];
    let hit = false;
    for (const piece of snippet.split(/(<\/?mark>)/i)) {
        if (/^<mark>$/i.test(piece)) { hit = true; continue; }
        if (/^<\/mark>$/i.test(piece)) { hit = false; continue; }
        const text = piece.replace(/<[^>]*>/g, '');
        if (text) parts.push({ text, hit });
    }
    return parts;
}

/** Best (first-ranked) result per chat, in rank order. */
export function onePerChat(results: readonly ProcessSearchResult[]): ProcessSearchResult[] {
    const seen = new Set<string>();
    return results.filter(r => (seen.has(r.processId) ? false : (seen.add(r.processId), true)));
}

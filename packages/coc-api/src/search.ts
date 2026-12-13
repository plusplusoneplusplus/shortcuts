/**
 * Plain-text search snippets with highlight ranges counted in Unicode code
 * points, as `ChatSearchResult` carries them.
 */

export interface SnippetRange { start: number; length: number }

export interface Snippet { snippet: string; highlights: SnippetRange[] }

/** Turn text marked with `<mark>…</mark>` (SQLite FTS5 snippet output) into plain text and ranges. */
export function snippetFromMarked(marked: string): Snippet {
    const highlights: SnippetRange[] = [];
    let snippet: string[] = [];
    for (const [i, piece] of marked.split(/<\/?mark>/).entries()) {
        const chars = Array.from(piece);
        if (i % 2 === 1 && chars.length > 0) {highlights.push({ start: snippet.length, length: chars.length });}
        snippet = snippet.concat(chars);
    }
    return { snippet: snippet.join(''), highlights };
}

/**
 * A short excerpt of `text` around the first case-insensitive match of
 * `query`, with every match in the excerpt highlighted. Undefined when the
 * text does not contain the query.
 */
export function snippetAround(text: string, query: string, radius = 60): Snippet | undefined {
    const needle = Array.from(query.trim().toLowerCase());
    if (needle.length === 0) {return undefined;}
    const chars = Array.from(text.replace(/\s+/g, ' ').trim());
    const lower = chars.map(c => c.toLowerCase());
    const at = (from: number) => {
        for (let i = from; i + needle.length <= lower.length; i++) {
            if (needle.every((c, j) => lower[i + j] === c)) {return i;}
        }
        return -1;
    };
    const first = at(0);
    if (first < 0) {return undefined;}
    const start = Math.max(0, first - radius);
    const end = Math.min(chars.length, first + needle.length + radius);
    const prefix = start > 0 ? '…' : '';
    const highlights: SnippetRange[] = [];
    for (let i = first; i >= 0 && i + needle.length <= end; i = at(i + needle.length)) {
        highlights.push({ start: i - start + (prefix ? 1 : 0), length: needle.length });
    }
    return { snippet: prefix + chars.slice(start, end).join('') + (end < chars.length ? '…' : ''), highlights };
}

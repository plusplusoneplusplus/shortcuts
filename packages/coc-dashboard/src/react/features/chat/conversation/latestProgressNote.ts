/**
 * The newest note a running reply wrote between tool calls, for the live
 * "Responding…" line.
 *
 * Notes arrive as top-level `content` chunks in the turn's timeline (the same
 * shape for Claude, Codex and Copilot). Tool grouping folds one-line notes
 * into the collapsed tool row, and Whisper mode hides every older note, so
 * while a turn runs the newest note is often out of sight. This picks it so
 * the streaming indicator can show it in place of the bare "Responding…".
 */

interface ChunkLike {
    kind: string;
    key: string;
    html?: string;
    toolId?: string;
    parentToolId?: string;
}

/** Key of the chunk built from `turn.content` when a turn has no timeline text: not a note, and out of order with its tools. */
const FALLBACK_CONTENT_KEY = 'content-fallback';

export interface LatestProgressNote {
    key: string;
    text: string;
}

/** Plain text of rendered chat HTML, whitespace collapsed to single spaces. */
export function progressNoteText(html: string): string {
    let text: string;
    if (typeof DOMParser !== 'undefined') {
        text = new DOMParser().parseFromString(html, 'text/html').body.textContent ?? '';
    } else {
        text = html.replace(/<[^>]*>/g, ' ');
    }
    return text.replace(/\s+/g, ' ').trim();
}

/**
 * The newest top-level note, or null when there is none or it is already the
 * last thing on screen (text still streaming in, or the visible tail of a
 * Whisper turn).
 *
 * @param chunks        Ungrouped render chunks of the turn, in timeline order.
 * @param displayChunks The chunks as rendered (after grouping/Whisper).
 */
export function getLatestProgressNote(
    chunks: readonly ChunkLike[],
    displayChunks: readonly ChunkLike[],
): LatestProgressNote | null {
    let noteIndex = -1;
    for (let i = chunks.length - 1; i >= 0; i--) {
        const c = chunks[i];
        if (c.kind === 'content' && !c.parentToolId && c.key !== FALLBACK_CONTENT_KEY && c.html && progressNoteText(c.html)) {
            noteIndex = i;
            break;
        }
    }
    if (noteIndex < 0) { return null; }
    const note = chunks[noteIndex];
    // Nothing ran after the note: it is the reply text streaming in, shown in full.
    if (!chunks.slice(noteIndex + 1).some(c => c.kind === 'tool')) { return null; }
    // Already the last block on screen, right above the indicator.
    const last = displayChunks[displayChunks.length - 1];
    if (last && last.kind === 'content' && last.key === note.key) { return null; }
    return { key: note.key, text: progressNoteText(note.html!) };
}

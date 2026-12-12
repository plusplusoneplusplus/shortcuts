/**
 * Note comment sidecar format. Pure types and conversion, no runtime
 * dependencies beyond the shared comment base types.
 *
 * A note's comments live in `<note-path>.comments.json` (see
 * `notes-sidecar-resolver.ts`) so they travel with the notes repo. Version 2
 * stores the shared comment shape (`comment` + `replies`). Version 1 stored
 * threads of `{ content }` messages; it is converted on read (first message
 * becomes the comment, the rest its replies) and rewritten as v2 on the next
 * change.
 */

import type { BaseComment, BaseReply } from '../tasks/comments/base-comments-manager';

/** Anchor that locates a comment within a note's text content. */
export interface TextAnchor {
    /** The exact text that was highlighted when the comment was created. */
    quotedText: string;
    /** ~50 characters of context before the highlighted text. */
    prefix: string;
    /** ~50 characters of context after the highlighted text. */
    suffix: string;
}

/** A comment on a note, in the shared comment shape. */
export interface NoteComment extends BaseComment {
    /** The anchored text (same as `anchor.quotedText`). */
    selectedText: string;
    /** Comment body. */
    comment: string;
    status: 'open' | 'resolved';
    anchor: TextAnchor;
    /** ISO 8601 timestamp when resolved, if resolved. */
    resolvedAt?: string;
    aiResponse?: string;
    replies?: BaseReply[];
}

/** Sidecar file format v2. */
export interface NoteCommentsFile {
    version: 2;
    comments: NoteComment[];
}

/** Author name given to human replies converted from v1 threads. */
export const NOTE_REPLY_AUTHOR = 'You';

interface V1Message { id: string; content: string; createdAt: string; updatedAt?: string }
interface V1Thread { id: string; status: 'open' | 'resolved'; createdAt: string; resolvedAt?: string; anchor: TextAnchor; comments: V1Message[] }

function fromV1Thread(t: V1Thread): NoteComment {
    const messages = Array.isArray(t.comments) ? [...t.comments].sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? '')) : [];
    const [first, ...rest] = messages;
    const replies: BaseReply[] = rest.map(m => ({
        id: m.id, author: NOTE_REPLY_AUTHOR, text: m.content, createdAt: m.createdAt,
        ...(m.updatedAt ? { updatedAt: m.updatedAt } : {}),
    }));
    const times = [t.createdAt, first?.updatedAt, ...rest.map(m => m.updatedAt ?? m.createdAt)].filter((x): x is string => !!x);
    return {
        id: t.id,
        selectedText: t.anchor?.quotedText ?? '',
        comment: first?.content ?? '',
        status: t.status === 'resolved' ? 'resolved' : 'open',
        anchor: t.anchor,
        createdAt: t.createdAt,
        updatedAt: times.sort().at(-1) ?? t.createdAt,
        ...(t.resolvedAt ? { resolvedAt: t.resolvedAt } : {}),
        ...(replies.length > 0 ? { replies } : {}),
    };
}

/** Read a parsed sidecar of either version as v2 comments (oldest first). */
export function noteCommentsFromSidecar(raw: unknown): NoteComment[] {
    if (!raw || typeof raw !== 'object') return [];
    const file = raw as { version?: unknown; comments?: unknown; threads?: unknown };
    if (file.version === 2) return Array.isArray(file.comments) ? file.comments as NoteComment[] : [];
    const threads = file.threads && typeof file.threads === 'object' ? Object.values(file.threads as Record<string, V1Thread>) : [];
    return threads
        .filter(t => t && typeof t.id === 'string')
        .map(fromV1Thread)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Shared types for the Quick Ask side-notes feature (client side). */

/** Selection anchor with fuzzy-relocation context. */
export interface QuickAskAnchor {
    selectedText: string;
    contextBefore: string;
    contextAfter: string;
    fingerprint: string;
}

/** One persisted question/answer turn of a side-note's follow-up thread. */
export interface ChatSideNoteTurn {
    question?: string;
    answer: string;
}

/** A persisted side-note as returned by the server. */
export interface ChatSideNote {
    id: string;
    processId: string;
    turnIndex: number;
    anchor: QuickAskAnchor;
    question?: string;
    answer: string;
    label: string;
    model?: string;
    /** Persisted follow-up thread, present once a follow-up has been answered. */
    turns?: ChatSideNoteTurn[];
    createdAt: string;
}

/**
 * Client-side view of a side-note, including transient optimistic states that
 * are never persisted (`asking`, `error`).
 */
export interface ClientSideNote extends ChatSideNote {
    /** Lifecycle state for optimistic UI. `ready` items come from the server. */
    status: 'asking' | 'ready' | 'error';
    /** Error text when `status === 'error'`. */
    error?: string;
    /**
     * Live view of the follow-up thread, including turns that are still in flight or failed (which are never
     * persisted). Derived from `turns` on hydrate, so it is always non-empty for a `ready` note.
     */
    thread?: QuickAskTurn[];
}

/** Soft cap on turns in one Quick Ask thread. */
export const MAX_QUICK_ASK_TURNS = 10;

/**
 * One turn of a Quick Ask thread (multi-turn follow-up, notes/paper surfaces). `question` is optional on the first
 * turn (default explain-this) but present on every follow-up.
 */
export interface QuickAskTurn {
    question?: string;
    answer: string;
    status: 'asking' | 'ready' | 'error';
    error?: string;
}

/** Build the clipboard text for a Quick Ask thread. Only ready turns are included. */
export function buildQuickAskTranscript(turns: QuickAskTurn[]): string {
    const ready = turns.filter(t => t.status === 'ready');
    if (ready.length <= 1) {return ready[0]?.answer ?? '';}
    return ready
        .map(t => (t.question ? `Q: ${t.question}\n\nA: ${t.answer}` : t.answer))
        .join('\n\n');
}

/** A captured text selection inside an assistant turn, ready to become a side-note lookup. */
export interface QuickAskSelection {
    turnIndex: number;
    selectedText: string;
    contextBefore: string;
    contextAfter: string;
    /** Viewport rect of the selection (for pill placement). */
    rect: { top: number; left: number; bottom: number; right: number };
}

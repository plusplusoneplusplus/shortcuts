/**
 * PdfQuickAskLayer — Quick Ask (✨ Ask AI) over a PDF's pdf.js text layer.
 *
 * Once a PDF renders through {@link PdfJsRenderer} its text layer is real host
 * DOM, so a drag across a passage yields a live `window.getSelection()` Range —
 * exactly what the chat Quick Ask loop already consumes. This layer reuses that
 * loop wholesale: it watches for selections inside `containerRef`, raises the
 * shared {@link QuickAskPill} (or Cmd/Ctrl+J), expands into {@link QuickAskInput}
 * for an optional custom question, then POSTs the selection ± page context to the
 * stateless `POST /api/quick-ask/answer` endpoint and shows the answer in the
 * shared {@link QuickAskSidenotePopover}.
 *
 * The answer never enters a chat thread and is not saved: it is a one-shot
 * side-note that lives in this component's state.
 *
 * The whole layer is gated behind the same admin `features.quickAskSidenotes`
 * flag as chat side-notes and is a no-op without a `workspaceId`, so it is always
 * safe to mount.
 */

import { useCallback, useMemo } from 'react';
import { requestForWorkspace } from '../../../../repos/cloneRegistry';
import { useCloneBaseUrl } from '../../../../repos/cloneRouting';
import { useQuickAskSidenotesEnabled } from '../../../../hooks/feature-flags/useQuickAskSidenotesEnabled';
import { QuickAskPill } from '../../../chat/quick-ask/QuickAskPill';
import { QuickAskInput } from '../../../chat/quick-ask/QuickAskInput';
import { QuickAskSidenotePopover } from '../../../chat/quick-ask/QuickAskSidenotePopover';
import type { QuickAskSelection } from '../../../chat/quick-ask/types';
import {
    MAX_QUICK_ASK_TURNS as MAX_TURNS, patchQuickAskTurn as patchTurn,
    quickAskHistory as historyBefore, useDocumentQuickAskSelection, useDocumentQuickAskThread,
    type QuickAskHistoryTurn as HistoryTurn,
} from './useDocumentQuickAsk';

export interface PdfQuickAskLayerProps {
    /** The container whose text layer selections should raise the Ask pill. */
    containerRef: React.RefObject<HTMLElement | null>;
    /** Workspace the answer endpoint runs against. Layer is a no-op when absent. */
    workspaceId?: string;
    /** The PDF this layer sits over (keys the open thread to this embed). */
    pdfUrl?: string;
}

function newId(): string {
    try {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
            return crypto.randomUUID();
        }
    } catch {
        /* ignore */
    }
    return 'tmp-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
}

export function PdfQuickAskLayer({ containerRef, workspaceId, pdfUrl }: PdfQuickAskLayerProps) {
    const enabled = useQuickAskSidenotesEnabled() && !!workspaceId;

    const baseUrl = useCloneBaseUrl(workspaceId);
    const owner = useMemo(() => ({ workspaceId, baseUrl, pdfUrl, enabled }), [workspaceId, baseUrl, pdfUrl, enabled]);
    const { open, setOpen, start, advance, beginRequest, closePopover, handleCopy } =
        useDocumentQuickAskThread(owner);

    const { selection, input, inputRef, setInput, clearSelection, cancelInput, handleAsk } =
        useDocumentQuickAskSelection(containerRef, enabled, owner);

    // Run one stateless grounded turn, updating that turn in place by id+index.
    // `history` carries the prior Q/A turns so a follow-up is answered coherently;
    // omitted when empty so turn 0 is byte-for-byte the one-shot request.
    const postTurn = useCallback((
        sel: QuickAskSelection,
        question: string | undefined,
        history: HistoryTurn[],
        noteId: string,
        turnIndex: number,
    ) => {
        if (!workspaceId) {return;}
        const request = beginRequest(noteId, turnIndex);
        const path = `/api/quick-ask/answer?workspace=${encodeURIComponent(workspaceId)}`;
        requestForWorkspace<{ answer?: string; model?: string }>(workspaceId, path, {
            method: 'POST',
            signal: request.signal,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                selectedText: sel.selectedText,
                contextBefore: sel.contextBefore,
                contextAfter: sel.contextAfter,
                question,
                ...(history.length ? { history } : {}),
            }),
        })
            .then(data => {
                if (!request.isCurrent()) return;
                const answer = typeof data?.answer === 'string' ? data.answer : '';
                if (!answer) {throw new Error('Malformed response');}
                setOpen(prev => {
                    const next = patchTurn(prev, noteId, turnIndex, { status: 'ready', answer, error: undefined });
                    return next ? { ...next, note: { ...next.note, model: data.model } } : next;
                });
            })
            .catch(() => {
                if (!request.isCurrent()) return;
                setOpen(prev => patchTurn(prev, noteId, turnIndex, { status: 'error', error: 'Lookup failed' }));
            })
            .finally(request.finish);
    }, [workspaceId, beginRequest, setOpen]);

    // Submit the input: fire the lookup and open the popover with an optimistic
    // "asking" note anchored just below the selection.
    const submitInput = useCallback((question: string) => {
        const sel = inputRef.current;
        setInput(null);
        if (!sel) {return;}
        const trimmed = question.trim() || undefined;
        const id = newId();
        start(sel, trimmed, id, {});
        postTurn(sel, trimmed, [], id, 0);
    }, [postTurn, start, inputRef, setInput]);

    // Per-turn retry (AC-02): re-run turn `turnIndex` with its question and the
    // prior ready turns as history, preserving the rest of the thread.
    const handleRetry = useCallback((turnIndex: number) => {
        advance(turnIndex, (prev, index) => {
            postTurn(
                prev.selection,
                prev.turns[index].question,
                historyBefore(prev.turns, index),
                prev.note.id,
                index,
            );
        });
    }, [postTurn, advance]);

    // Send a follow-up (AC-02): append an asking turn and post it with the
    // accumulated ready turns as grounding history. Blocked at the soft cap.
    const handleSend = useCallback((question: string) => {
        advance(question, (prev, turnIndex) => {
            postTurn(
                prev.selection,
                question,
                historyBefore(prev.turns, turnIndex),
                prev.note.id,
                turnIndex,
            );
        });
    }, [postTurn, advance]);

    const handleDelete = useCallback(() => setOpen(null), []);

    if (!enabled) {return null;}

    return (
        <>
            {selection && !input && (
                <QuickAskPill rect={selection.rect} onAsk={handleAsk} onDismiss={clearSelection} />
            )}

            {input && (
                <QuickAskInput
                    rect={input.rect}
                    onSubmit={submitInput}
                    onCancel={cancelInput}
                />
            )}

            {open && (
                <QuickAskSidenotePopover
                    note={open.note}
                    position={open.position}
                    onClose={closePopover}
                    onCopy={handleCopy}
                    onRetry={() => { /* per-turn retry handled via reply.onRetry */ }}
                    onDelete={handleDelete}
                    reply={{
                        turns: open.turns,
                        onSend: handleSend,
                        onRetry: handleRetry,
                        disabled: open.turns.some(t => t.status === 'asking'),
                        atCap: open.turns.length >= MAX_TURNS,
                        maxTurns: MAX_TURNS,
                    }}
                />
            )}
        </>
    );
}

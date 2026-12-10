/**
 * useNewChatSessionDrop — makes the desktop "+ New chat" button a drop target
 * for session-context drags (AC-01). A drop buffers the dropped item(s) and
 * opens a fresh new-chat composer, which merges them via the existing
 * attached-context path.
 */

import React, { useCallback, useRef, useState } from 'react';
import { dataTransferHasSessionContext, readSessionContextDropPayloads } from '../sessionContextDrop';
import { pushNewChatSeedContext } from '../newChatSeedContext';

export interface UseNewChatSessionDropOptions {
    /** Defaults on. */
    enabled?: boolean;
    /** Workspace the dropped items are seeded into. */
    seedWorkspaceId: string | undefined;
    /** Opens the new-chat composer. */
    openNewChat: (() => void) | undefined;
}

export function useNewChatSessionDrop({ enabled = true, seedWorkspaceId, openNewChat }: UseNewChatSessionDropOptions) {
    const [newChatDropActive, setNewChatDropActive] = useState(false);
    const newChatDropDepthRef = useRef(0);

    const resetNewChatDropState = useCallback(() => {
        newChatDropDepthRef.current = 0;
        setNewChatDropActive(false);
    }, []);

    const handleNewChatDragEnter = useCallback((e: React.DragEvent<HTMLElement>) => {
        if (!enabled || !dataTransferHasSessionContext(e.dataTransfer)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        newChatDropDepthRef.current += 1;
        setNewChatDropActive(true);
    }, [enabled]);

    const handleNewChatDragOver = useCallback((e: React.DragEvent<HTMLElement>) => {
        if (!enabled || !dataTransferHasSessionContext(e.dataTransfer)) return;
        // preventDefault on dragover is required for the accepted MIME so the
        // browser fires a `drop` on this button.
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        setNewChatDropActive(true);
    }, [enabled]);

    const handleNewChatDragLeave = useCallback((e: React.DragEvent<HTMLElement>) => {
        if (!enabled || !dataTransferHasSessionContext(e.dataTransfer)) return;
        newChatDropDepthRef.current = Math.max(0, newChatDropDepthRef.current - 1);
        if (newChatDropDepthRef.current === 0) {
            setNewChatDropActive(false);
        }
    }, [enabled]);

    const handleNewChatDrop = useCallback((e: React.DragEvent<HTMLElement>) => {
        if (!enabled || !dataTransferHasSessionContext(e.dataTransfer)) return;
        e.preventDefault();
        resetNewChatDropState();
        const payloads = readSessionContextDropPayloads(e.dataTransfer);
        if (payloads.length === 0) return;
        // Buffer the items, then open the composer via the normal new-chat flow.
        // The composer drains the buffer and validates each item (workspace
        // alignment, dedupe, cap) before attaching — no auto-send.
        pushNewChatSeedContext(payloads, seedWorkspaceId);
        openNewChat?.();
    }, [enabled, resetNewChatDropState, openNewChat, seedWorkspaceId]);

    return {
        newChatDropActive,
        resetNewChatDropState,
        handleNewChatDragEnter,
        handleNewChatDragOver,
        handleNewChatDragLeave,
        handleNewChatDrop,
    };
}

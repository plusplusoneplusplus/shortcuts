/**
 * What a running turn tells its chat's live activity stream, which coc-server
 * makes (`front-chat-activity.ts` passes the events on to it).
 */

import type { ProcessStore, ProcessOutputEvent } from '@plusplusoneplusplus/forge';
import type { SteeringBoundary } from '@plusplusoneplusplus/coc-shared/coc';
import type { ChatPad, PadEditor } from '@plusplusoneplusplus/coc-native';

// ============================================================================
// SSE Event Payload Types
// ============================================================================

/** Fired immediately after the server accepts a follow-up message. */
export interface MessageQueuedPayload {
    /** Zero-based index of this turn in the conversation. */
    turnIndex: number;
    /** The resolved delivery mode (after defaulting). */
    deliveryMode: 'immediate' | 'enqueue';
    /** What really happened: joined the running turn, or runs as its own turn. */
    delivered: 'steered' | 'queued';
    /** Position in the follow-up queue (1-based). 0 when deliveryMode === 'immediate'. */
    queuePosition: number;
    /** Client-provided optimistic ID echoed back for reconciliation. */
    optimisticId?: string;
}

/** Fired when an immediate-mode message is actively being injected into a live session. */
export interface MessageSteeringPayload {
    /** Zero-based turn index — matches the turnIndex in the preceding message-queued event. */
    turnIndex: number;
    /** Client-provided optimistic ID echoed back for reconciliation. */
    optimisticId?: string;
    boundary?: SteeringBoundary;
    userTurn?: import('@plusplusoneplusplus/forge').ConversationTurn;
}

/** Fired when a pending message is persisted on the process (queued while AI is busy). */
export interface PendingMessageAddedPayload {
    /** The persisted pending message. */
    id: string;
    content: string;
    mode?: string;
    createdAt: string;
    /**
     * Validated base64 image data-URLs attached to the queued follow-up. Broadcast
     * so every connected client can render thumbnails in the QUEUED bubble in real
     * time, without waiting for a page refresh. Omitted when the follow-up carries
     * no images.
     */
    images?: string[];
}

/** Fired when a canvas linked to this process is created or updated by the AI. */
export interface CanvasUpdatedPayload {
    canvasId: string;
    /** Refresh mounted views without opening or selecting a tab. */
    refreshOnly?: boolean;
    /** Persisted kind; Kusto updates refresh without opening or selecting a panel tab. */
    canvasType?: string;
    title: string;
    revision: number;
    editor: 'ai' | 'user';
}

/** Fired after every Chat Pad write; carries the whole pad so open views need no refetch. */
export interface PadUpdatedPayload extends ChatPad {
    editor: PadEditor;
    /** Rows the write added or changed (empty for deletes and user saves). */
    changedRowIds: string[];
}

// ============================================================================
// SSE Emitter Helpers
// ============================================================================

/** Emit a `message-queued` event on a process's SSE channel. */
export function emitMessageQueued(store: ProcessStore, processId: string, payload: MessageQueuedPayload): void {
    store.emitProcessEvent(processId, {
        type: 'message-queued',
        turnIndex: payload.turnIndex,
        deliveryMode: payload.deliveryMode,
        delivered: payload.delivered,
        queuePosition: payload.queuePosition,
        ...(payload.optimisticId !== undefined ? { optimisticId: payload.optimisticId } : {}),
    } as ProcessOutputEvent);
}

/** Emit a `message-steering` event on a process's SSE channel. */
export function emitMessageSteering(store: ProcessStore, processId: string, payload: MessageSteeringPayload): void {
    store.emitProcessEvent(processId, {
        type: 'message-steering',
        turnIndex: payload.turnIndex,
        ...(payload.optimisticId !== undefined ? { optimisticId: payload.optimisticId } : {}),
        ...(payload.boundary ? { boundary: payload.boundary } : {}),
        ...(payload.userTurn ? { userTurn: payload.userTurn } : {}),
    } as ProcessOutputEvent);
}

/** Emit a `pending-message-added` event on a process's SSE channel. */
export function emitPendingMessageAdded(store: ProcessStore, processId: string, payload: PendingMessageAddedPayload): void {
    store.emitProcessEvent(processId, {
        type: 'pending-message-added',
        pendingMessage: {
            id: payload.id,
            content: payload.content,
            mode: payload.mode,
            createdAt: payload.createdAt,
            ...(payload.images && payload.images.length > 0 ? { images: payload.images } : {}),
        },
    } as ProcessOutputEvent);
}

/** Emit a `canvas-updated` event on a process's SSE channel. */
export function emitCanvasUpdated(store: ProcessStore, processId: string, payload: CanvasUpdatedPayload): void {
    store.emitProcessEvent(processId, {
        type: 'canvas-updated',
        canvasUpdate: payload,
    } as unknown as ProcessOutputEvent);
}

/** Emit a `pad-updated` event on a process's SSE channel. */
export function emitPadUpdated(store: ProcessStore, processId: string, payload: PadUpdatedPayload): void {
    store.emitProcessEvent(processId, {
        type: 'pad-updated',
        padUpdate: payload,
    } as unknown as ProcessOutputEvent);
}

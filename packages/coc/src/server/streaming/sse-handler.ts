/**
 * Server-Sent Events endpoint for real-time process output streaming.
 * Clients connect to `GET /api/processes/:id/stream` to receive output chunks
 * as they arrive, followed by a status + done event on completion.
 */

import { writeNamedEvent, writeSseHeaders } from '../shared/sse-writer';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ProcessStore, ProcessOutputEvent, ConversationTurnsPage } from '@plusplusoneplusplus/forge';
import type { AIProcess } from '@plusplusoneplusplus/forge';
import { PAGE_TURNS } from '@plusplusoneplusplus/coc-shared';
import type { WarmStatus } from '@plusplusoneplusplus/coc-agent-sdk';
import { getServerLogger } from '../logging/server-logger';
import { warmStatusBridge, type WarmStatusBridge } from './warm-status-bridge';
import { backgroundTasksRegistry, type BackgroundTasksRegistry } from './background-tasks-registry';
import { readActiveProviderSession } from '../processes/active-provider-session';
import { projectBotControl } from '../processes/bot-control-read-model';
import type { SteeringBoundary } from '@plusplusoneplusplus/coc-client';
import type { ChatPad, PadEditor } from '../pad/pad-store';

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

/**
 * Fired on every `WarmClientRegistry` state transition for the conversation's
 * `(provider, processId)` key (AC-01). The SPA maps `status` to its warm indicator:
 * `warm`/`active` → green, `warming` → amber-pulse, `cold` → invisible. Providers
 * that never stay warm (e.g. Claude) never emit, so the indicator stays invisible.
 */
export interface WarmStatusPayload {
    status: WarmStatus;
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

/**
 * Emit a `warm-status` event on a process's SSE channel. Relayed to the SPA as a
 * `warm_status` SSE event carrying `{ status }` (AC-01). The {@link WarmStatusBridge}
 * is the normal producer; this helper exists for server-internal callers and tests.
 */
export function emitWarmStatus(store: ProcessStore, processId: string, status: WarmStatus): void {
    store.emitProcessEvent(processId, {
        type: 'warm-status',
        warmStatus: status,
    } as unknown as ProcessOutputEvent);
}

/**
 * Handle SSE streaming for a single process.
 *
 * Protocol:
 *   event: conversation-snapshot → { turns: ConversationTurn[], activeProviderSession, runningTurn?, botControl?, sessionTokenLimit?, sessionCurrentTokens?, sessionSystemTokens?, sessionToolTokens?, sessionConversationTokens?, totalTurns?, oldestTurnIndex?, hasMore?, historyRevision? }
 *   event: provider-session     → { activeProviderSession, turnIndex }
 *   event: chunk              → { content: string }
 *   event: tool-start         → { turnIndex, toolCallId, parentToolCallId?, toolName, parameters }
 *   event: tool-complete      → { turnIndex, toolCallId, parentToolCallId?, toolName?, parameters?, result, approvalOutcome? }
 *   event: tool-failed        → { turnIndex, toolCallId, parentToolCallId?, toolName?, parameters?, error, approvalOutcome? }
 *   event: tool-progress      → { toolCallId, parentToolCallId?, toolName?, progressMessage }
 *   event: permission-request → { turnIndex, permissionId, kind, description }
 *   event: workflow-phase    → { phase, status, timestamp, durationMs?, error?, itemCount? }
 *   event: workflow-progress → { phase, totalItems, completedItems, failedItems, percentage, message? }
 *   event: item-process     → { itemIndex, processId, status, phase, itemLabel?, error? }
 *   event: suggestions       → { suggestions: string[], turnIndex: number }
 *   event: ask-user          → { questionId, question, type, options?, defaultValue?, turnIndex }
 *   event: token-usage       → { turnIndex, tokenUsage, cumulativeTokenUsage?, conversationCostEstimate?, sessionTokenLimit?, sessionCurrentTokens?, sessionSystemTokens?, sessionToolTokens?, sessionConversationTokens? }
 *   event: background-tasks  → { backgroundAgents, backgroundShells, backgroundTotalActive, backgroundWaitingForDrain }
 *   event: compaction        → ProviderCompactionEvent (id, phase, trigger, execution?, tokensBefore?, tokensAfter?, error?)
 *   event: canvas-updated    → { canvasId, title, revision, editor }
 *   event: pad-updated       → { rows, note, revision, editor, changedRowIds }
 *   event: warm_status       → { status: 'warming' | 'warm' | 'active' | 'cold' }
 *   event: status             → { status, result?, error?, duration? }
 *   event: done               → { processId }
 *   event: heartbeat          → {}
 */
/** Where a chat activity stream writes: SSE frames, or ChatActivity RPC events. */
export interface ChatActivitySink {
    send(kind: string, data: unknown): void;
    /** The stream is over (the turn finished). */
    end(): void;
    /** Runs `cleanup` once the reader goes away. */
    onClose(cleanup: () => void): void;
}

export interface ChatActivityOptions {
    workspaceId?: string;
    /** Only `warm_status` events, kept open for finished chats too (the `?warm=1` stream). */
    warmOnly?: boolean;
    warmProvider?: string;
}

export interface ChatActivityDeps {
    store: ProcessStore;
    warmBridge?: WarmStatusBridge;
    backgroundTasks?: BackgroundTasksRegistry;
    botManagedConversationsEnabled?: () => boolean;
}

/**
 * SSE transport of {@link streamChatActivity}: `GET /api/processes/:id/stream`.
 */
export async function handleProcessStream(
    req: IncomingMessage,
    res: ServerResponse,
    processId: string,
    store: ProcessStore,
    warmBridge: WarmStatusBridge = warmStatusBridge,
    backgroundTasks: BackgroundTasksRegistry = backgroundTasksRegistry,
    botManagedConversationsEnabled: () => boolean = () => false,
): Promise<void> {
    // Parse workspaceId hint from the query string for direct-path lookup
    const parsed = new URL(req.url ?? '/', 'http://x');
    const sink: ChatActivitySink = {
        send: (kind, data) => writeNamedEvent(res, kind, data),
        end: () => res.end(),
        onClose: cleanup => req.on('close', cleanup),
    };
    const started = await streamChatActivity(processId, {
        workspaceId: parsed.searchParams.get('workspace') ?? parsed.searchParams.get('workspaceId') ?? undefined,
        // Warm-only mode: the SPA opens this lightweight stream purely to receive
        // `warm_status` pushes (AC-02).
        warmOnly: parsed.searchParams.get('warm') === '1',
        warmProvider: parsed.searchParams.get('provider') ?? undefined,
    }, { store, warmBridge, backgroundTasks, botManagedConversationsEnabled }, sink, () => {
        writeSseHeaders(res);
        res.flushHeaders();
    });
    if (!started) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Process not found' }));
    }
}

/**
 * A chat's live activity: a conversation snapshot, then every provider event
 * (chunks, tool calls, token usage, questions, ...) until the turn finishes.
 * Shared by the SSE route and ChatService.WatchChat(activity). Returns false,
 * having sent nothing, when the chat does not exist; `onStart` runs right
 * before the first event.
 */
export async function streamChatActivity(
    processId: string,
    options: ChatActivityOptions,
    deps: ChatActivityDeps,
    sink: ChatActivitySink,
    onStart: () => void = () => {},
): Promise<boolean> {
    const { store } = deps;
    const warmBridge = deps.warmBridge ?? warmStatusBridge;
    const backgroundTasks = deps.backgroundTasks ?? backgroundTasksRegistry;
    const botManagedConversationsEnabled = deps.botManagedConversationsEnabled ?? (() => false);
    const wsId = options.workspaceId;
    const warmOnly = options.warmOnly === true;
    const requestedWarmProvider = asProviderId(options.warmProvider);
    const send = sink.send;
    // 1. Look up the process — 404 if not found
    let history = await store.getProcessHistory(processId, wsId, { limit: PAGE_TURNS });
    let process = history?.process;
    if (!process || (wsId !== undefined && process.metadata?.workspaceId !== wsId)) {
        getServerLogger().warn({ processId }, 'SSE: process not found');
        return false;
    }

    // 2. Start the stream (SSE headers)
    onStart();
    getServerLogger().debug({ processId, warmOnly }, 'SSE stream started');

    if (warmOnly) {
        streamWarmStatusOnly(sink, processId, process, store, warmBridge, requestedWarmProvider);
        return true;
    }

    // 3. For running processes, flush buffered content before replay
    if ((process.status === 'running') && store.requestFlush) {
        await store.requestFlush(processId);
        history = await store.getProcessHistory(processId, wsId, { limit: PAGE_TURNS });
        const refreshed = history?.process;
        if (refreshed && (wsId === undefined || refreshed.metadata?.workspaceId === wsId)) {
            process = refreshed;
        } else {
            getServerLogger().warn({ processId }, 'SSE: process unavailable after flush');
            sink.end();
            return true;
        }
    }

    // 4. Replay persisted conversation history as a structured snapshot
    replayConversationTurns(send, process, botManagedConversationsEnabled(), history?.page);

    // Replay pending ask-user questions whenever the process has them — regardless
    // of status. ChatBaseExecutor finishes its SDK turn with `status='completed'`
    // while an ask is still actionable; the executor is responsible for clearing
    // `pendingAskUser` on answer/skip/cancel, so a non-empty list is the
    // authoritative signal that the user still owes an answer.
    if (process.pendingAskUser && process.pendingAskUser.length > 0) {
        for (const question of process.pendingAskUser) {
            send('ask-user', question);
        }
    }

    // 5. If already completed/failed/cancelled, send final status + close
    if (process.status !== 'running' && process.status !== 'queued') {
        send('status', {
            status: process.status,
            result: process.result,
            error: process.error,
        });
        send('done', { processId });
        sink.end();
        getServerLogger().debug({ processId, eventCount: 0 }, 'SSE stream ended');
        return true;
    }

    // 6. Subscribe to output chunks via store.onProcessOutput
    let cleaned = false;
    let eventCount = 0;
    // Set by the live `background-tasks` relay below. The replayed snapshot is
    // older than any live event, and the client applies last-write-wins, so a
    // live event that lands between the subscribe and the replay must win.
    let sentLiveBackgroundTasks = false;

    // Relay WarmClientRegistry transitions for this conversation process onto
    // this stream as `warm_status` events (AC-01). Interest lives for the life of
    // the stream; providers that never warm (e.g. Claude) simply never fire.
    const streamProvider = resolveProcessWarmProvider(process);
    const unregisterWarm = warmBridge.register({
        store,
        processId,
        provider: streamProvider,
        workingDirectory: process.workingDirectory,
    });

    const cleanup = () => {
        if (cleaned) { return; }
        cleaned = true;
        clearInterval(heartbeat);
        unsubscribe();
        unregisterWarm();
        getServerLogger().debug({ processId, eventCount }, 'SSE stream ended');
    };

    const unsubscribe = store.onProcessOutput(processId, (event) => {
        const eventType = (event as { type: string }).type;
        eventCount++;
        if (event.type === 'provider-session') {
            send('provider-session', {
                activeProviderSession: event.activeProviderSession,
                turnIndex: event.turnIndex,
            });
        } else if (event.type === 'chunk') {
            send('chunk', { content: event.content });
        } else if (event.type === 'tool-start') {
            send('tool-start', {
                turnIndex: event.turnIndex,
                toolCallId: event.toolCallId,
                parentToolCallId: event.parentToolCallId,
                toolName: event.toolName,
                parameters: event.parameters,
            });
        } else if (event.type === 'tool-complete') {
            send('tool-complete', {
                turnIndex: event.turnIndex,
                toolCallId: event.toolCallId,
                parentToolCallId: event.parentToolCallId,
                toolName: event.toolName,
                parameters: event.parameters,
                result: event.result,
                ...(event.approvalOutcome ? { approvalOutcome: event.approvalOutcome } : {}),
            });
        } else if (event.type === 'tool-failed') {
            send('tool-failed', {
                turnIndex: event.turnIndex,
                toolCallId: event.toolCallId,
                parentToolCallId: event.parentToolCallId,
                toolName: event.toolName,
                parameters: event.parameters,
                error: event.error,
                ...(event.approvalOutcome ? { approvalOutcome: event.approvalOutcome } : {}),
            });
        } else if (event.type === 'tool-progress') {
            send('tool-progress', {
                toolCallId: event.toolCallId,
                parentToolCallId: event.parentToolCallId,
                toolName: event.toolName,
                progressMessage: event.progressMessage,
            });
        } else if (event.type === 'permission-request') {
            send('permission-request', {
                turnIndex: event.turnIndex,
                permissionId: event.permissionId,
                kind: event.kind,
                description: event.description,
            });
        } else if (event.type === 'pipeline-phase') {
            send('workflow-phase', event.pipelinePhase);
        } else if (event.type === 'pipeline-progress') {
            send('workflow-progress', event.pipelineProgress);
        } else if (event.type === 'item-process') {
            send('item-process', event.itemProcess);
        } else if (event.type === 'suggestions') {
            send('suggestions', {
                suggestions: event.suggestions,
                turnIndex: event.turnIndex,
            });
        } else if (event.type === 'token-usage') {
            send('token-usage', {
                turnIndex: event.turnIndex,
                tokenUsage: event.tokenUsage,
                cumulativeTokenUsage: event.cumulativeTokenUsage,
                conversationCostEstimate: event.conversationCostEstimate,
                sessionTokenLimit: event.sessionTokenLimit,
                sessionCurrentTokens: event.sessionCurrentTokens,
                ...(event.sessionSystemTokens     != null ? { sessionSystemTokens:     event.sessionSystemTokens }     : {}),
                ...(event.sessionToolTokens       != null ? { sessionToolTokens:       event.sessionToolTokens }       : {}),
                ...(event.sessionConversationTokens != null ? { sessionConversationTokens: event.sessionConversationTokens } : {}),
            });
        } else if (event.type === 'message-queued') {
            send('message-queued', {
                turnIndex: event.turnIndex,
                deliveryMode: event.deliveryMode,
                queuePosition: event.queuePosition,
                ...(event.optimisticId !== undefined ? { optimisticId: event.optimisticId } : {}),
            });
        } else if (event.type === 'message-steering') {
            send('message-steering', {
                turnIndex: event.turnIndex,
                ...(event.optimisticId !== undefined ? { optimisticId: event.optimisticId } : {}),
                ...(event.boundary ? { boundary: event.boundary } : {}),
                ...(event.userTurn ? { userTurn: event.userTurn } : {}),
            });
        } else if (event.type === 'pending-message-added') {
            send('pending-message-added', {
                pendingMessage: event.pendingMessage,
            });
        } else if (event.type === 'ask-user' && event.askUser) {
            send('ask-user', event.askUser);
        } else if (event.type === 'ask-user-cleared') {
            send('ask-user-cleared', {});
        } else if (event.type === 'hook-step') {
            send('hook-step', { hookStep: event.hookStep });
        } else if (event.type === 'background-tasks') {
            sentLiveBackgroundTasks = true;
            send('background-tasks', {
                backgroundAgents: event.backgroundAgents,
                backgroundShells: event.backgroundShells,
                backgroundTotalActive: event.backgroundTotalActive,
                backgroundWaitingForDrain: event.backgroundWaitingForDrain,
            });
        } else if (event.type === 'compaction' && event.compaction) {
            send('compaction', event.compaction);
        } else if (event.type === 'goal-check' && event.goalCheck) {
            send('goal-check', event.goalCheck);
        } else if (event.type === 'mcp-oauth-required' && event.mcpOAuth) {
            send('mcp-oauth-required', event.mcpOAuth);
        } else if (event.type === 'mcp-oauth-completed' && event.mcpOAuth) {
            send('mcp-oauth-completed', event.mcpOAuth);
        } else if (eventType === 'canvas-updated') {
            const canvasUpdate = (event as { canvasUpdate?: CanvasUpdatedPayload }).canvasUpdate;
            if (canvasUpdate) {
                send('canvas-updated', canvasUpdate);
            }
        } else if (eventType === 'pad-updated') {
            const padUpdate = (event as { padUpdate?: PadUpdatedPayload }).padUpdate;
            if (padUpdate) {
                send('pad-updated', padUpdate);
            }
        } else if (eventType === 'warm-status') {
            const warmStatus = (event as { warmStatus?: WarmStatus }).warmStatus;
            const provider = (event as { provider?: string }).provider;
            if (warmStatus && (!provider || provider === streamProvider)) {
                send('warm_status', { status: warmStatus } satisfies WarmStatusPayload);
            }
        } else if (event.type === 'complete') {
            send('status', {
                status: event.status,
                duration: event.duration,
            });
            send('done', { processId });
            cleanup();
            sink.end();
        }
    });

    // 6b. Replay the live background-tasks snapshot so a stream that connects
    // mid-turn learns the turn is parked on a background shell/agent. The
    // `background-tasks` event only fires on change, so without this replay a
    // reload leaves the indicator hidden until the task finally settles.
    // Sent after the subscribe so a live event racing this replay wins; nothing
    // is sent when there is no snapshot (the client must not be told "zero").
    if (!sentLiveBackgroundTasks) {
        const snapshot = backgroundTasks.get(processId);
        if (snapshot) {
            send('background-tasks', {
                backgroundAgents: snapshot.backgroundAgents,
                backgroundShells: snapshot.backgroundShells,
                backgroundTotalActive: snapshot.backgroundTotalActive,
                backgroundWaitingForDrain: snapshot.backgroundWaitingForDrain,
            });
        }
    }

    // 7a. Immediate heartbeat signals the client that the stream is ready
    send('heartbeat', {});

    // 7b. Periodic heartbeat to detect stale connections (every 15s)
    const heartbeat = setInterval(() => {
        send('heartbeat', {});
    }, 15_000);

    // 8. Cleanup on client disconnect
    sink.onClose(cleanup);
    return true;
}

/**
 * Lightweight warm-status-only stream (the `?warm=1` variant of the process
 * stream). It exists so the SPA warm indicator can receive `warm_status` pushes
 * even when the conversation is not running (AC-02): unlike {@link
 * handleProcessStream} it sends no conversation snapshot, relays nothing but
 * `warm-status` events, and never self-closes on a terminal process status — it
 * stays open until the client disconnects. Heartbeats keep the connection alive
 * and let the client detect a stale socket.
 */
function streamWarmStatusOnly(
    sink: ChatActivitySink,
    processId: string,
    process: AIProcess,
    store: ProcessStore,
    warmBridge: WarmStatusBridge,
    requestedProvider?: string,
): void {
    let cleaned = false;
    const send = sink.send;
    const provider = requestedProvider ?? resolveProcessWarmProvider(process);
    const workingDirectory = process.workingDirectory;

    const sendWarmStatus = (status: WarmStatus) => {
        send('warm_status', { status } satisfies WarmStatusPayload);
    };

    // Order matters (closes two gaps):
    //   1. Subscribe to process output FIRST, so a transition emitted between the
    //      bridge registration and now cannot slip past an unattached listener.
    //   2. Register bridge interest, then read the current registry status and
    //      send it as an initial snapshot. If the client warmed before the
    //      browser subscribed, this snapshot delivers that state immediately
    //      instead of waiting for the next transition (AC-02).
    // A transition racing the snapshot can produce a duplicate frame (e.g. `warm`
    // twice); the SPA hook assigns status idempotently, so duplicates are benign.
    const unsubscribe = store.onProcessOutput(processId, (event) => {
        if ((event as { type: string }).type !== 'warm-status') { return; }
        const warmStatus = (event as { warmStatus?: WarmStatus }).warmStatus;
        const eventProvider = (event as { provider?: string }).provider;
        if (warmStatus && (!eventProvider || eventProvider === provider)) {
            sendWarmStatus(warmStatus);
        }
    });

    const unregisterWarm = warmBridge.register({ store, processId, provider, workingDirectory });

    const cleanup = () => {
        if (cleaned) { return; }
        cleaned = true;
        clearInterval(heartbeat);
        unsubscribe();
        unregisterWarm();
        getServerLogger().debug({ processId }, 'SSE warm stream ended');
    };

    // Initial snapshot of the current warm status. `cold` is sent too — it is a
    // valid, useful state after reconnects, unsupported providers, TTL expiry, or
    // a server restart, and the SPA hook accepts it.
    sendWarmStatus(warmBridge.getCurrentStatus(provider, processId, workingDirectory));

    // Immediate heartbeat signals the client the stream is ready; periodic
    // heartbeats keep the connection alive and detect stale sockets.
    send('heartbeat', {});
    const heartbeat = setInterval(() => {
        send('heartbeat', {});
    }, 15_000);

    sink.onClose(cleanup);
}

/**
 * Normalize an attributed provider to the warm-key provider id. Unknown or
 * absent providers default to `copilot` for never-attributed records.
 */
function resolveProviderId(provider: unknown): string {
    return asProviderId(provider) ?? 'copilot';
}

function asProviderId(provider: unknown): string | undefined {
    return provider === 'codex' || provider === 'claude' || provider === 'copilot' || provider === 'opencode' || provider === 'freehand'
        ? provider
        : undefined;
}

function resolveProcessWarmProvider(process: AIProcess): string {
    const turns = process.conversationTurns ?? [];
    for (let i = turns.length - 1; i >= 0; i--) {
        if (turns[i].role === 'user' && turns[i].provider) {
            return resolveProviderId(turns[i].provider);
        }
    }
    return resolveProviderId(readActiveProviderSession(process).provider);
}

/**
 * Replay persisted conversation turns as a single structured snapshot event.
 * Sends the selected turns so the client can reconstruct conversation state.
 * Also includes session-level token tracking data when available.
 */
function replayConversationTurns(
    send: ChatActivitySink['send'],
    process: AIProcess,
    botManagedConversationsEnabled: boolean,
    page?: ConversationTurnsPage,
): void {
    const turns = process.conversationTurns ?? [];
    if (turns.length === 0 && !botManagedConversationsEnabled && !page) { return; }

    const activeProviderSession = readActiveProviderSession(process);
    const last = turns[turns.length - 1];
    const user = [...turns].reverse().find(turn => turn.role === 'user');
    const running = process.status === 'running' && (last?.streaming || last?.role === 'user');
    const provider = last?.role === 'assistant' && last.provider
        ? last.provider : user?.provider ?? activeProviderSession.provider;
    const segmentId = last?.role === 'assistant' && last.segmentId
        ? last.segmentId
        : provider === activeProviderSession.provider ? activeProviderSession.segmentId : user?.segmentId;
    send('conversation-snapshot', {
        turns,
        activeProviderSession,
        ...(running ? {
            runningTurn: {
                turnIndex: last?.role === 'assistant' ? last.turnIndex : turns.reduce((max, turn) => Math.max(max, turn.turnIndex), -1) + 1,
                provider,
                ...(segmentId ? { segmentId } : {}),
            },
        } : {}),
        ...(botManagedConversationsEnabled
            ? { botControl: projectBotControl(process.metadata?.botControl, true) ?? null }
            : {}),
        sessionTokenLimit: process.tokenLimit,
        sessionCurrentTokens: process.currentTokens,
        ...(process.systemTokens != null ? { sessionSystemTokens: process.systemTokens } : {}),
        ...(process.toolDefinitionsTokens != null ? { sessionToolTokens: process.toolDefinitionsTokens } : {}),
        ...(process.conversationTokens != null ? { sessionConversationTokens: process.conversationTokens } : {}),
        ...(page ? {
            totalTurns: page.totalTurns,
            oldestTurnIndex: page.oldestTurnIndex,
            hasMore: page.hasMore,
            historyRevision: page.historyRevision,
        } : {}),
    });
}

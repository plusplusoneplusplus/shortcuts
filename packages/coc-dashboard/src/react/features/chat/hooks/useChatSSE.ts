import { useEffect, useRef, useCallback } from 'react';
import { lookupCloneBaseUrl } from '../../../repos/cloneRegistry';
import { useCocClient } from '../../../repos/cloneRouting';
import { useWorkspaceOwner } from '../../../repos/workspaceOwnerContext';
import { getCocClientFor } from '../../../api/cocClient';
import { openChatStream, type ChatStream } from '../../../api/chatStream';
import type { ClientConversationTurn } from '../../../types/dashboard';
import type { QueuedMessage } from '../../../utils/chatUtils';
import { readBotControl } from '../../../utils/botControl';
import type { ChatPadUpdatedEvent, ConversationSnapshotPayload, ProviderSessionPayload } from '@plusplusoneplusplus/coc-shared/coc';
import type { ChatHistoryPage } from './useChatHistoryPaging';
import { finishBrowserControlActivity } from '../../../shared/file-path/browser-control-activity';
import { applyAcceptedSteering, reconcileSteering } from '../conversation/reconcileSteering';
import { upsertCompactionTimelineItem } from '../conversation/providerCompaction';
import { upsertGoalCheckTimelineItem } from '../conversation/goalChecks';

type SetTurnsAndRef = (next: ClientConversationTurn[] | ((prev: ClientConversationTurn[]) => ClientConversationTurn[])) => void;
type SetPendingQueue = (updater: ((prev: QueuedMessage[]) => QueuedMessage[]) | QueuedMessage[]) => void;

/** Snapshot of active background tasks relayed from the SDK via SSE. */
export interface BackgroundTasksState {
    backgroundAgents: Array<{ id: string; type?: string; description?: string }>;
    backgroundShells: Array<{ id: string; type?: string; description?: string }>;
    backgroundTotalActive: number;
    backgroundWaitingForDrain: boolean;
    /** The reply is done; only these tasks keep the turn open (the agent is idle). */
    agentIdle?: boolean;
}

/** A posted request to add a repo or folder to a project. */
export interface ProjectAccessApproval {
    kind: 'project-access';
    projectName: string;
    item: 'folder' | 'github' | 'ado' | 'git';
    name: string;
    location: string;
    /** The computer `location` is on, when it is a path. */
    machine?: string;
    branch?: string;
    readOnly: boolean;
}

/** Data for a pending ask-user question from the AI. */
export interface AskUserQuestion {
    batchId: string;
    questionId: string;
    question: string;
    type: 'select' | 'multi-select' | 'yes-no' | 'confirm' | 'text' | 'textarea' | 'sensitive-input';
    options?: Array<{ value: string; label: string; description?: string }>;
    /** Index into `options` of the option the agent recommends. */
    recommended?: number;
    defaultValue?: string | string[];
    /** Set on `sensitive-input`: where the dashboard sends the pasted secret. */
    sink?: 'browser.cookies';
    sinkArgs?: { domain: string; viewId?: string };
    turnIndex: number;
    index: number;
    batchSize: number;
    /**
     * Set only on an approval prompt (dangerous-command guard, a gated LLM
     * tool, or adding to a project). Its presence is what marks this question as the approval variant;
     * the options come through as an ordinary select, so a client that
     * ignores the field still renders something answerable.
     */
    approval?: {
        kind: 'dangerous-command';
        command: string;
        ruleId: string;
        description: string;
        matchedSegment: string;
    } | {
        kind: 'llm-tool';
        toolName: string;
        label: string;
        argsJson: string;
        argsTruncated: boolean;
    } | ProjectAccessApproval;
}

export interface AskUserBatch {
    batchId: string;
    questions: AskUserQuestion[];
}

/** Live canvas create/update notification for the canvas side panel. */
export interface CanvasUpdatedEvent {
    canvasId: string;
    /** Refresh mounted views without opening or selecting a tab. */
    refreshOnly?: boolean;
    /** Persisted kind; Kusto updates refresh without opening or selecting a panel tab. */
    canvasType?: string;
    title: string;
    revision: number;
    editor: 'ai' | 'user';
}

/** Data for an MCP OAuth prompt from the server. */
export interface McpOAuthPromptData {
    requestId: string;
    serverName: string;
    serverUrl: string;
    authorizationUrl?: string;
}

export interface UseChatSSEOptions {
    taskId: string;
    task: any;
    processId: string | null;
    /**
     * Workspace owning this chat. When it is a remote clone, the process-event
     * SSE stream is opened against that clone's server (AC-07); local/undefined
     * keeps the default page-origin stream.
     */
    workspaceId?: string;
    sourceBaseUrl?: string;
    setIsStreaming: (v: boolean) => void;
    setTask: (updater: (prev: any) => any) => void;
    /**
     * Optional setter for the locally-cached process details. When provided,
     * `finish()` updates `processDetails.status` synchronously so that
     * `effectiveStatus = processDetails?.status ?? task?.status` no longer
     * lags behind reality during the brief window between SSE termination
     * and the async `refreshConversation()` HTTP refresh. Without this, a
     * follow-up sent immediately after a task completes can be misrouted
     * through the active-generation path and skip the optimistic user bubble.
     */
    setProcessDetails?: (updater: (prev: any) => any) => void;
    setPendingQueue: SetPendingQueue;
    setSuggestions: (v: string[]) => void;
    setSessionTokenLimit: (v: number | undefined) => void;
    setSessionCurrentTokens: (v: number | undefined) => void;
    setSessionSystemTokens: (v: number | undefined) => void;
    setSessionToolTokens: (v: number | undefined) => void;
    setSessionConversationTokens: (v: number | undefined) => void;
    setBackgroundTasks: (v: BackgroundTasksState | null) => void;
    setTurnsAndRef: SetTurnsAndRef;
    onConversationSnapshot?: (turns: ClientConversationTurn[], history?: ChatHistoryPage) => void;
    refreshConversation: (pid: string) => Promise<void>;
    onSendComplete: () => void;
    /** Called when the server emits all `ask-user` SSE events for a batch. */
    onAskUserBatch?: (batch: AskUserBatch) => void;
    /** Called when the server dropped the pending questions (e.g. the turn was stopped). */
    onAskUserCleared?: () => void;
    /** Called when an MCP server requires OAuth authentication. */
    onMcpOAuthRequired?: (data: McpOAuthPromptData) => void;
    /** Called when MCP OAuth completes (for auto-dismiss of prompt). */
    onMcpOAuthCompleted?: (data: McpOAuthPromptData) => void;
    /** Called when the AI creates or updates a canvas linked to this process. */
    onCanvasUpdated?: (data: CanvasUpdatedEvent) => void;
    /** Called when the AI or the user writes this chat's Chat Pad. */
    onPadUpdated?: (data: ChatPadUpdatedEvent) => void;
}

/** Manages the SSE EventSource for a running process and drives all streaming state updates. */
export function useChatSSE({
    taskId,
    task,
    processId,
    workspaceId,
    sourceBaseUrl,
    setIsStreaming,
    setTask,
    setProcessDetails,
    setPendingQueue,
    setSuggestions,
    setSessionTokenLimit,
    setSessionCurrentTokens,
    setSessionSystemTokens,
    setSessionToolTokens,
    setSessionConversationTokens,
    setBackgroundTasks,
    setTurnsAndRef,
    onConversationSnapshot,
    refreshConversation,
    onSendComplete,
    onAskUserBatch,
    onAskUserCleared,
    onMcpOAuthRequired,
    onMcpOAuthCompleted,
    onCanvasUpdated,
    onPadUpdated,
}: UseChatSSEOptions): { stopStreaming: () => void } {
    const eventSourceRef = useRef<ChatStream | null>(null);
    const snapshotCallback = useRef(onConversationSnapshot);
    snapshotCallback.current = onConversationSnapshot;
    const askUserBatchesRef = useRef<Map<string, Map<number, AskUserQuestion>>>(new Map());
    const owner = useWorkspaceOwner(workspaceId);
    const client = useCocClient(workspaceId);
    // Latest handler without reopening the stream when it changes.
    const onPadUpdatedRef = useRef(onPadUpdated);
    onPadUpdatedRef.current = onPadUpdated;

    const stopStreaming = useCallback(() => {
        eventSourceRef.current?.close();
        eventSourceRef.current = null;
        setIsStreaming(false);
    }, [setIsStreaming]);

    useEffect(() => {
        if (eventSourceRef.current) {
            eventSourceRef.current.close();
            eventSourceRef.current = null;
        }
        if (!taskId || task?.status !== 'running' || !processId) return;
        const es = openChatStream(sourceBaseUrl ? getCocClientFor(sourceBaseUrl) : client, processId, {
            workspace: sourceBaseUrl ? workspaceId : owner?.workspaceId ?? workspaceId,
        });
        eventSourceRef.current = es;
        setIsStreaming(true);
        const sseStartTime = Date.now();
        let runningTurn: ConversationSnapshotPayload['runningTurn'];

        const applyBinding = (binding: ProviderSessionPayload['activeProviderSession'] | undefined) => {
            if (!binding) return;
            setTask(prev => prev ? { ...prev, activeProviderSession: binding } : prev);
            setProcessDetails?.(prev => prev ? { ...prev, activeProviderSession: binding } : prev);
        };

        const attributeStreamingTurn = (turn: ClientConversationTurn): ClientConversationTurn =>
            runningTurn && turn.role === 'assistant' && turn.streaming && turn.turnIndex === runningTurn.turnIndex
                ? { ...turn, provider: runningTurn.provider, segmentId: runningTurn.segmentId }
                : turn;

        const findAssistantIndex = (turns: ClientConversationTurn[]): number => {
            const activeTurn = runningTurn;
            if (!activeTurn) return turns.at(-1)?.role === 'assistant' ? turns.length - 1 : -1;
            const exact = turns.findIndex(turn => turn.role === 'assistant' && turn.turnIndex === activeTurn.turnIndex);
            if (exact !== -1) return exact;
            // A persisted streaming row can move past an accepted user turn.
            const streaming = turns.findIndex(turn => turn.role === 'assistant' && turn.streaming);
            if (streaming !== -1 && turns[streaming].turnIndex != null) {
                runningTurn = { ...activeTurn, turnIndex: turns[streaming].turnIndex! };
            }
            return streaming;
        };

        const ensureAssistantTurn = (prev: ClientConversationTurn[]): { turns: ClientConversationTurn[]; assistantIndex: number } => {
            const assistantIndex = findAssistantIndex(prev);
            if (assistantIndex !== -1) {
                const turns = [...prev];
                turns[assistantIndex] = applyAcceptedSteering(attributeStreamingTurn(turns[assistantIndex]), prev);
                return { turns, assistantIndex };
            }
            const last = prev[prev.length - 1];
            const nextIdx = Math.max(0, ...prev.map(t => t.turnIndex ?? -1)) + 1;
            return { assistantIndex: prev.length, turns: [...prev, applyAcceptedSteering({
                role: 'assistant',
                content: '',
                streaming: true,
                timeline: [],
                turnIndex: runningTurn?.turnIndex ?? nextIdx,
                provider: runningTurn?.provider ?? last?.provider,
                segmentId: runningTurn ? runningTurn.segmentId : last?.segmentId,
            }, prev)] };
        };

        es.addEventListener('conversation-snapshot', (event: Event) => {
            if (eventSourceRef.current !== es) return;
            try {
                const data = JSON.parse((event as MessageEvent).data);
                runningTurn = data.runningTurn;
                applyBinding(data.activeProviderSession);
                if (data.turns) {
                    const snapshotTurns = data.turns.map(attributeStreamingTurn);
                    const page = typeof data.historyRevision === 'number' && typeof data.hasMore === 'boolean'
                        ? { oldestTurnIndex: data.oldestTurnIndex ?? null, hasMore: data.hasMore, totalTurns: data.totalTurns ?? snapshotTurns.length, historyRevision: data.historyRevision }
                        : undefined;
                    if (snapshotCallback.current) snapshotCallback.current(snapshotTurns, page);
                    else setTurnsAndRef(snapshotTurns);
                }
                if (Object.prototype.hasOwnProperty.call(data, 'botControl')) {
                    const botControl = readBotControl(data.botControl);
                    setTask(prev => prev ? { ...prev, botControl } : prev);
                    setProcessDetails?.(prev => prev ? { ...prev, botControl } : prev);
                }
                if (typeof data.sessionTokenLimit === 'number') setSessionTokenLimit(data.sessionTokenLimit);
                if (typeof data.sessionCurrentTokens === 'number') setSessionCurrentTokens(data.sessionCurrentTokens);
                if (typeof data.sessionSystemTokens === 'number') setSessionSystemTokens(data.sessionSystemTokens);
                if (typeof data.sessionToolTokens === 'number') setSessionToolTokens(data.sessionToolTokens);
                if (typeof data.sessionConversationTokens === 'number') setSessionConversationTokens(data.sessionConversationTokens);
            } catch { /* ignore */ }
        });

        es.addEventListener('provider-session', (event: Event) => {
            try {
                const data: ProviderSessionPayload = JSON.parse((event as MessageEvent).data);
                if (!data.activeProviderSession || !Number.isInteger(data.turnIndex)) return;
                runningTurn = {
                    turnIndex: data.turnIndex,
                    provider: data.activeProviderSession.provider,
                    segmentId: data.activeProviderSession.segmentId,
                };
                applyBinding(data.activeProviderSession);
                setTurnsAndRef(prev => prev.map(attributeStreamingTurn));
            } catch { /* ignore */ }
        });

        es.addEventListener('chunk', (event: Event) => {
            if (eventSourceRef.current !== es) return;
            try {
                const data = JSON.parse((event as MessageEvent).data);
                const chunk = data.content || '';
                setTurnsAndRef((prev) => {
                    const { turns, assistantIndex } = ensureAssistantTurn(prev);
                    const last = turns[assistantIndex];
                    turns[assistantIndex] = {
                        ...last,
                        content: (last.content || '') + chunk,
                        streaming: true,
                        timeline: (() => {
                            const tl = last.timeline || [];
                            const lastItem = tl[tl.length - 1];
                            if (lastItem && lastItem.type === 'content') {
                                return [...tl.slice(0, -1), { ...lastItem, content: (lastItem.content || '') + chunk }];
                            }
                            return [...tl, { type: 'content' as const, timestamp: new Date().toISOString(), content: chunk }];
                        })(),
                    };
                    turns[assistantIndex] = applyAcceptedSteering(turns[assistantIndex], prev);
                    return [...turns];
                });
            } catch { /* ignore */ }
        });

        const handleToolSSE = (eventType: 'tool-start' | 'tool-complete' | 'tool-failed') => (event: Event) => {
            if (eventSourceRef.current !== es) return;
            try {
                const data = JSON.parse((event as MessageEvent).data);
                setTurnsAndRef((prev) => {
                    const { turns, assistantIndex } = ensureAssistantTurn(prev);
                    const last = turns[assistantIndex];
                    const toolCall: any = {
                        id: data.toolCallId,
                        toolName: data.toolName || 'unknown',
                        args: data.parameters || {},
                        status: eventType === 'tool-start' ? 'running' : eventType === 'tool-complete' ? 'completed' : 'failed',
                        startTime: new Date().toISOString(),
                        ...(eventType !== 'tool-start' ? { endTime: new Date().toISOString(), result: data.result, error: data.error } : {}),
                        ...(data.parentToolCallId ? { parentToolCallId: data.parentToolCallId } : {}),
                        ...(data.approvalOutcome ? { approvalOutcome: data.approvalOutcome } : {}),
                    };
                    turns[assistantIndex] = {
                        ...last,
                        streaming: true,
                        timeline: [...(last.timeline || []), { type: eventType, timestamp: new Date().toISOString(), toolCall }],
                    };
                    turns[assistantIndex] = applyAcceptedSteering(turns[assistantIndex], prev);
                    return [...turns];
                });
            } catch { /* ignore */ }
        };

        // Progress updates the existing running call in place: same row, same
        // name/args/parent/startTime/status. An event for an unknown or already
        // settled call is ignored so it can never create a phantom row or
        // reopen a finished one.
        es.addEventListener('tool-progress', (event: Event) => {
            try {
                const data = JSON.parse((event as MessageEvent).data);
                const progressMessage = typeof data.progressMessage === 'string' ? data.progressMessage.trim() : '';
                if (!data.toolCallId || !progressMessage) return;
                setTurnsAndRef((prev) => {
                    const assistantIndex = findAssistantIndex(prev);
                    if (assistantIndex === -1) return prev;
                    const last = prev[assistantIndex];
                    const timeline = last.timeline || [];
                    let index = -1;
                    for (let i = timeline.length - 1; i >= 0; i--) {
                        if ((timeline[i] as any).toolCall?.id === data.toolCallId) { index = i; break; }
                    }
                    const item: any = index >= 0 ? timeline[index] : undefined;
                    if (!item?.toolCall || item.toolCall.status !== 'running') return prev;
                    const nextTimeline = [...timeline];
                    nextTimeline[index] = { ...item, toolCall: { ...item.toolCall, progressMessage } };
                    const turns = [...prev];
                    turns[assistantIndex] = { ...last, timeline: nextTimeline };
                    return turns;
                });
            } catch { /* ignore */ }
        });

        es.addEventListener('tool-start', handleToolSSE('tool-start'));
        es.addEventListener('tool-complete', handleToolSSE('tool-complete'));
        es.addEventListener('tool-failed', handleToolSSE('tool-failed'));

        es.addEventListener('message-queued', (_event: Event) => {
            // Acknowledged — the server has committed the user turn.
            // No client-side queue reconciliation needed; pending follow-ups
            // arrive via the 'pending-message-added' event instead.
        });

        es.addEventListener('message-steering', (event: Event) => {
            if (eventSourceRef.current !== es) return;
            try {
                const payload = JSON.parse((event as MessageEvent).data);
                // A queued message steered in while only background tasks ran
                // keeps its queue id as the steering id: leave the queue first,
                // so a problem placing the turn cannot leave it showing as queued.
                if (typeof payload?.optimisticId === 'string') {
                    setPendingQueue(prev => prev.some(m => m.id === payload.optimisticId)
                        ? prev.filter(m => m.id !== payload.optimisticId)
                        : prev);
                }
                setTurnsAndRef(prev => reconcileSteering(prev, payload, runningTurn?.turnIndex));
            } catch { /* ignore */ }
        });

        es.addEventListener('pending-message-added', (event: Event) => {
            try {
                const { pendingMessage } = JSON.parse((event as MessageEvent).data);
                if (pendingMessage?.id) {
                    setPendingQueue(prev => {
                        // Avoid duplicates — another tab may have already added this entry
                        if (prev.some(m => m.id === pendingMessage.id)) return prev;
                        return [...prev, {
                            id: pendingMessage.id,
                            content: pendingMessage.content,
                            status: 'queued' as const,
                            ...(Array.isArray(pendingMessage.images) && pendingMessage.images.length > 0
                                ? { images: pendingMessage.images }
                                : {}),
                        }];
                    });
                }
            } catch { /* ignore */ }
        });

        const closeSSE = () => {
            es.close();
            eventSourceRef.current = null;
            setIsStreaming(false);
        };

        const finish = (finalStatus: 'completed' | 'failed' | 'cancelled' = 'completed') => {
            const browserWorkspaceId = owner?.workspaceId ?? workspaceId;
            if (browserWorkspaceId) finishBrowserControlActivity(browserWorkspaceId, processId, sourceBaseUrl ?? owner?.baseUrl ?? lookupCloneBaseUrl(workspaceId));
            const costTimeMs = Date.now() - sseStartTime;
            closeSSE();
            setBackgroundTasks(null);
            // Flip non-terminal status (running OR a stale synthesised `queued`
            // from the queue route fallback) to terminal so the UI doesn't lag
            // behind the SSE close event.
            const NON_TERMINAL = new Set(['running', 'queued', 'cancelling']);
            setTask(prev => prev && NON_TERMINAL.has(prev.status) ? { ...prev, status: finalStatus } : prev);
            // Mirror the terminal status onto the locally-cached processDetails so
            // `effectiveStatus = processDetails?.status ?? task?.status` flips to
            // terminal in the same render. Without this, a follow-up sent in the
            // window before refreshConversation() resolves is misrouted through
            // the active-generation enqueue path and the optimistic user bubble
            // is skipped, leaving the new message invisible until the user
            // re-selects the chat.
            setProcessDetails?.(prev => prev && NON_TERMINAL.has(prev.status)
                ? { ...prev, status: finalStatus, endTime: prev.endTime ?? new Date().toISOString() }
                : prev);
            // Stamp costTimeMs on the last assistant turn before server refresh,
            // and end its streaming state: no more events arrive once the run is
            // terminal, so a stopped turn must not keep showing "Responding…".
            setTurnsAndRef(prev => {
                for (let i = prev.length - 1; i >= 0; i--) {
                    if (prev[i].role === 'assistant') {
                        const updated = [...prev];
                        updated[i] = { ...updated[i], costTimeMs, streaming: false };
                        return updated;
                    }
                }
                return prev;
            });
            void refreshConversation(processId);
            // Server drains one pending message on task completion; sync
            // the queued section from the refreshed process data.
            setPendingQueue([]);
            onSendComplete();
        };

        es.addEventListener('done', () => finish('completed'));
        es.addEventListener('status', (e: Event) => {
            try {
                const status = JSON.parse((e as MessageEvent).data)?.status;
                if (status && !['running', 'queued'].includes(status))
                    finish(status as 'completed' | 'failed' | 'cancelled');
            } catch { /* ignore */ }
        });

        // SSE auto-reconnects natively on transient errors. Only close
        // permanently when the task reaches a terminal status (handled by
        // finish()) or the component unmounts (handled by cleanup return).
        // Track consecutive errors and fall back to a full refresh if the
        // connection keeps failing.
        let consecutiveErrors = 0;
        const MAX_SSE_ERRORS = 5;

        es.onerror = () => {
            consecutiveErrors++;
            // `gaveUp`: the stream stopped retrying itself because the server keeps answering that the chat does not exist.
            if (es.gaveUp || consecutiveErrors >= MAX_SSE_ERRORS) {
                // Too many consecutive errors — give up and refresh
                closeSSE();
                void refreshConversation(processId);
            }
            // Otherwise let EventSource auto-reconnect
        };

        // Reset error count on successful reconnection
        es.onopen = () => {
            consecutiveErrors = 0;
        };

        es.addEventListener('suggestions', (event: Event) => {
            try {
                const data = JSON.parse((event as MessageEvent).data);
                if (Array.isArray(data.suggestions)) setSuggestions(data.suggestions);
            } catch { /* ignore */ }
        });

        es.addEventListener('token-usage', (event: Event) => {
            try {
                const data = JSON.parse((event as MessageEvent).data);
                if (typeof data.sessionTokenLimit === 'number') setSessionTokenLimit(data.sessionTokenLimit);
                if (typeof data.sessionCurrentTokens === 'number') setSessionCurrentTokens(data.sessionCurrentTokens);
                if (typeof data.sessionSystemTokens === 'number') setSessionSystemTokens(data.sessionSystemTokens);
                if (typeof data.sessionToolTokens === 'number') setSessionToolTokens(data.sessionToolTokens);
                if (typeof data.sessionConversationTokens === 'number') setSessionConversationTokens(data.sessionConversationTokens);
                if (data.tokenUsage && typeof data.turnIndex === 'number') {
                    setTurnsAndRef(prev => prev.map(t =>
                        t.turnIndex === data.turnIndex && t.role === 'assistant'
                            ? { ...t, tokenUsage: data.tokenUsage }
                            : t
                    ));
                }
                const processUpdates: Record<string, unknown> = {};
                if (data.cumulativeTokenUsage && typeof data.cumulativeTokenUsage === 'object') {
                    processUpdates.cumulativeTokenUsage = data.cumulativeTokenUsage;
                }
                if (data.conversationCostEstimate && typeof data.conversationCostEstimate === 'object') {
                    processUpdates.conversationCostEstimate = data.conversationCostEstimate;
                }
                if (Object.keys(processUpdates).length > 0) {
                    setProcessDetails?.(prev => prev ? { ...prev, ...processUpdates } : prev);
                }
            } catch { /* ignore */ }
        });

        // Provider-run compaction: one timeline item per compaction id on the
        // streaming assistant turn, updated in place as it settles.
        es.addEventListener('compaction', (event: Event) => {
            try {
                const compaction = JSON.parse((event as MessageEvent).data);
                if (!compaction?.id) return;
                setTurnsAndRef((prev) => {
                    const { turns, assistantIndex } = ensureAssistantTurn(prev);
                    const last = turns[assistantIndex];
                    turns[assistantIndex] = {
                        ...last,
                        streaming: true,
                        timeline: upsertCompactionTimelineItem(last.timeline || [], compaction),
                    };
                    return [...turns];
                });
            } catch { /* ignore */ }
        });

        // `/goal` checks between rounds: one item per check id on the streaming
        // assistant turn, updated in place as the check settles.
        es.addEventListener('goal-check', (event: Event) => {
            try {
                const goalCheck = JSON.parse((event as MessageEvent).data);
                if (!goalCheck?.id) return;
                setTurnsAndRef((prev) => {
                    const { turns, assistantIndex } = ensureAssistantTurn(prev);
                    const last = turns[assistantIndex];
                    turns[assistantIndex] = {
                        ...last,
                        streaming: true,
                        timeline: upsertGoalCheckTimelineItem(last.timeline || [], goalCheck),
                    };
                    return [...turns];
                });
            } catch { /* ignore */ }
        });

        es.addEventListener('background-tasks', (event: Event) => {
            try {
                const data = JSON.parse((event as MessageEvent).data);
                setBackgroundTasks({
                    backgroundAgents: data.backgroundAgents ?? [],
                    backgroundShells: data.backgroundShells ?? [],
                    backgroundTotalActive: data.backgroundTotalActive ?? 0,
                    backgroundWaitingForDrain: data.backgroundWaitingForDrain ?? false,
                    agentIdle: data.agentIdle === true,
                });
            } catch { /* ignore */ }
        });

        es.addEventListener('ask-user', (event: Event) => {
            try {
                const data = JSON.parse((event as MessageEvent).data);
                if (data.batchId && data.questionId && data.question && typeof data.index === 'number' && typeof data.batchSize === 'number') {
                    const question = data as AskUserQuestion;
                    const batch = askUserBatchesRef.current.get(question.batchId) ?? new Map<number, AskUserQuestion>();
                    batch.set(question.index, question);
                    askUserBatchesRef.current.set(question.batchId, batch);
                    if (batch.size >= question.batchSize) {
                        askUserBatchesRef.current.delete(question.batchId);
                                    onAskUserBatch?.({
                            batchId: question.batchId,
                            questions: Array.from(batch.values()).sort((a, b) => a.index - b.index),
                        });
                    }
                }
            } catch { /* ignore */ }
        });

        es.addEventListener('ask-user-cleared', () => {
            askUserBatchesRef.current.clear();
            onAskUserCleared?.();
        });

        es.addEventListener('mcp-oauth-required', (event: Event) => {
            if (eventSourceRef.current !== es) return;
            try {
                const data = JSON.parse((event as MessageEvent).data) as McpOAuthPromptData;
                onMcpOAuthRequired?.(data);
            } catch { /* ignore */ }
        });

        es.addEventListener('mcp-oauth-completed', (event: Event) => {
            if (eventSourceRef.current !== es) return;
            try {
                const data = JSON.parse((event as MessageEvent).data) as McpOAuthPromptData;
                onMcpOAuthCompleted?.(data);
            } catch { /* ignore */ }
        });

        es.addEventListener('canvas-updated', (event: Event) => {
            if (eventSourceRef.current !== es) return;
            try {
                const data = JSON.parse((event as MessageEvent).data);
                if (typeof data?.canvasId === 'string' && typeof data?.revision === 'number') {
                    onCanvasUpdated?.({
                        canvasId: data.canvasId,
                        ...(typeof data.canvasType === 'string' ? { canvasType: data.canvasType } : {}),
                        ...(data.refreshOnly === true ? { refreshOnly: true } : {}),
                        title: typeof data.title === 'string' ? data.title : '',
                        revision: data.revision,
                        editor: data.editor === 'user' ? 'user' : 'ai',
                    });
                }
            } catch { /* ignore */ }
        });

        es.addEventListener('pad-updated', (event: Event) => {
            if (eventSourceRef.current !== es) return;
            try {
                const data = JSON.parse((event as MessageEvent).data);
                if (Array.isArray(data?.rows) && typeof data?.revision === 'number') {
                    onPadUpdatedRef.current?.({
                        rows: data.rows,
                        note: typeof data.note === 'string' ? data.note : '',
                        revision: data.revision,
                        editor: data.editor === 'user' ? 'user' : 'ai',
                        changedRowIds: Array.isArray(data.changedRowIds) ? data.changedRowIds : [],
                    });
                }
            } catch { /* ignore */ }
        });

        return () => { es.close(); eventSourceRef.current = null; setIsStreaming(false); };
    }, [taskId, task?.status, processId, workspaceId, sourceBaseUrl, refreshConversation, owner, client, onMcpOAuthRequired, onMcpOAuthCompleted]); // eslint-disable-line react-hooks/exhaustive-deps

    return { stopStreaming };
}

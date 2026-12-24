/**
 * Abstract storage interface for AI processes with workspace-scoped querying.
 * Enables multi-workspace process tracking for the standalone AI execution server.
 */

import { AIProcess, AIProcessStatus, AIProcessType, ProcessEvent, ConversationTurn, TimelineItem, type SerializedAIProcess } from './ai/process-types';
import type { ActiveProviderSession, BotControlMetadata, PendingMessage, ProcessCompactionState, GoalCheckEvent } from './ai/process-interfaces';
import type { ConversationCostEstimate, ProviderCompactionEvent, TokenUsage } from '@plusplusoneplusplus/coc-native';
import type { NativeDatabase } from '@plusplusoneplusplus/coc-native';

/*
 * Narrow, transcript-free projections for request-correlated relays (for
 * example the desktop Sentinel mirror). Stores answer these with bounded
 * indexed reads instead of hydrating a whole conversation.
 */

/** Owner and status fields of one process, without turns or pending payloads. */
export interface ProcessOwnerProjection {
    id: string;
    /** `metadata.workspaceId`, the authoritative owner used by relays. */
    workspaceId?: string;
    mode?: string;
    status: AIProcessStatus;
    error?: string;
}

/** The settled assistant turn that failed a request, reduced to safe evidence fields. */
export interface RelayFailureEvidence {
    interrupted: boolean;
    interruptionReason?: string;
    content: string;
}

/**
 * One request's result evidence, bounded by its user turn and the next user turn.
 * `found` is false when no user turn carries the request ID.
 */
export interface RelayRequestProjection {
    found: boolean;
    /** A buffered pending message still carries the request ID (not yet a turn). */
    pending: boolean;
    /** True when a later user turn bounds the request. */
    closed: boolean;
    /** Content of the last settled, non-display, non-interrupted assistant turn. */
    answer?: string;
    /** Last settled non-display assistant turn when it carries failure evidence. */
    failure?: RelayFailureEvidence;
}

/** Where a forked copy lands, for moving a chat to another workspace. */
/** The columns {@link ProcessStore.listProcessHeads} returns for one process. */
export interface ProcessHead {
    id: string;
    type: string;
    status: AIProcessStatus;
    archived: boolean;
    pinnedAt?: string;
    startTime: Date;
    endTime?: Date;
    lastEventAt?: Date;
    /** `metadata` has a `dreamStep` key (dream-cycle steps stay out of chat lists). */
    hasDreamStep: boolean;
    /**
     * `metadata` holds a waiting question (`__pendingAskUser`) or a thread
     * resolution mark: state a chat list can't derive from the columns alone.
     */
    hasOpenMarks: boolean;
}

export interface ForkProcessOptions {
    /** Workspace that owns the copy; defaults to the source's. */
    workspaceId?: string;
    /** Folder the copy's next turn runs in; defaults to the source's. */
    workingDirectory?: string;
    /** Keep the source title and prompt preview instead of the "[Fork]" prefix. */
    keepTitle?: boolean;
}

export interface ConversationTurnsPage {
    turns: ConversationTurn[];
    oldestTurnIndex: number | null;
    hasMore: boolean;
    totalTurns: number;
    historyRevision: number;
}

export interface ProcessHistoryOptions {
    limit?: number;
    beforeTurnIndex?: number;
    /**
     * Leave out the process's stored result, structured result and full prompt
     * (can be megabytes). For chat views, which show only the turns.
     */
    light?: boolean;
}

/**
 * A single FTS5 search hit within a conversation turn,
 * enriched with process-level metadata for display.
 */
export interface ConversationSearchResult {
    processId: string;
    turnIndex: number;
    role: string;
    /** FTS5 snippet() output with match highlights */
    snippet: string;
    /** BM25 relevance score (lower is more relevant) */
    rank: number;
    processTitle?: string;
    promptPreview: string;
    processStatus: string;
    processType: string;
    workspaceId: string;
    startTime: string;
    /** When the matching message was written (ISO). */
    timestamp: string;
}

/**
 * Filter criteria for FTS5 conversation search.
 */
export interface SearchFilter {
    workspaceId?: string;
    status?: AIProcessStatus | AIProcessStatus[];
    type?: AIProcessType;
    /** Inclusive lower bound on conversation activity time: COALESCE(lastEventAt, startTime). */
    since?: Date;
    /** Exclusive upper bound on conversation activity time: COALESCE(lastEventAt, startTime). */
    until?: Date;
    limit?: number;
    offset?: number;
    /** Also match archived processes. Default false. */
    includeArchived?: boolean;
    /**
     * Search only this chat (process id), archived or not, before its latest
     * user message. `since` and `until` then bound the messages' own times.
     */
    earlierIn?: string;
}

export interface PromptAutocompleteHistoryItem {
    text: string;
    source: 'initial' | 'follow-up';
    workspaceId?: string;
    processId?: string;
    timestamp: string;
    prefixMatch: boolean;
}

export interface PromptAutocompleteContext {
    exactPrefixMatches: PromptAutocompleteHistoryItem[];
    recentWorkspacePrompts: PromptAutocompleteHistoryItem[];
    recentProcessTurns: PromptAutocompleteHistoryItem[];
    historyFingerprint: string;
}

/**
 * Output event emitted during process execution.
 * Used by SSE streaming to push real-time output to clients.
 */
export interface HookStepEvent {
    step: string;
    status: 'running' | 'done' | 'failed';
    script: string;
    output?: string;
    durationMs?: number;
    /** Index within the postActions array (for post-action steps). */
    index?: number;
    /** Whether this is a 'script' or 'skill' action (for post-action steps). */
    actionType?: 'script' | 'skill';
    /** Skill name (for skill post-actions). */
    skillName?: string;
}

export interface ProcessOutputEvent {
    type: 'chunk' | 'complete' | 'provider-session' | 'tool-start' | 'tool-complete' | 'tool-failed' | 'tool-progress' | 'permission-request' | 'suggestions' | 'token-usage' | 'message-queued' | 'message-steering' | 'hook-step' | 'background-tasks' | 'pending-message-added' | 'note-file-edit' | 'ask-user' | 'ask-user-cleared' | 'mcp-oauth-required' | 'mcp-oauth-completed' | 'compaction' | 'goal-check';
    /** Binding reported by the provider executing the assistant turn at turnIndex. */
    activeProviderSession?: ActiveProviderSession;
    /** Partial output text (for 'chunk' events). */
    content?: string;
    /** Final process status (for 'complete' events). */
    status?: AIProcessStatus;
    /** Human-readable duration string (for 'complete' events). */
    duration?: string;
    /** Zero-based conversation turn index (for tool events, message-queued, message-steering). */
    turnIndex?: number;
    /** Unique tool call identifier (for tool events). */
    toolCallId?: string;
    /** Parent tool call ID for nested/subagent tool events. */
    parentToolCallId?: string;
    /** Tool name (for 'tool-start' events). */
    toolName?: string;
    /** Tool input parameters (for 'tool-start' events). */
    parameters?: Record<string, unknown>;
    /** Tool output result (for 'tool-complete' events). */
    result?: string;
    /** Error message (for 'tool-failed' events). */
    error?: string;
    /** Latest provider progress message (for 'tool-progress' events). */
    progressMessage?: string;
    /** How an approval-gated LLM tool call was settled (for 'tool-complete' / 'tool-failed'). */
    approvalOutcome?: 'approve-once' | 'approve-session' | 'deny' | 'auto-allowed';
    /** Permission request ID (for 'permission-request' events). */
    permissionId?: string;
    /** Permission kind: 'read' | 'write' | 'shell' | 'url' | 'mcp' (for 'permission-request'). */
    kind?: string;
    /** Human-readable permission description (for 'permission-request' events). */
    description?: string;
    /** Follow-up message suggestions (for 'suggestions' events). */
    suggestions?: string[];
    /** Per-turn token usage data (for 'token-usage' events). */
    tokenUsage?: TokenUsage;
    /** Running total of token usage after this turn (for 'token-usage' events). */
    cumulativeTokenUsage?: TokenUsage;
    /** Server-derived estimated conversation cost after this turn (for 'token-usage' events). */
    conversationCostEstimate?: ConversationCostEstimate;
    /** Session-level token limit (for 'token-usage' events). */
    sessionTokenLimit?: number;
    /** Session-level current tokens (for 'token-usage' events). */
    sessionCurrentTokens?: number;
    /** Session-level system-prompt tokens from breakdown (for 'token-usage' events). */
    sessionSystemTokens?: number;
    /** Session-level tool-definition tokens from breakdown (for 'token-usage' events). */
    sessionToolTokens?: number;
    /** Session-level conversation tokens from breakdown (for 'token-usage' events). */
    sessionConversationTokens?: number;
    /** Resolved delivery mode (for 'message-queued' events). */
    deliveryMode?: 'immediate' | 'enqueue';
    /** Real outcome of the message (for 'message-queued' events): joined the running turn, or its own turn. */
    delivered?: 'steered' | 'queued';
    /** 1-based queue position; 0 for immediate mode (for 'message-queued' events). */
    queuePosition?: number;
    /** Client-provided optimistic ID echoed back for reconciliation (for 'message-queued' / 'message-steering' events). */
    optimisticId?: string;
    /** Authoritative rendering boundary for an accepted steer. */
    boundary?: { steeringId: string; contentOffset: number; timelineIndex: number; eventOffset?: number; timestamp: string };
    userTurn?: ConversationTurn;
    /** Hook step event data (for 'hook-step' events). */
    hookStep?: HookStepEvent;
    /** Provider-run compaction state (for 'compaction' events). */
    compaction?: ProviderCompactionEvent;
    /** A `/goal` check between rounds (for 'goal-check' events). */
    goalCheck?: GoalCheckEvent;
    /** Active background agents (for 'background-tasks' events). */
    backgroundAgents?: Array<{ id: string; type?: string; description?: string }>;
    /** Active background shells (for 'background-tasks' events). */
    backgroundShells?: Array<{ id: string; type?: string; description?: string }>;
    /** Total number of active background tasks (for 'background-tasks' events). */
    backgroundTotalActive?: number;
    /** Whether the session is waiting for background tasks to drain (for 'background-tasks' events). */
    backgroundWaitingForDrain?: boolean;
    /** The agent's reply is done and only background tasks remain (for 'background-tasks' events). */
    backgroundAgentIdle?: boolean;
    /** The pending message that was added (for 'pending-message-added' events). */
    pendingMessage?: { id: string; content: string; mode?: string; createdAt: string; images?: string[] };
    /** Note file edit event data (for 'note-file-edit' events). */
    noteFileEdit?: {
        toolCallId: string;
        /** Path as reported by the AI tool (absolute or relative). */
        filePath: string;
        oldStr: string;
        newStr: string;
    };
    /** MCP OAuth data (for 'mcp-oauth-required' / 'mcp-oauth-completed' events). */
    mcpOAuth?: {
        requestId: string;
        serverName: string;
        serverUrl: string;
        authorizationUrl?: string;
    };
    /** Ask-user question data (for 'ask-user' events). */
    askUser?: {
        questionId: string;
        question: string;
        type: 'select' | 'multi-select' | 'yes-no' | 'confirm' | 'text' | 'textarea' | 'sensitive-input';
        options?: Array<{ value: string; label: string; description?: string }>;
        defaultValue?: string | string[];
        /** `sensitive-input` only; see `PendingAskUserQuestion`. */
        sink?: string;
        sinkArgs?: { domain: string; viewId?: string };
        turnIndex: number;
    };
}

/**
 * Workspace identity for multi-workspace process tracking.
 * Physical workspace `id` values are machine-scoped; virtual/system workspace
 * IDs are fixed.
 */
export interface WorkspaceInfo {
    /** Stable unique identifier — hash of rootPath */
    id: string;
    /** Human-readable name (e.g. workspace folder name) */
    name: string;
    /** Absolute path to workspace root */
    rootPath: string;
    /** Optional UI color for dashboard differentiation */
    color?: string;
    /** Git remote URL (typically origin) — used to group clones of the same repo */
    remoteUrl?: string;
    /** Optional user-supplied description for this workspace. */
    description?: string;
    /**
     * Per-workspace MCP server filter.
     * - `undefined` — use the default MCP configuration (no override).
     * - `null` — all MCP servers are disabled for this workspace.
     * - `string[]` — only the named servers are active; others are suppressed.
     */
    enabledMcpServers?: string[] | null;
    /**
     * Per-workspace skill deny-list.
     * - `undefined` — all installed skills are enabled (default).
     * - `string[]` — skills whose name matches an entry are disabled.
     */
    disabledSkills?: string[];
    /**
     * Extra skill directories searched after `.github/skills/` and `~/.coc/skills/`, in order.
     * Paths may be absolute or relative to the workspace `rootPath`.
     */
    extraSkillFolders?: string[];
    /** True for the global workspace (not a real git repo). Virtual workspaces are hidden from the repos grid. */
    virtual?: boolean;
}

/**
 * Aggregate storage statistics for admin/diagnostics.
 */
export interface StorageStats {
    totalProcesses: number;
    totalWorkspaces: number;
    /** Approximate total size of persisted data files in bytes. */
    storageSize: number;
}

/**
 * Filter criteria for querying processes.
 * All fields are optional; omitted fields impose no constraint.
 */
export interface ProcessFilter {
    workspaceId?: string;
    parentProcessId?: string;
    status?: AIProcessStatus | AIProcessStatus[];
    type?: AIProcessType;
    /** Only these processes (summaries reads). An empty list matches none. */
    ids?: string[];
    /**
     * Inclusive lower time bound. Lightweight metadata/history queries interpret this
     * as conversation activity time: COALESCE(lastEventAt, startTime), so follow-ups
     * on older conversations are included. Legacy full-process queries preserve their
     * existing startTime-based behavior where possible.
     */
    since?: Date;
    /** Exclusive upper time bound, using the same time-field semantics as `since`. */
    until?: Date;
    limit?: number;
    offset?: number;
    /** `false`: unarchived processes only; `true`: archived only; absent: both. */
    archived?: boolean;
    /**
     * Fields to exclude from the response.
     * Currently supported:
     *   - 'conversation' — strips conversationTurns, fullPrompt, and result
     *   - 'toolCalls' — strips toolCalls arrays from conversation turns (keeps turns intact)
     * Combining both reduces payload size for history/list views.
     */
    exclude?: string[];
}

/**
 * Lightweight index entry for process summaries.
 * Contains only the fields needed for list/sidebar views — no conversation data.
 */
export interface ProcessIndexEntry {
    id: string;
    workspaceId: string;
    status: string;
    type: string;
    startTime: string;
    endTime?: string;
    promptPreview: string;
    error?: string;
    parentProcessId?: string;
    title?: string;
    /** User-set custom title (set via rename UI). Orthogonal to AI-generated `title`. */
    customTitle?: string;
    /** Denormalized cleaned snapshot of the latest conversation turn (~120 chars). */
    lastMessagePreview?: string;
    /** Duration in milliseconds (computed from startTime/endTime). */
    duration?: number;
    /** Timestamp of the last conversation event (ISO string). */
    lastEventAt?: string;
    /** Activity timestamp used for metadata history ordering/filtering. */
    activityAt?: string;
    /** ISO timestamp when the process was pinned (null = not pinned). */
    pinnedAt?: string;
    /** Whether the process is archived. */
    archived?: boolean;
    /** Projects look: the chat's last Resolve / Reopen (`metadata.threadResolution`). */
    resolution?: { resolved: boolean; at: string };
    /** Summaries only: cleaned start of the latest non-empty assistant reply (~200 chars), the row's status line. */
    lastReplyPreview?: string;
    /** What a running chat is doing now: its intent or current todo step (`metadata.liveStatus`). */
    liveStatus?: string;
    /** Running chats only: ISO time of the last stream output (now while a tool call is open). */
    lastOutputAt?: string;
    /** Chat mode used by list visibility filters. */
    mode?: string;
    /** Work-item owner used to keep work-item chats out of the Chats tab. */
    workItemId?: string;
    /** Purpose category used by Activity type/category filters. */
    sessionCategory?: string;
    /**
     * Chat folder this process is filed into (`task_groups.group_id` of a
     * `chat-folder` group), or null/undefined when unfiled. Denormalized onto
     * the index entry so list views never join membership rows themselves.
     */
    folderId?: string | null;
    /**
     * Number of unanswered interactive ask-user questions currently awaiting the user.
     * Omitted (or 0) when the process is not waiting for input. Used by list/sidebar
     * views to surface an "awaiting input" indicator without loading the full process.
     */
    pendingAskUserCount?: number;
    /** Open decision cards (`request_decision`) waiting on the user. */
    openDecisionCount?: number;
    /** Summaries only: the pending usage-limit retry (`metadata.usageLimitRetry`): when it fires and when the provider says the limit ends. */
    usageLimitRetry?: { firesAt: string; resetsAt?: string };
    /**
     * In-progress `/compact` lifecycle, forwarded from the process metadata
     * (`GenericProcessMetadata.compaction`). Lets list/sidebar views bucket a
     * compacting conversation as running (status is `running` while
     * `compaction.state === 'running'`) without loading the full process. Omitted
     * when the process never ran `/compact`.
     */
    compaction?: ProcessCompactionState;
    /** Authoritative internal control; public readers must project safe presentation. */
    botControl?: BotControlMetadata;
}

export type ProcessChangeCallback = (event: ProcessEvent) => void;

/** An in-progress assistant turn read from the executor's buffers, not the store. */
export interface LiveStreamingTurn {
    content: string;
    timeline: TimelineItem[];
}

/** Where a reset conversation's next turn starts (see ProcessStore.resetConversation). */
export interface ConversationResetStart {
    provider: string;
    model?: string;
    reasoningEffort?: string;
}

/**
 * Process persistence. `SqliteProcessStore` is the only production
 * implementation; test doubles back `getDatabase()` with an in-memory database.
 */
export interface ProcessStore {
    /**
     * The SQLite database the store lives in. Server subsystems (queue,
     * schedules, crons, bindings, todos) keep their tables in the same file.
     */
    getDatabase(): NativeDatabase;
    addProcess(process: AIProcess): Promise<void>;
    updateProcess(id: string, updates: Partial<AIProcess> & { metadata?: never }): Promise<void>;
    /**
     * With new `metadata`, `madeFrom` is the metadata it was made from, as it was
     * read. Only the fields that differ between the two are written: coc-server
     * changes others while a turn runs there.
     */
    updateProcess(id: string, updates: Partial<AIProcess>, madeFrom: AIProcess['metadata']): Promise<void>;
    getProcess(id: string, workspaceId?: string): Promise<AIProcess | undefined>;
    /**
     * The process without its conversation turns, full prompt or result: one
     * small row instead of the whole transcript. For callers that only need
     * status, title, metadata, pending questions and the like. Optional; use
     * {@link getProcessInfo} to fall back to {@link getProcess}.
     */
    getProcessInfo?(id: string, workspaceId?: string): Promise<AIProcess | undefined>;
    /**
     * The index the next appended turn would get at least: one past the
     * highest stored turn index (and never below the turn count). Lets a caller
     * that read {@link getProcessInfo} predict a turn index without loading
     * every turn. Optional.
     */
    getNextTurnIndex?(id: string): Promise<number>;
    /**
     * A few columns of every process in one workspace (optionally only some
     * statuses), for lists that sort, count and filter many chats but show a
     * page of them. No JSON is parsed per row. Optional.
     */
    listProcessHeads?(filter: { workspaceId: string; status?: AIProcessStatus[] }): Promise<ProcessHead[]>;
    /**
     * The same rows as one JSON text, for native code to read: an array of
     * `[id, type, status, archived, pinnedAt, startTime, endTime, lastEventAt,
     * hasDreamStep, hasOpenMarks]`. Optional.
     */
    processHeadsJson?(filter: { workspaceId: string; status?: AIProcessStatus[] }): string;
    /** Exact workspace ownership when supplied; exclusive cursor, chronological page. */
    getProcessHistory(id: string, workspaceId?: string, options?: ProcessHistoryOptions): Promise<{ process: AIProcess; page: ConversationTurnsPage } | undefined>;
    getAllProcesses(filter?: ProcessFilter): Promise<AIProcess[]>;
    removeProcess(id: string): Promise<void>;
    /** Remove processes matching filter. Returns count of removed items. */
    clearProcesses(filter?: ProcessFilter): Promise<number>;

    /**
     * Return lightweight index entries without hydrating full process records.
     * Optional — implemented by both persistent stores.
     */
    getProcessSummaries?(filter?: ProcessFilter): Promise<{ entries: ProcessIndexEntry[]; total: number }>;

    /**
     * Return all process IDs matching the given filter.
     * Lightest possible query — only reads the id column.
     */
    getProcessIds(filter?: ProcessFilter): Promise<string[]>;

    /**
     * Optional: return the distinct set of native SDK session IDs recorded for a
     * workspace's processes. The Copilot SDK/CLI shares one session id per
     * conversation, so these ids match native `sessions.id` rows and are used to
     * deduplicate the read-only native Copilot CLI session view against sessions
     * already tracked as CoC processes. Only the SQLite store implements this.
     */
    getSdkSessionIds?(workspaceId: string): Set<string>;

    /** Return all known workspaces. */
    getWorkspaces(): Promise<WorkspaceInfo[]>;
    /** Register (or update) a workspace identity. */
    registerWorkspace(workspace: WorkspaceInfo): Promise<void>;
    /** Remove a workspace by ID. Returns true if found and removed. */
    removeWorkspace(id: string): Promise<boolean>;
    /** Partial-update a workspace. Returns updated workspace or undefined if not found. */
    updateWorkspace(id: string, updates: Partial<Omit<WorkspaceInfo, 'id'>>): Promise<WorkspaceInfo | undefined>;

    /**
     * Optional store-level re-key for physical workspace IDs. Implementations
     * that persist workspace-scoped state should rewrite every reference to
     * `oldId` so it points at `newId`: the workspace record itself, process
     * history (including seen/unseen state), workspace-scoped bindings,
     * task-group/queue/schedule rows, and any on-disk process files.
     *
     * Returns `true` when the rename was applied. Returns `false` — leaving the
     * store unchanged — when `oldId` has no workspace record or a workspace
     * `newId` already exists, so the caller can treat a `false` result as a
     * conflict and fall back safely (never merging two workspaces).
     *
     * The repo-scoped data directory (`<dataDir>/repos/<id>/`) is moved by the
     * migration orchestrator BEFORE this is called, so file-backed stores find
     * their process files already under the new id.
     */
    renameWorkspaceId?(oldId: string, newId: string): Promise<boolean>;

    /** Optional callback invoked on every process mutation. */
    onProcessChange?: ProcessChangeCallback;

    /** Remove all workspaces. Returns count of removed items. */
    clearAllWorkspaces(): Promise<number>;
    /**
     * Return the count of processes matching the given filter without loading data.
     * Much cheaper than getAllProcesses().length for endpoints that only need a count.
     */
    getProcessCount(filter?: ProcessFilter): Promise<number>;

    /** Optional fast deterministic prompt autocomplete suffix lookup. */
    getBestPromptCompletion?(
        prefix: string,
        opts?: { minPrefixLen?: number },
    ): { completion: string; source: 'initial' | 'follow-up' } | null;

    /** Optional bounded user-history retrieval for AI-generated prompt autocomplete. */
    getPromptAutocompleteContext?(
        prefix: string,
        opts?: {
            workspaceId?: string;
            processId?: string;
            limit?: number;
            includeGlobalHistory?: boolean;
        },
    ): PromptAutocompleteContext;

    /**
     * Optional retrieval of the user's recent unique prompts in a workspace,
     * ordered most-recent first. Includes both initial task prompts and
     * follow-up user turns within tasks. Powers the up/down arrow history
     * navigation in chat inputs. Excludes archived processes/turns and
     * empty content; deduplicated by exact text (case-sensitive).
     */
    getRecentUserPrompts?(
        workspaceId: string,
        opts?: { limit?: number },
    ): string[];

    /** Return aggregate storage statistics. */
    getStorageStats(): Promise<StorageStats>;

    /** Subscribe to output events for a running process. Returns unsubscribe function. */
    onProcessOutput(id: string, callback: (event: ProcessOutputEvent) => void): () => void;

    /** Emit an output chunk for a running process (called by execution engine). */
    emitProcessOutput(id: string, content: string): void;

    /** Emit process completion (called by execution engine). */
    emitProcessComplete(id: string, status: AIProcessStatus, duration: string): void;

    /** Emit an arbitrary process output event (tool events, etc.). */
    emitProcessEvent(id: string, event: ProcessOutputEvent): void;

    /**
     * Epoch ms of the last output event of a running process, or now while one of
     * its tool calls is still open. Undefined when none was seen since this server started.
     */
    getLastOutputAt?(id: string): number | undefined;

    /**
     * Request that any buffered output for the given process be flushed to disk.
     * Used by SSE handler to ensure snapshots include the latest content.
     * Optional — implementations that don't buffer may leave this undefined.
     */
    requestFlush?(id: string): Promise<void>;

    /**
     * Register a flush handler for a process. Called by the execution engine
     * when streaming starts so that external code (SSE handler) can trigger
     * an immediate flush of buffered content.
     *
     * `live`, when given, returns the in-progress turn as the executor holds it
     * right now (ahead of the throttled store writes), or undefined once the
     * turn is finalized. Readers get it through `getLiveStreamingTurn`.
     */
    registerFlushHandler?(id: string, handler: () => Promise<void>, live?: () => LiveStreamingTurn | undefined): void;

    /** Unregister a previously registered flush handler (and its live reader). */
    unregisterFlushHandler?(id: string): void;

    /**
     * The process's in-progress streaming turn as the executor holds it now,
     * newer than the stored streaming turn. Undefined when no turn is streaming.
     */
    getLiveStreamingTurn?(id: string): LiveStreamingTurn | undefined;
    /**
     * How the approval gate settled a gated tool call, for a turn another
     * writer keeps the live rows of (see `SqliteProcessStore.writeTurnsWith`).
     */
    noteToolApproval?(id: string, record: { toolName: string; toolCallId?: string; outcome: string }): void;
    /** A call a tool script made (a `ToolEvent`), for such a turn. */
    noteNestedToolEvent?(id: string, event: object): void;
    /** When each process still producing output last did, as ISO times by id. */
    lastOutputTimes?(): Record<string, string>;


    /**
     * Atomically append a conversation turn inside the write queue, preventing race conditions
     * when multiple writers (user-turn from api-handler, assistant-turn from executor) update
     * conversationTurns concurrently.
     *
     * @param processId - Target process ID.
     * @param makeTurn - Factory called with the computed turn index (after optional streaming filter).
     * @param options.filterStreaming - If true, removes assistant streaming turns before appending.
     * @param options.additionalUpdates - Extra field updates applied atomically with the turn append.
     *   May be a plain object or a function receiving the current process for dynamic computation.
     * @returns The new turn and the full updated turns array, or undefined if process not found.
     */
    appendConversationTurn(
        processId: string,
        makeTurn: (turnIndex: number) => ConversationTurn,
        options?: {
            filterStreaming?: boolean;
            additionalUpdates?:
                | Partial<Omit<AIProcess, 'conversationTurns'>>
                | ((current: AIProcess) => Partial<Omit<AIProcess, 'conversationTurns'>>);
        }
    ): Promise<{ turn: ConversationTurn; allTurns: ConversationTurn[] } | undefined>;

    /**
     * Atomically append a pending follow-up message inside the write queue.
     * Prevents the lost-update race where two concurrent follow-ups both read the
     * same `pendingMessages` array before either write completes — the read,
     * append, and persist run under the same lock as other process writes.
     *
     * @param processId - Target process ID.
     * @param message - The pending message to append.
     * @returns The full pending-message array after the append, or undefined if the process was not found.
     */
    /** Atomically remove one pending message without losing concurrent appends. */
    removePendingMessage(processId: string, messageId: string): Promise<PendingMessage[] | undefined>;

    appendPendingMessage(
        processId: string,
        message: PendingMessage,
    ): Promise<PendingMessage[] | undefined>;

    /**
     * Atomically upsert a streaming assistant turn inside the write queue.
     * If a streaming assistant turn already exists, updates it in-place.
     * Otherwise, appends a new assistant turn. Prevents read-outside-lock races
     * that caused lost user turns in the old flushConversationTurn pattern.
     *
     * @param processId - Target process ID.
     * @param content - Current streamed content.
     * @param streaming - Whether the turn is still streaming.
     * @param timeline - Current timeline snapshot.
     */
    upsertStreamingTurn(
        processId: string,
        content: string,
        streaming: boolean,
        timeline?: TimelineItem[],
    ): Promise<void>;

    /**
     * Atomically update the content of the conversation turn with this `turnIndex`.
     * Used for prompt backfill (e.g., enriching the initial user turn content
     * after task generation resolves the full prompt).
     *
     * @param processId - Target process ID.
     * @param turnIndex - `turnIndex` of the turn to update (not its array position).
     * @param content - New content for the turn.
     */
    updateTurnContent(
        processId: string,
        turnIndex: number,
        content: string,
    ): Promise<void>;

    /**
     * Atomically persist the copilot-sdk `user.message` event id on a user turn.
     * The id is captured during streaming and threaded back here after the SDK
     * call resolves; it is the durable anchor used later to rewind/truncate the
     * conversation at exactly this turn. Only updates `role: 'user'` turns — a
     * mismatched index or non-user turn is a safe no-op.
     *
     * @param processId - Target process ID.
     * @param turnIndex - Array index of the user turn to update.
     * @param sdkEventId - copilot-sdk `user.message` event id for this turn.
     */
    updateTurnSdkEventId(
        processId: string,
        turnIndex: number,
        sdkEventId: string,
    ): Promise<void>;

    /**
     * Atomically persist the repo-group member listing that was injected into a
     * user turn's outgoing prompt. Stored verbatim (the `<repo_group_context>`
     * block) so the chat can reveal exactly what the model was told, with stale
     * members already dropped. Only updates `role: 'user'` turns — a mismatched
     * index or non-user turn is a safe no-op.
     *
     * @param processId - Target process ID.
     * @param turnIndex - Array index of the user turn to update.
     * @param repoGroupContext - The injected block, verbatim.
     */
    updateTurnRepoGroupContext(
        processId: string,
        turnIndex: number,
        repoGroupContext: string,
    ): Promise<void>;

    /**
     * Atomically persist the `<coc-chat-mode>` directive that was injected into
     * a user turn's outgoing prompt. Stored verbatim (mode prose plus the repo's
     * mode-specific instructions) so the chat can reveal exactly what constraint
     * the model was given, and so a later follow-up can tell whether the model
     * already has the right directive. Only updates `role: 'user'` turns — a
     * mismatched index or non-user turn is a safe no-op.
     *
     * @param processId - Target process ID.
     * @param turnIndex - Array index of the user turn to update.
     * @param chatModeContext - The injected directive, verbatim.
     */
    updateTurnChatModeContext(
        processId: string,
        turnIndex: number,
        chatModeContext: string,
    ): Promise<void>;

    /**
     * Hard-delete every conversation turn at or after `fromTurnIndex` (a
     * destructive rewind/truncate). The matched rows are permanently removed —
     * not soft-deleted — so the CoC conversation ends up consistent with the SDK
     * history events dropped by a rewind. Remaining turns keep their original
     * `turnIndex` values (no renumbering); conversation-derived process metadata
     * (`lastEventAt`, `lastMessagePreview`) is recomputed from what survives.
     *
     * Returns the removed turns (ascending `turnIndex` order) and the remaining
     * turns, or `undefined` when the process does not exist. Removing nothing
     * (`fromTurnIndex` past the last turn) is a successful no-op that returns an
     * empty `removed` array.
     *
     * @param processId - Target process ID.
     * @param fromTurnIndex - First `turnIndex` to delete; this turn and all later
     *   turns are removed.
     */
    truncateConversationTurns(
        processId: string,
        fromTurnIndex: number,
    ): Promise<{ removed: ConversationTurn[]; allTurns: ConversationTurn[] } | undefined>;

    /**
     * Reset one idle conversation in place, retaining its identity and child links.
     * With `start`, the next turn runs on that provider (and model / effort, when
     * given) instead of the one the conversation last used.
     */
    resetConversation?(processId: string, start?: ConversationResetStart): Promise<boolean>;

    /**
     * Full-text search across conversation turns using FTS5 MATCH with BM25 ranking.
     * Optional — only SQLite-backed stores support this.
     */
    searchConversations?(
        query: string,
        filter?: SearchFilter
    ): Promise<{ results: ConversationSearchResult[]; total: number }>;

    /**
     * Retrieve conversation turns for a process without loading the full AIProcess.
     * Optional — only SQLite-backed stores support this.
     */
    getConversationTurns?(processId: string): Promise<ConversationTurn[]>;

    /**
     * Owner/status fields of one process without turns or pending payloads.
     * Request-correlated relays use this instead of `getProcess`. Like
     * `getProcess`, `workspaceId` is a lookup hint that stores may ignore.
     */
    getProcessOwnerProjection?(id: string, workspaceId?: string): Promise<ProcessOwnerProjection | undefined>;

    /**
     * Whether a request was admitted: a pending message or a user turn carries
     * `relayRequestId`. Indexed existence check; never loads the transcript.
     */
    hasRelayRequestAdmission?(processId: string, relayRequestId: string, workspaceId?: string): Promise<boolean>;

    /** Whether any turn carries this exact relay/notice receipt identity. */
    hasRelayReceiptTurn?(processId: string, relayRequestId: string, workspaceId?: string): Promise<boolean>;

    /**
     * Bounded result evidence for one request: answer text and failure fields
     * between its user turn and the next user turn. Tool calls, timelines and
     * unrelated history are never selected.
     */
    getRelayRequestProjection?(processId: string, relayRequestId: string, workspaceId?: string): Promise<RelayRequestProjection>;

    /**
     * List recent processes ordered by start time (descending).
     * Returns lightweight summaries suitable for "recent sessions" browsing.
     * Optional — only SQLite-backed stores support this.
     */
    listRecentProcesses?(options: {
        workspaceId?: string;
        since?: Date;
        until?: Date;
        limit?: number;
        offset?: number;
        excludeProcessId?: string;
        /** Also list archived processes. Default false. */
        includeArchived?: boolean;
    }): Promise<ProcessIndexEntry[]>;

    /**
     * Fork a process by creating a new process with copied conversation turns.
     * The new process is independent (no cascade-delete relationship with source).
     * Source linkage is stored in `metadata.forkSourceId`.
     * Current external bot control is not inherited; the source keeps its control.
     *
     * @param sourceId - ID of the process to fork from.
     * @param newId - ID for the new forked process.
     * @param upToTurnIndex - If provided, only copy turns up to (and including) this index.
     * @param options - Place the copy in another workspace and folder, or keep the source title.
     * @returns The newly created process with its conversation turns.
     */
    forkProcess?(
        sourceId: string,
        newId: string,
        upToTurnIndex?: number,
        options?: ForkProcessOptions,
    ): Promise<AIProcess>;
}

/**
 * A process without its turns, prompt or result when the store can read just
 * that (SQLite), else the whole process. Use it wherever only status, title,
 * metadata or pending questions are read: a full read of a long chat is
 * megabytes, and these run several times per turn.
 */
export function getProcessInfo(
    store: Pick<ProcessStore, 'getProcess' | 'getProcessInfo'>,
    id: string,
    workspaceId?: string,
): Promise<AIProcess | undefined> {
    return typeof store.getProcessInfo === 'function'
        ? store.getProcessInfo(id, workspaceId)
        : store.getProcess(id, workspaceId);
}

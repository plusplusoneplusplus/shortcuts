/**
 * Canonical type definitions for all React code.
 */
import type { BotControlPresentation, ChatProviderId } from '@plusplusoneplusplus/coc-shared/coc';

/** Token usage data for a single conversation turn (client-side representation) */
export interface ClientTokenUsage {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    totalTokens: number;
    turnCount: number;
    cost?: number;
    actualUsdCost?: number;
    estimatedUsdCost?: number;
    displayedUsdCost?: number;
    displayedUsdCostSource?: 'native' | 'estimated' | 'mixed';
    costBreakdown?: {
        inputUsd: number;
        cachedInputUsd: number;
        cacheWriteUsd: number;
        outputUsd: number;
    };
    pricingSource?: string;
    pricingUnavailable?: boolean;
    duration?: number;
    /** Session-level token limit (from provider context-window usage) */
    tokenLimit?: number;
    /** Session-level current token count (from provider context-window usage) */
    currentTokens?: number;
    /** Tokens consumed by the system prompt when the provider reports a breakdown */
    systemTokens?: number;
    /** Tokens consumed by tool definitions when the provider reports a breakdown */
    toolDefinitionsTokens?: number;
    /** Tokens consumed by conversation history when the provider reports a breakdown */
    conversationTokens?: number;
}

export type DashboardTab = 'processes' | 'repos' | 'reports' | 'stats' | 'admin' | 'skills' | 'logs' | 'servers' | 'dreams-admin';

export const REPO_SUB_TAB_VALUES = [
    'chats', 'settings', 'tasks',
    'schedules', 'git', 'explorer', 'activity',
     'terminal', 'notes', 'dreams',
    'today',
] as const;
export type RepoSubTab = typeof REPO_SUB_TAB_VALUES[number];

export const SETTINGS_SECTION_VALUES = [
    'info', 'preferences', 'mcp', 'skills', 'llm-tools',
    'instructions', 'run-script-template', 'tasks', 'notes',
    'language-servers',
    // Repo groups only: the member-repo list that a group opens on.
    'members',
] as const;
export type SettingsSection = typeof SETTINGS_SECTION_VALUES[number];
/** @deprecated Use SettingsSection */
export type CopilotSection = SettingsSection;

export type SkillsSubTab = 'installed' | 'gallery' | 'config';
export type AdminSubTab = 'settings' | 'providers' | 'data' | 'server' | 'prompts' | 'agents' | 'messaging' | 'whatsapp' | 'browser' | 'sandboxes' | 'voice' | 'plugins';

export type PrDetailTab = 'overview' | 'files' | 'commits' | 'checks';

/** Tool call status for the SPA client (timestamps are ISO strings) */
export interface ClientToolCall {
    id: string;
    toolName: string;
    args: any;
    result?: string;
    error?: string;
    status: 'pending' | 'running' | 'completed' | 'failed';
    startTime?: string;
    endTime?: string;
    parentToolCallId?: string;
    /**
     * Latest provider progress message while the call is running. Only
     * providers that report tool progress ever set it; shown only while the
     * call is running.
     */
    progressMessage?: string;
    /** How an approval-gated CoC LLM tool call was settled (badge on the row). */
    approvalOutcome?: ToolCallApprovalOutcome;
}

/** How an approval-gated CoC LLM tool call was settled. */
export type ToolCallApprovalOutcome = 'approve-once' | 'approve-session' | 'deny' | 'auto-allowed';

/** Timeline event for the SPA client (timestamps are ISO strings) */
/** A compaction the provider ran on its own during a reply (server `ProviderCompactionEvent`). */
export interface ClientProviderCompaction {
    id: string;
    phase: 'started' | 'completed' | 'failed';
    trigger: 'threshold' | 'overflow' | 'other';
    execution?: 'background' | 'blocking';
    tokensBefore?: number;
    tokensAfter?: number;
    error?: string;
}

/** One `/goal` check between rounds of a goal turn (server `GoalCheckEvent`). */
export interface ClientGoalCheck {
    id: string;
    round: number;
    phase: 'checking' | 'met' | 'not_met' | 'impossible' | 'error';
    reason?: string;
}

export interface ClientTimelineItem {
    type: 'content' | 'tool-start' | 'tool-complete' | 'tool-failed' | 'steering' | 'compaction' | 'goal-check';
    /** Provider-run compaction (for 'compaction' items), updated in place by id. */
    compaction?: ClientProviderCompaction;
    /** `/goal` check (for 'goal-check' items), updated in place by id. */
    goalCheck?: ClientGoalCheck;
    timestamp: string;
    /** Accepted steering user turn correlation; a display boundary within one response. */
    steeringId?: string;
    contentOffset?: number;
    timelineIndex?: number;
    eventOffset?: number;
    content?: string;
    toolCall?: ClientToolCall;
}

/** Lightweight conversation turn for the SPA client (timestamps are strings) */
export interface ClientConversationTurn {
    role: 'user' | 'assistant';
    content: string;
    timestamp?: string;
    turnIndex?: number;
    streaming?: boolean;
    /** True when an assistant turn was preserved after the generation failed mid-stream. */
    interrupted?: boolean;
    /** Human-readable failure reason for an interrupted assistant turn. */
    interruptionReason?: string;
    /** True when the last AI call for this turn failed — enables the Retry button. */
    isError?: boolean;
    toolCalls?: ClientToolCall[];
    timeline: ClientTimelineItem[];
    /** Base64 data-URL strings for user-attached images */
    images?: string[];
    /** Number of externalized images available via the images endpoint */
    imagesCount?: number;
    /** Whether this turn has externalized images */
    hasImages?: boolean;
    /** True for turns prepended from a prior session during cold resume */
    historical?: boolean;
    /** Skills invoked via /slash commands in this turn */
    skillNames?: string[];
    /** Token usage for this turn (assistant turns only, undefined for non-streaming/legacy) */
    tokenUsage?: ClientTokenUsage;
    /** True when the user's large pasted content was externalized to a temp file reference */
    pasteExternalized?: boolean;
    /** True for display-only turns (e.g. the `/compact` result notice) excluded from model prompt history. */
    displayOnly?: boolean;
    /** Server-assigned correlation for automated result delivery. */
    relayRequestId?: string;
    /** Client id of an optimistic user turn, echoed by the server for reconciliation. */
    optimisticId?: string;
    /** True when this user message was steered into the running turn. */
    steered?: boolean;
    /** Full provider-generated summary for a `/compact` result turn, revealed behind a disclosure. */
    compactionSummary?: string;
    /** Verbatim repo-group member listing injected into this user turn's prompt, revealed behind a disclosure. */
    repoGroupContext?: string;
    /** Verbatim `<coc-chat-mode>` directive injected into this user turn's prompt, revealed behind a disclosure. */
    chatModeContext?: string;
    /** Effective model for this turn when recorded by the execution path. */
    model?: string;
    /** Concrete provider that produced or accepted this turn. */
    provider?: ChatProviderId;
    /** Stable provider-session segment attribution for this turn. */
    segmentId?: string;
    /** Chat mode used for this turn (set on user turns when mode override was active) */
    mode?: string;
    /**
     * Provider-native rewind anchor captured on user turns (copilot event id,
     * claude transcript uuid, opencode message id). Absent on codex turns and
     * on turns recorded before anchor capture existed — those are not
     * rewindable. Drives the enabled/disabled state of "Rewind to here".
     */
    sdkEventId?: string;
    /** ISO timestamp when this turn was soft-deleted (undefined = not deleted) */
    deletedAt?: string;
    /** ISO timestamp when this turn was pinned (undefined = not pinned) */
    pinnedAt?: string;
    /** True when this turn is archived (collapsed/hidden by default) */
    archived?: boolean;
    /** Client-side elapsed time in ms from user send to response completion */
    costTimeMs?: number;
    /** Source of a non-typed user turn: an automation (cron/wakeup/trigger) or another chat's `send_message` (chat). */
    turnSource?: { source: 'cron' | 'wakeup' | 'trigger' | 'chat'; cronId?: string; wakeupId?: string; triggerId?: string; deliveryId?: string; chatId?: string; workspaceId?: string; title?: string; role?: 'orchestrator' | 'thread';
        /** `trigger` only: the PR auto-fix this server-written repair prompt is for. */
        prAutoFix?: { kind: 'ci' | 'conflict'; prNumber: string; prUrl?: string; failingChecks?: number } };
}

/** Cached conversation data for a historical process. */
export interface ConversationCacheEntry {
    turns: ClientConversationTurn[];
    cachedAt: number;
    paged?: boolean;
}

/** Summary of a chat session for sidebar display */
export interface ChatSessionItem {
    id: string;            // queue task ID
    processId?: string;    // linked process ID (for fetching conversation)
    status: string;        // 'running' | 'completed' | 'failed' | 'cancelled'
    createdAt: string;     // ISO timestamp
    completedAt?: string;  // ISO timestamp
    lastActivityAt?: string; // ISO timestamp — last conversation activity
    firstMessage: string;  // first user prompt (for preview, may be truncated by server)
    title?: string;        // AI-generated title (overrides firstMessage in sidebar when set)
    turnCount?: number;    // number of conversation turns (from enriched history)
}

/** Process-native history item returned by GET /api/workspaces/:id/history. */
export interface ProcessHistoryItem {
    botControl?: BotControlPresentation;
    id: string;
    type: string;
    status: string;
    title: string;
    promptPreview?: string;
    /** User-set custom title from the rename UI. */
    customTitle?: string;
    /** Denormalized cleaned snapshot of the latest user prompt (~120 chars). */
    lastMessagePreview?: string;
    startTime: number;
    endTime?: number;
    error?: string;
    mode?: string;
    model?: string;
    workspaceId: string;
    planFilePath?: string;
    workItemId?: string;
    turnCount: number;
    lastActivityAt?: number;
    /** Originating chat's process id when spawned via `send_message`. */
    parentProcessId?: string;
    seenAt?: string;
}

export interface ProcessHistoryResponse {
    history: ProcessHistoryItem[];
    hasMore: boolean;
    offset: number;
    limit: number;
}

export interface ClientTokenUsageStatsEntry {
    date: string;                               // YYYY-MM-DD
    byModel: Record<string, ClientTokenUsage>;  // model → usage
    dayTotal: ClientTokenUsage;                 // sum across models
}

export interface ClientTokenUsageStatsResponse {
    entries: ClientTokenUsageStatsEntry[];
    models: string[];                           // all models seen, sorted
    generatedAt: string;                        // ISO timestamp
    totalDays: number;
}

/** Navigation state for the Tasks (Plans) sub-tab, persisted in AppContext. */
export interface TasksPanelNavState {
    openFilePath: string | null;
    selectedFilePaths: string[];
    selectedFolderPath: string | null;
    activeFolderPath: string | null;
}

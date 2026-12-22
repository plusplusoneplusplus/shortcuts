/**
 * Core AI process interface definitions.
 *
 * Defines the domain objects used to track AI processes, conversation turns,
 * tool calls, and related state — with no serialization logic. The process
 * store maps them to and from rows in coc-native (`store::domain`).
 */

import { AIBackendType } from './types';
import type { TaskPriority } from '../queue/types';
import type { TokenUsage, Attachment, ConversationCostEstimate, ProviderCompactionEvent } from '@plusplusoneplusplus/coc-native';
import type { SupportedProvider } from './agent-contract';
import type {
    CodeReviewProcessMetadata,
    DiscoveryProcessMetadata,
    CodeReviewGroupMetadata,
} from './process-legacy-types';

// Re-export legacy types so consumers of process-interfaces.ts get them too.
export type { CodeReviewProcessMetadata, DiscoveryProcessMetadata, CodeReviewGroupMetadata };

export type AIToolType = 'copilot-cli' | 'clipboard';

export type AIProcessStatus = 'queued' | 'running' | 'cancelling' | 'completed' | 'failed' | 'cancelled';

/**
 * Type of AI process - extensible via string union
 * Core types: 'clarification' | 'discovery'
 * Feature modules can register additional types via the generic metadata system
 */
export type AIProcessType = 'clarification' | 'code-review' | 'discovery' | 'code-review-group' | 'pipeline-execution' | 'pipeline-item' | string;

/**
 * Session category for distinguishing the purpose of a session.
 * Stored in `GenericProcessMetadata.sessionCategory`.
 */
export type SessionCategory = 'generating-code' | 'resolve-plan-comments' | 'resolve-commit-comments';

/** External messaging integrations, independent of the AI provider and turn source. */
export type BotControlSource = 'teams' | 'whatsapp';

/**
 * Current external control, written only by an authoritative integration binding.
 * Absence means unattributed; release removes this value rather than inferring human control.
 */
export interface BotControlMetadata {
    state: 'active';
    source: BotControlSource;
    /** Stable non-personal integration identity, never a transport/account routing identifier. */
    controllerKey: string;
    /** Presentation-safe integration label, never a sender's name or account details. */
    controllerLabel: string;
    /** Optional thread URL validated and authorized by the owning integration. */
    externalThreadUrl?: string;
}

/**
 * Persisted lifecycle of a `/compact` action, stored on the process metadata
 * (`GenericProcessMetadata.compaction`).
 *
 * `/compact` summarizes the live provider session in place to shrink the model's
 * context-window usage on the next turn. While it runs, the process is marked
 * with a non-terminal status so the dashboard, other tabs, and reloads all show
 * the conversation as in progress. This record carries the metadata the SPA
 * needs to render a synthetic compaction bubble and, on settle, to restore the
 * prior terminal conversation state. It is NOT a real conversation turn.
 */
export interface ProcessCompactionState {
    /** Lifecycle of the most recent compaction action. */
    state: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
    /** Owning durable queue task, absent for immediate idle compaction. */
    taskId?: string;
    /** Terminal status to restore once compaction settles (success or failure). */
    priorStatus: AIProcessStatus;
    /** ISO timestamp compaction started. */
    startedAt: string;
    /** ISO timestamp compaction settled. Absent while `state === 'running'`. */
    completedAt?: string;
    /** Custom instructions typed after the `/compact` token, if any. */
    customInstructions?: string;
    /** Messages removed by the summary (success only). */
    messagesRemoved?: number;
    /** Tokens freed by the summary (success only). */
    tokensRemoved?: number;
    /**
     * Summary text the provider produced for the most recent compaction
     * (success only). Mirrors the `compactionSummary` stored on the appended
     * display-only result turn; absent when the provider produced none (Codex
     * keeps its summary inside the rewritten rollout instead).
     */
    summary?: string;
    /** Error message (failure only). */
    error?: string;
}

/**
 * Generic metadata interface that feature modules can extend.
 * This allows ai-service to remain decoupled from specific feature implementations.
 */
export interface GenericProcessMetadata {
    /** Type identifier for the metadata (matches AIProcessType) */
    type: string;
    /** Workspace ID this process belongs to (hash of workspace root path) */
    workspaceId?: string;
    /** Human-readable workspace name */
    workspaceName?: string;
    /** Purpose of the session (e.g. code generation vs comment resolution). */
    sessionCategory?: SessionCategory;
    /**
     * In-progress / completed state of the most recent `/compact` action. Set
     * by the compact route so the SPA can render a synthetic compaction bubble
     * and restore terminal status across reloads and other tabs.
     */
    compaction?: ProcessCompactionState;
    /** Explicit current external integration control; not model/provider or automated-turn attribution. */
    botControl?: BotControlMetadata;
    /** Feature-specific data stored as key-value pairs */
    [key: string]: unknown;
}

/**
 * Generic group metadata interface for grouped processes.
 * Feature modules can extend this for specific group tracking needs.
 */
export interface GenericGroupMetadata extends GenericProcessMetadata {
    /** Child process IDs in this group */
    childProcessIds: string[];
}

export interface TypedProcessOptions {
    /** The process type identifier */
    type: AIProcessType;
    /** ID prefix for generated process IDs (e.g., 'review' -> 'review-1-timestamp') */
    idPrefix?: string;
    /** Feature-specific metadata */
    metadata?: GenericProcessMetadata;
    /** Parent process ID for grouped processes */
    parentProcessId?: string;
    /** Initial status for the process (default: 'running'). Use 'queued' for queue systems. */
    initialStatus?: 'queued' | 'running';
}

export interface ProcessGroupOptions {
    /** The group type identifier */
    type: AIProcessType;
    /** ID prefix for generated group IDs */
    idPrefix?: string;
    /** Feature-specific metadata (will have childProcessIds added) */
    metadata?: Omit<GenericGroupMetadata, 'childProcessIds'>;
}

export interface CompleteGroupOptions {
    /** Summary result text */
    result: string;
    /** Structured result as JSON string */
    structuredResult: string;
    /** Feature-specific execution statistics */
    executionStats?: Record<string, unknown>;
}

/**
 * A chronological event within a conversation turn (content chunk or tool lifecycle)
 */
export interface TimelineItem {
    /** Event type */
    type: 'content' | 'tool-start' | 'tool-complete' | 'tool-failed' | 'steering' | 'compaction' | 'goal-check';
    /** One `/goal` check between rounds of this turn (for 'goal-check' items), updated in place by id. */
    goalCheck?: GoalCheckEvent;
    /**
     * A compaction the provider ran on its own during this turn (for
     * 'compaction' items). One item per compaction, updated in place as it
     * moves from `started` to `completed` or `failed`.
     */
    compaction?: ProviderCompactionEvent;
    /** When the event occurred */
    timestamp: Date;
    /** Text content (for 'content' events) */
    content?: string;
    /** Associated tool call (for tool events) */
    toolCall?: ToolCall;
    /** Successful steer, correlated with the steered user turn's optimisticId. */
    steeringId?: string;
    /** Cumulative assistant text length at dispatch, in UTF-16 code units. */
    contentOffset?: number;
    /** Marker index in the assistant timeline after splitting contentOffset. */
    timelineIndex?: number;
    /** Non-content, non-steering timeline entries before this boundary. */
    eventOffset?: number;
}

/**
 * One check of a `/goal` condition after a round of a goal turn. The chat's own
 * model judges whether the condition holds; `checking` while it runs.
 */
export interface GoalCheckEvent {
    /** Stable id within the turn (`goal-<round>`). */
    id: string;
    /** 1-based round the check follows. */
    round: number;
    phase: 'checking' | 'met' | 'not_met' | 'impossible' | 'error';
    /** The checker's one-line reason (or the error). */
    reason?: string;
}

/**
 * Serialized format of TimelineItem for persistence (Date → ISO string)
 */
export interface SerializedTimelineItem {
    type: TimelineItem['type'];
    timestamp: string;  // ISO string
    content?: string;
    compaction?: ProviderCompactionEvent;
    goalCheck?: GoalCheckEvent;
    toolCall?: SerializedToolCall;
    steeringId?: string;
    contentOffset?: number;
    timelineIndex?: number;
    eventOffset?: number;
}

/** `interruptionReason` of a partial assistant turn the user stopped (not a timeout or failure). */
export const USER_STOP_INTERRUPTION_REASON = 'Stopped by user';

export interface ConversationTurn {
    /** Role of the speaker */
    role: 'user' | 'assistant';
    /** Message content */
    content: string;
    /** When this turn was created */
    timestamp: Date;
    /** Zero-based index of this turn in the conversation */
    turnIndex: number;
    /** Opaque origin request identifier for correlating a user follow-up; never sender or message content. */
    relayRequestId?: string;
    optimisticId?: string;
    steered?: boolean;
    /** True while the assistant response is still being streamed (ephemeral UI hint) */
    streaming?: boolean;
    /** True when an assistant turn was preserved after the generation failed mid-stream. */
    interrupted?: boolean;
    /** Human-readable failure reason for an interrupted assistant turn ({@link USER_STOP_INTERRUPTION_REASON} when the user stopped it). */
    interruptionReason?: string;
    /** Tool calls executed during this turn (typically assistant turns only) */
    toolCalls?: ToolCall[];
    /** Chronological execution events (content chunks + tool lifecycle) */
    timeline: TimelineItem[];
    /** Base64 data-URL strings for user-attached images */
    images?: string[];
    /** True for turns prepended from a prior session during cold resume */
    historical?: boolean;
    /** Suggested follow-up messages the user can send (assistant turns only). */
    suggestions?: string[];
    /** Token usage for this turn (assistant turns only, undefined for non-streaming or legacy). */
    tokenUsage?: TokenUsage;
    /** True when the user's large pasted content was externalized to a temp file reference */
    pasteExternalized?: boolean;
    /**
     * True for turns synthesized for display only (e.g. the `/compact` result
     * notice). Rendered in the transcript but deliberately excluded from the
     * provider model's prompt history on future follow-ups — see
     * `buildConversationHandoff`.
     */
    displayOnly?: boolean;
    /**
     * Full summary text the provider generated for a `/compact` run, stored on
     * the display-only compaction result turn so the chat can reveal it behind
     * a disclosure. Absent when the provider produced no summary (e.g. Codex,
     * whose summary lives in the rewritten rollout).
     */
    compactionSummary?: string;
    /**
     * Verbatim repo-group member listing injected into this user turn's
     * outgoing prompt (the `<repo_group_context>` block). Persisted so the chat
     * can reveal exactly which member repos the model was told about — stale
     * members already dropped. Absent on assistant turns, on non-group
     * workspaces, and on turns recorded before the field existed.
     */
    repoGroupContext?: string;
    /**
     * Verbatim `<coc-chat-mode>` directive injected into this user turn's
     * outgoing prompt, including the repo's mode-specific instructions.
     * Persisted so the chat can reveal exactly which mode constraint the model
     * was given, and — because it is written only on turns that actually
     * carried the block — it doubles as the durable "last injected here, with
     * this content" marker `shouldInjectChatModeDirective` reads back. Absent
     * on assistant turns, on turns that sent no directive, and on turns
     * recorded before the field existed.
     */
    chatModeContext?: string;
    /** Model override used for this turn (set on user turns when /model was active) */
    model?: string;
    /** Chat mode used for this turn (e.g. 'ask' | 'plan' | 'autopilot'), set on user turns when mode override was active */
    mode?: string;
    /**
     * Concrete AI provider that ran this turn. Written when the turn is
     * recorded, from the provider the request was accepted for — never
     * re-read later from mutable conversation metadata, so a turn keeps its
     * original attribution after the conversation switches providers. Absent
     * on turns recorded before provider attribution existed; those fall back
     * to the process's provider for display only.
     */
    provider?: SupportedProvider;
    /**
     * Provider segment this turn belongs to. A segment is one continuous run
     * on one native provider session; a new one starts whenever the provider
     * changes or a fresh native session replaces the previous one. Written
     * alongside `provider` and never re-derived, so the boundary between two
     * provider sessions stays provable after the fact. Absent on turns
     * recorded before segment attribution existed.
     */
    segmentId?: string;
    /** ISO timestamp when this turn was soft-deleted (undefined = not deleted) */
    deletedAt?: Date;
    /** ISO timestamp when this turn was pinned (undefined = not pinned) */
    pinnedAt?: Date;
    /** True when this turn is archived (collapsed/hidden by default) */
    archived?: boolean;
    /** Source metadata for automated follow-up turns (crons/wakeups). */
    turnSource?: TurnSource;
    /**
     * copilot-sdk `user.message` event id that produced this turn. Durable
     * anchor used to truncate session history at exactly this point on rewind.
     * Only populated for `role: 'user'` turns on the copilot backend; absent
     * otherwise (legacy turns, non-copilot providers, pre-fork historical turns).
     */
    sdkEventId?: string;
}

/**
 * Metadata identifying the non-human source of a conversation turn: an
 * automation (`cron`, `wakeup`, `trigger`), or another chat that posted it with
 * `send_message` (`chat`; see {@link ChatRelaySource}).
 */
export type TurnSource = {
    source: 'cron' | 'wakeup' | 'trigger' | 'chat';
    cronId?: string;
    wakeupId?: string;
    triggerId?: string;
    deliveryId?: string;
    /** `chat` only: the sending chat's id. */
    chatId?: string;
    /** `chat` only: the sending chat's workspace. */
    workspaceId?: string;
    /** `chat` only: the sending chat's title when it was sent. */
    title?: string;
    /** `chat` only: `orchestrator` for a project's orchestrator chat, else `thread`. */
    role?: 'orchestrator' | 'thread';
    /** `trigger` only: the PR auto-fix this turn's server-written repair prompt is for. */
    prAutoFix?: PrAutoFixSource;
};

/**
 * What a PR auto-fix repair turn is about. Set only by the CI/conflict monitor,
 * so the transcript and search can show the server-written prompt as a short
 * system row instead of the user's words.
 */
export type PrAutoFixSource = {
    kind: 'ci' | 'conflict';
    /** PR number or provider id, as shown after `#`. */
    prNumber: string;
    /** The PR's web page, when the provider gave one. */
    prUrl?: string;
    /** `ci` only: how many checks were failing when the repair fired. */
    failingChecks?: number;
};

/** A user turn another chat posted with `send_message`: display-only provenance, never an automation. */
export type ChatRelaySource = TurnSource & { source: 'chat'; chatId: string };

/**
 * Serialized format of ConversationTurn for persistence (Date -> ISO string)
 */
export interface SerializedConversationTurn {
    role: 'user' | 'assistant';
    content: string;
    timestamp: string;  // ISO string
    turnIndex: number;
    relayRequestId?: string;
    optimisticId?: string;
    steered?: boolean;
    streaming?: boolean;
    /** True when an assistant turn was preserved after the generation failed mid-stream. */
    interrupted?: boolean;
    /** Human-readable failure reason for an interrupted assistant turn. */
    interruptionReason?: string;
    toolCalls?: SerializedToolCall[];
    /** Chronological execution events (timestamps as ISO strings) */
    timeline: SerializedTimelineItem[];
    /** Base64 data-URL strings for user-attached images */
    images?: string[];
    /** True for turns prepended from a prior session during cold resume */
    historical?: boolean;
    /** Suggested follow-up messages the user can send (assistant turns only). */
    suggestions?: string[];
    /** Token usage for this turn (assistant turns only). */
    tokenUsage?: TokenUsage;
    /** True when the user's large pasted content was externalized to a temp file reference */
    pasteExternalized?: boolean;
    /** True for display-only turns (e.g. the `/compact` result notice) excluded from model prompt history. */
    displayOnly?: boolean;
    /**
     * Full summary text the provider generated for a `/compact` run, stored on
     * the display-only compaction result turn so the chat can reveal it behind
     * a disclosure. Absent when the provider produced no summary (e.g. Codex,
     * whose summary lives in the rewritten rollout).
     */
    compactionSummary?: string;
    /**
     * Verbatim repo-group member listing injected into this user turn's
     * outgoing prompt (the `<repo_group_context>` block). Persisted so the chat
     * can reveal exactly which member repos the model was told about — stale
     * members already dropped. Absent on assistant turns, on non-group
     * workspaces, and on turns recorded before the field existed.
     */
    repoGroupContext?: string;
    /**
     * Verbatim `<coc-chat-mode>` directive injected into this user turn's
     * outgoing prompt, including the repo's mode-specific instructions.
     * Persisted so the chat can reveal exactly which mode constraint the model
     * was given, and — because it is written only on turns that actually
     * carried the block — it doubles as the durable "last injected here, with
     * this content" marker `shouldInjectChatModeDirective` reads back. Absent
     * on assistant turns, on turns that sent no directive, and on turns
     * recorded before the field existed.
     */
    chatModeContext?: string;
    /** Model override used for this turn (set on user turns when /model was active) */
    model?: string;
    /** Chat mode used for this turn (e.g. 'ask' | 'plan' | 'autopilot'), set on user turns when mode override was active */
    mode?: string;
    /**
     * Concrete AI provider that ran this turn. Written when the turn is
     * recorded, from the provider the request was accepted for — never
     * re-read later from mutable conversation metadata, so a turn keeps its
     * original attribution after the conversation switches providers. Absent
     * on turns recorded before provider attribution existed; those fall back
     * to the process's provider for display only.
     */
    provider?: SupportedProvider;
    /**
     * Provider segment this turn belongs to. A segment is one continuous run
     * on one native provider session; a new one starts whenever the provider
     * changes or a fresh native session replaces the previous one. Written
     * alongside `provider` and never re-derived, so the boundary between two
     * provider sessions stays provable after the fact. Absent on turns
     * recorded before segment attribution existed.
     */
    segmentId?: string;
    /** ISO timestamp when this turn was soft-deleted (undefined = not deleted) */
    deletedAt?: string;
    /** ISO timestamp when this turn was pinned (undefined = not pinned) */
    pinnedAt?: string;
    /** True when this turn is archived (collapsed/hidden by default) */
    archived?: boolean;
    /** Source metadata for automated follow-up turns (crons/wakeups). */
    turnSource?: TurnSource;
    /** copilot-sdk `user.message` event id for this turn (rewind anchor; user turns on copilot only). */
    sdkEventId?: string;
}

export type ToolCallStatus = 'pending' | 'running' | 'completed' | 'failed';

/**
 * Permission request details for a tool call (if the tool required user approval)
 */
export interface ToolCallPermissionRequest {
    /** Permission type: 'file', 'shell', 'url', 'read', 'write', 'mcp' */
    kind: string;
    /** When permission was requested */
    timestamp: Date;
    /** Optional: specific resource being accessed (e.g., file path) */
    resource?: string;
    /** Optional: operation description */
    operation?: string;
}

export interface ToolCallPermissionResult {
    /** Whether permission was granted */
    approved: boolean;
    /** When permission was decided */
    timestamp: Date;
    /** Optional: denial reason */
    reason?: string;
}

/** How an approval-gated CoC LLM tool call was settled. */
export type ToolCallApprovalOutcome = 'approve-once' | 'approve-session' | 'deny' | 'auto-allowed';

export interface ToolCall {
    /** Unique ID for this tool call */
    id: string;
    /** Tool name (e.g., 'bash', 'view', 'edit', 'grep') */
    name: string;
    /** Current execution status */
    status: ToolCallStatus;
    /** When the tool call started */
    startTime: Date;
    /** When the tool call finished (if completed/failed) */
    endTime?: Date;
    /** Tool arguments (as JSON object) */
    args: Record<string, unknown>;
    /** Tool execution result (if completed) */
    result?: string;
    /** Error message (if failed) */
    error?: string;
    /**
     * Parent tool call ID when this tool was triggered inside another tool
     * (for example: subagent tools under a `task` tool call).
     */
    parentToolCallId?: string;
    /**
     * Latest provider progress message while the call is running (optional —
     * only providers that report tool progress ever set it). Cleared when the
     * call completes or fails.
     */
    progressMessage?: string;
    /**
     * How an approval-gated CoC LLM tool call was settled (only set when the
     * repo marks the tool "Require approval").
     */
    approvalOutcome?: ToolCallApprovalOutcome;
    /** Permission request details (if applicable) */
    permissionRequest?: ToolCallPermissionRequest;
    /** Permission decision (if applicable) */
    permissionResult?: ToolCallPermissionResult;
}

/**
 * Serialized format of ToolCall for persistence (Date → ISO string)
 */
export interface SerializedToolCall {
    id: string;
    name: string;
    status: ToolCallStatus;
    startTime: string;  // ISO string
    endTime?: string;   // ISO string
    args: Record<string, unknown>;
    result?: string;
    error?: string;
    parentToolCallId?: string;
    /** Latest provider progress message while the call is running. */
    progressMessage?: string;
    approvalOutcome?: ToolCallApprovalOutcome;
    permissionRequest?: {
        kind: string;
        timestamp: string;  // ISO string
        resource?: string;
        operation?: string;
    };
    permissionResult?: {
        approved: boolean;
        timestamp: string;  // ISO string
        reason?: string;
    };
}

/**
 * Lightweight, structural mirror of `FileAttachmentMeta` from the CoC server.
 * Defined here to avoid coupling forge to the server package while still allowing
 * pending messages to round-trip per-turn attachment display metadata.
 */
export interface PendingFileAttachmentMeta {
    name: string;
    mimeType: string;
    size: number;
    category: 'image' | 'text' | 'binary';
}

/**
 * The one authoritative binding between a CoC conversation and the
 * provider-native session that currently continues it.
 *
 * Provider and native session id live in a single stored value on purpose:
 * they are written as one store operation, so a crash or a failed write can
 * never leave a new provider paired with the previous provider's session id.
 * No reader may combine a provider read from one place with a session id read
 * from another.
 *
 * The process-level `provider` metadata and `sdkSessionId` remain
 * backward-compatible projections of this binding until every consumer reads
 * through it.
 */
export interface ActiveProviderSession {
    /** Concrete provider that owns the current native session. */
    provider: SupportedProvider;
    /**
     * Native session id, present once the provider has reported one. Absent
     * between "we decided to run on this provider" and "the provider created a
     * session" — the binding is still authoritative about the provider.
     */
    sessionId?: string;
    /**
     * Stable id for this provider segment. A new segment starts whenever the
     * provider changes or a fresh native session replaces the previous one;
     * switching back to an earlier provider starts another segment rather than
     * resuming the earlier one.
     */
    segmentId: string;
    /** Index of the first conversation turn that belongs to this segment. */
    firstTurnIndex: number;
    /** ISO timestamp of when this binding became active. */
    boundAt?: string;
}

/**
 * A message queued on the server while an AI response is in progress.
 * Persisted on the AIProcess so it survives chat switches and page refreshes.
 */
export interface PendingMessage {
    /** Trusted scheduling metadata retained through buffering and recovery. */
    queuePriority?: TaskPriority;
    respectQueueBarriers?: boolean;
    /** Strict native session to resume for a stopped-chat continuation. */
    resumeSessionId?: string;
    reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh';
    /** Unique identifier (crypto.randomUUID) */
    id: string;
    /** Opaque origin request identifier, preserved when this message becomes a user turn. */
    relayRequestId?: string;
    /** The chat that sent this message with `send_message`; becomes the drained turn's `turnSource`. */
    relayFrom?: ChatRelaySource;
    /** Message content */
    content: string;
    /** Content with skill directives prepended (for the conversation bubble when drained) */
    displayContent?: string;
    /** Validated image data URIs */
    images?: string[];
    /** True when the user's large pasted content was externalized to a temp file reference */
    pasteExternalized?: boolean;
    /** Model override used for this turn */
    model?: string;
    /**
     * Concrete AI provider this message was accepted for, resolved once when
     * the follow-up was received. Carried on the message itself so a later
     * change to the conversation's provider metadata cannot retarget a message
     * that was already buffered. Absent on messages buffered before per-message
     * provider routing existed — those drain on the conversation provider.
     */
    provider?: SupportedProvider;
    /** Interaction mode when the message was queued */
    mode?: string;
    /** Presentation style accepted with this message; validated by the chat server. */
    chatStyle?: string;
    /**
     * Processed SDK attachments (image / text / binary file references) that
     * accompany this follow-up. File paths are runtime-local and only valid
     * within the originating process's lifetime; durable image data lives in `images`.
     */
    attachments?: Attachment[];
    /** Temp directory holding attachment files; cleaned up after the drained task runs. */
    imageTempDir?: string;
    /** Display metadata for non-image file attachments (preserved for the drained user turn). */
    fileAttachmentMeta?: PendingFileAttachmentMeta[];
    /** Selected skill names to inject as `context.skills` on the drained follow-up payload. */
    skillNames?: string[];
    /**
     * Opaque follow-up context to carry onto the drained follow-up payload's
     * `context` (e.g. `{ triggerId, source: 'trigger' }`). Lets automated
     * sources buffer a message while a turn is in flight without losing the
     * `turnSource` tag that flows out of the drained turn.
     */
    context?: Record<string, unknown>;
    /** ISO 8601 timestamp of when the message was queued */
    createdAt: string;
}

export interface PendingAskUserQuestion {
    batchId: string;
    questionId: string;
    question: string;
    type: 'select' | 'multi-select' | 'yes-no' | 'confirm' | 'text' | 'textarea' | 'sensitive-input';
    options?: Array<{ value: string; label: string; description?: string }>;
    /** Index into `options` of the recommended option; absent when none. */
    recommended?: number;
    defaultValue?: string | string[];
    /**
     * `sensitive-input` only: where the dashboard sends the secret, and its
     * non-secret parameters. The secret itself is never stored.
     */
    sink?: string;
    sinkArgs?: { domain: string; viewId?: string };
    turnIndex: number;
    index: number;
    batchSize: number;
    /**
     * The turn that asked has ended while the question was still open (a
     * Codex code-mode `exec` can return before the user answers). No tool call
     * waits on it any more: answering starts a resume turn that delivers the
     * answer, and it does not hold back other messages the way a live
     * question does.
     */
    detached?: boolean;
}

/**
 * A single answered/skipped/deferred question within a durable
 * {@link PendingAskUserAnswer} record. Carries a snapshot of the question text
 * so a resume task can build the synthesized user message after the live
 * `pendingAskUser` batch has been cleared.
 */
export interface PendingAskUserAnswerEntry {
    questionId: string;
    /** Snapshot of the question prompt, so the synthesized resume message can quote it. */
    question: string;
    answer: string | string[] | null;
    /** The chosen options' labels, when one differs from its value: the user sees these, the agent also gets the values. */
    answerLabel?: string | string[];
    /** What the server did because of the answer (a project access card), for the agent only. */
    outcome?: string;
    edited?: boolean;
    skipped: boolean;
    deferred: boolean;
    reason?: 'needs-context';
    note?: string;
}

/**
 * Durable record of a user's answer to a pending `ask_user` batch, persisted
 * when the answer arrives after the in-memory executor session was torn down
 * by a server restart. A resume task reads this to continue the conversation;
 * it survives further restarts until the resume succeeds (or honestly fails).
 */
/**
 * A decision card a chat posted with `request_decision`: one question, two to
 * four options, one recommended. Unlike ask_user it does not block the turn;
 * the user's pick arrives as a message. `closed` is withdrawn by the agent
 * (the question no longer matters); `answered` holds the chosen option, by the
 * user (a tap) or by the agent (the user answered in words).
 */
export interface ProcessDecision {
    id: string;
    /**
     * Set on a card the server posted for the user (the chat does not ask it):
     * `not-authorized` = the Git host refused the chat's push or pull request;
     * `question` is then the reason line and `options` is empty.
     */
    kind?: 'not-authorized';
    question: string;
    options: Array<{ label: string; consequence: string }>;
    /** Index of the recommended option. */
    recommended: number;
    reason?: string;
    state: 'open' | 'answered' | 'closed';
    /** Index of the chosen option when answered. */
    chosen?: number;
    answeredBy?: 'user' | 'agent';
    createdAt: string;
    settledAt?: string;
}

export interface PendingAskUserAnswer {
    batchId: string;
    answers: PendingAskUserAnswerEntry[];
    /** ISO 8601 timestamp of when the answer was submitted. */
    submittedAt: string;
}

export interface AIProcess {
    /** Unique identifier */
    id: string;
    /** Type of process */
    type: AIProcessType;
    /** Preview of the prompt (first ~50 chars) */
    promptPreview: string;
    /** Full prompt text */
    fullPrompt: string;
    /** Current status */
    status: AIProcessStatus;
    /** When the process started */
    startTime: Date;
    /** When the process ended (if finished) */
    endTime?: Date;
    /** Error message if failed */
    error?: string;
    /** The AI response if completed */
    result?: string;
    /** Path to the file containing the full result */
    resultFilePath?: string;
    /** Path to the file containing raw stdout from the AI tool */
    rawStdoutFilePath?: string;

    // ========================================================================
    // Generic metadata (preferred for new features)
    // ========================================================================

    /** Generic feature-specific metadata. Feature modules should use this. */
    metadata?: GenericProcessMetadata;

    /** Generic group metadata for grouped processes */
    groupMetadata?: GenericGroupMetadata;

    // ========================================================================
    // Legacy metadata fields (kept for backward-compatible deserialization)
    // New features should use `metadata` and `groupMetadata` instead.
    // See process-legacy-types.ts for why these cannot be removed yet.
    // ========================================================================

    /** Legacy: use metadata with type='code-review' for new processes */
    codeReviewMetadata?: CodeReviewProcessMetadata;
    /** Discovery specific metadata (if type is 'discovery') */
    discoveryMetadata?: DiscoveryProcessMetadata;
    /** Legacy: use groupMetadata with type='code-review-group' for new processes */
    codeReviewGroupMetadata?: CodeReviewGroupMetadata;
    /** Parsed structured result (for code reviews) */
    structuredResult?: string; // JSON string of CodeReviewResult
    /** Parent process ID (for child processes in a group) */
    parentProcessId?: string;

    // ========================================================================
    // Session Resume Fields (Added 2026-01)
    // ========================================================================

    /** SDK session ID for resuming sessions (only for copilot-sdk backend) */
    sdkSessionId?: string;
    /** Backend type used for this process */
    backend?: AIBackendType;
    /** Working directory used for the original session */
    workingDirectory?: string;
    /**
     * Authoritative provider/native-session binding for this conversation.
     * Absent on processes recorded before provider bindings existed; those
     * fall back to the `metadata.provider` + `sdkSessionId` projection.
     */
    activeProviderSession?: ActiveProviderSession;


    /** Human-readable title generated by AI after the first exchange */
    title?: string;

    /** User-set custom title for the session (set via rename UI). Orthogonal to `title`. */
    customTitle?: string;

    /** Denormalized cleaned snapshot of the most recent conversation turn (~120 chars). */
    lastMessagePreview?: string;

    // ========================================================================
    // Conversation Fields (Added 2026-02)
    // ========================================================================

    /** Ordered list of conversation turns for multi-turn chat */
    conversationTurns?: ConversationTurn[];

    // ========================================================================
    // Context Window Tracking Fields (Added 2026-03)
    // ========================================================================

    /** Session-level context window size (from session.usage_info) */
    tokenLimit?: number;
    /** Tokens currently occupying the session context (from session.usage_info) */
    currentTokens?: number;
    /** Tokens occupied by the system prompt in the session context */
    systemTokens?: number;
    /** Tokens occupied by tool definitions in the session context */
    toolDefinitionsTokens?: number;
    /** Tokens occupied by conversation history in the session context */
    conversationTokens?: number;
    /** Running total of token usage across all turns in this session */
    cumulativeTokenUsage?: TokenUsage;
    /** Derived on API reads from conversationTurns; not persisted. */
    conversationCostEstimate?: ConversationCostEstimate;

    // ========================================================================
    // Pending Messages (Added 2026-04)
    // ========================================================================

    /** Messages queued on the server while an AI response is in progress */
    pendingMessages?: PendingMessage[];

    /** Interactive ask-user question batch awaiting user answers during execution */
    pendingAskUser?: PendingAskUserQuestion[];

    /**
     * Durable answer to a pending ask-user batch submitted after a server
     * restart tore down the in-memory resolver. Drives the resume task and is
     * cleared once the conversation has been resumed (or the resume has
     * honestly failed).
     */
    pendingAskUserAnswer?: PendingAskUserAnswer;

    /** Decision cards the chat posted (`request_decision`), open or settled. */
    decisions?: ProcessDecision[];

    /** True when the stale task detector has flagged this process as stale (running past timeout) */
    stale?: boolean;

    /** Absolute path to the JSON file backing this process in the store. */
    dataFilePath?: string;

    /** Timestamp of the last conversation event (turn completion). Set server-side only. */
    lastEventAt?: Date;

    // ========================================================================
    // Pin & Archive State (Added 2026-04)
    // ========================================================================

    /** ISO timestamp when the process was pinned (undefined = not pinned). */
    pinnedAt?: string;

    /** Whether the process is archived. */
    archived?: boolean;
}

/**
 * Serialized format of AIProcess for persistence (Date -> ISO string)
 */
export interface SerializedAIProcess {
    id: string;
    type?: AIProcessType;
    promptPreview: string;
    fullPrompt: string;
    status: AIProcessStatus;
    startTime: string;  // ISO string
    endTime?: string;   // ISO string
    error?: string;
    result?: string;
    resultFilePath?: string;
    rawStdoutFilePath?: string;
    /** Generic feature-specific metadata */
    metadata?: GenericProcessMetadata;
    /** Generic group metadata for grouped processes */
    groupMetadata?: GenericGroupMetadata;
    /** Legacy: use metadata instead for new processes */
    codeReviewMetadata?: CodeReviewProcessMetadata;
    discoveryMetadata?: DiscoveryProcessMetadata;
    /** Legacy: use groupMetadata instead for new processes */
    codeReviewGroupMetadata?: CodeReviewGroupMetadata;
    structuredResult?: string;
    parentProcessId?: string;

    // ========================================================================
    // Session Resume Fields (Added 2026-01)
    // ========================================================================

    /** SDK session ID for resuming sessions (only for copilot-sdk backend) */
    sdkSessionId?: string;
    /** Backend type used for this process */
    backend?: AIBackendType;
    /** Working directory used for the original session */
    workingDirectory?: string;
    /**
     * Authoritative provider/native-session binding for this conversation.
     * Absent on processes recorded before provider bindings existed; those
     * fall back to the `metadata.provider` + `sdkSessionId` projection.
     */
    activeProviderSession?: ActiveProviderSession;


    /** Human-readable title generated by AI after the first exchange */
    title?: string;

    /** User-set custom title for the session (set via rename UI). Orthogonal to `title`. */
    customTitle?: string;

    /** Denormalized cleaned snapshot of the most recent conversation turn (~120 chars). */
    lastMessagePreview?: string;

    // ========================================================================
    // Conversation Fields (Added 2026-02)
    // ========================================================================

    /** Ordered list of conversation turns (timestamps as ISO strings) */
    conversationTurns?: SerializedConversationTurn[];

    // ========================================================================
    // Context Window Tracking Fields (Added 2026-03)
    // ========================================================================

    /** Session-level context window size */
    tokenLimit?: number;
    /** Tokens currently occupying the session context */
    currentTokens?: number;
    /** Tokens occupied by the system prompt in the session context */
    systemTokens?: number;
    /** Tokens occupied by tool definitions in the session context */
    toolDefinitionsTokens?: number;
    /** Tokens occupied by conversation history in the session context */
    conversationTokens?: number;
    /** Running total of token usage across all turns */
    cumulativeTokenUsage?: TokenUsage;
    /** Derived on API reads from conversationTurns; not persisted. */
    conversationCostEstimate?: ConversationCostEstimate;

    /** Messages queued on the server while an AI response is in progress */
    pendingMessages?: PendingMessage[];

    /** Interactive ask-user question batch awaiting user answers during execution */
    pendingAskUser?: PendingAskUserQuestion[];

    /** Durable answer to a pending ask-user batch submitted after a server restart. */
    pendingAskUserAnswer?: PendingAskUserAnswer;

    /** Decision cards the chat posted (`request_decision`), open or settled. */
    decisions?: ProcessDecision[];

    /** Timestamp of the last conversation event (turn completion). ISO string. */
    lastEventAt?: string;
}

/**
 * Extended AIProcess with session resume fields (internal use)
 * These fields are tracked in-memory and persisted for session resume functionality.
 */
export interface TrackedProcessFields {
    /** SDK session ID for resuming sessions */
    sdkSessionId?: string;
    /** Backend type used for this process */
    backend?: AIBackendType;
    /** Working directory used for the original session */
    workingDirectory?: string;
}

export type ProcessEventType = 'process-added' | 'process-updated' | 'process-removed' | 'processes-cleared';

export interface ProcessEvent {
    type: ProcessEventType;
    /**
     * The changed process. On `process-updated` the SQLite store sends the
     * header only: `conversationTurns` is not loaded. Read turns from the
     * store when a listener needs them.
     */
    process?: AIProcess;
}

export interface ProcessCounts {
    queued: number;
    running: number;
    cancelling: number;
    completed: number;
    failed: number;
    cancelled: number;
}

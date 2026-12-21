/** Generated from coc-native Rust bindings by build:native:core. Do not edit. */

type AgentAttachmentKind = 'file' | 'directory';

type AgentCompactionExecution = 'background' | 'blocking';

type AgentCompactionPhase = 'started' | 'completed' | 'failed';

type AgentCompactionTrigger = 'threshold' | 'overflow' | 'other';

type AgentCostSource = 'native' | 'estimated' | 'mixed';

type AgentMessageMode = 'append' | 'replace';

type AgentToolEventKind = 'tool-start' | 'tool-complete' | 'tool-failed' | 'tool-progress';

export interface AIInvocationResult {
  success: boolean
  response?: string
  error?: string
}

/** Request for user input from the agent (enables SDK built-in ask_user tool). */
export interface UserInputRequest {
  /** The question to ask the user */
  question: string
  /** Optional choices for multiple-choice questions */
  choices?: Array<string>
  /**
   * Whether to allow freeform text input in addition to choices.
   * @default true
   */
  allowFreeform?: boolean
}

/** Response to a user input request. */
export interface UserInputResponse {
  /** The user's answer */
  answer: string
  /** Whether the answer was freeform (not from choices) */
  wasFreeform: boolean
}

export interface TokenCostBreakdown {
  inputUsd: number
  cachedInputUsd: number
  cacheWriteUsd: number
  outputUsd: number
}

/**
 * Aggregated token usage data from SDK events.
 *
 * Accumulated from provider usage events:
 * - Copilot `assistant.usage` events (per-turn) and `session.usage_info`
 *   events (session-level quota info)
 * - Codex `turn.completed.usage` events (per-turn totals; Codex has no native
 *   context-window signal, so `tokenLimit`/`currentTokens` are derived from the
 *   model registry and the thread's rollout `token_count` event)
 * - Claude `result.usage` events plus optional `getContextUsage()` context
 *   window data
 */
export interface TokenUsage {
  /** Total input tokens consumed across all turns */
  inputTokens: number
  /** Total output tokens generated across all turns */
  outputTokens: number
  /** Total cache-read tokens across all turns */
  cacheReadTokens: number
  /** Total cache-write tokens across all turns */
  cacheWriteTokens: number
  /** Sum of inputTokens + outputTokens */
  totalTokens: number
  /** Provider-reported non-USD billing units, such as Copilot premium request units */
  cost?: number
  /** Provider-native USD cost, such as Claude total_cost_usd */
  actualUsdCost?: number
  /** Estimated USD token cost derived from published Copilot per-token pricing */
  estimatedUsdCost?: number
  /** Native-first USD cost selected for display: actualUsdCost when present, else estimatedUsdCost */
  displayedUsdCost?: number
  /** Source used for displayedUsdCost */
  displayedUsdCostSource?: AgentCostSource
  /** Estimated USD token cost by billing category */
  costBreakdown?: TokenCostBreakdown
  /** Pricing table source for estimatedUsdCost */
  pricingSource?: string
  /** True when one or more models did not have a matching pricing table entry */
  pricingUnavailable?: boolean
  /** Cumulative duration in ms across all turns (if reported by the SDK) */
  duration?: number
  /** Number of assistant.usage events received (one per turn) */
  turnCount: number
  /** Session-level token limit (last seen from session.usage_info) */
  tokenLimit?: number
  /** Session-level current token count (last seen from session.usage_info) */
  currentTokens?: number
  /** Tokens consumed by the system prompt (from session.usage_info breakdown) */
  systemTokens?: number
  /** Tokens consumed by tool definitions (from session.usage_info breakdown) */
  toolDefinitionsTokens?: number
  /** Tokens consumed by conversation history (from session.usage_info breakdown) */
  conversationTokens?: number
}

/**
 * Configuration for customizing the system message on a Copilot SDK session.
 *
 * - `append` — Keeps the SDK's default system message and appends your content after it.
 * - `replace` — Replaces the entire default system message with your own.
 */
export interface SystemMessageConfig {
  /** How the content interacts with the default system message. */
  mode: AgentMessageMode
  /** The system message content to append or use as replacement. */
  content: string
}

/**
 * File or directory attachment for SDK messages.
 * The SDK send-side accepts a missing display name, but its persisted session
 * resume schema requires one for every attachment.
 */
export interface Attachment {
  /** Attachment type: file or directory */
  type: AgentAttachmentKind
  /** Absolute path to the file or directory */
  path: string
  /** Display name shown to the AI and persisted for SDK session resume */
  displayName: string
}

/** Tool execution lifecycle event emitted during streaming. */
export interface ToolEvent {
  type: AgentToolEventKind
  toolCallId: string
  toolName?: string
  /**
   * Parent tool call ID when this tool is executed by a subagent
   * (typically nested under a `task` tool call).
   */
  parentToolCallId?: string
  /** Tool input parameters (for 'tool-start' events). */
  parameters?: Record<string, unknown>
  /** Tool output result (for 'tool-complete' events). */
  result?: string
  /** Error message (for 'tool-failed' events). */
  error?: string
  /**
   * Latest human-readable progress message (for 'tool-progress' events).
   *
   * Provider-neutral: emitted only by providers that report progress while a
   * tool is still running (today Copilot's `tool.execution_progress`). Only
   * the newest message is carried — never a history.
   */
  progressMessage?: string
}

/**
 * Event emitted when an MCP server requires OAuth authentication during a
 * Copilot SDK session.
 *
 * @experimental
 */
export interface McpOAuthEvent {
  /** Display name of the MCP server requiring OAuth. */
  serverName: string
  /** URL of the MCP server requiring OAuth. */
  serverUrl: string
  /**
   * Authorization URL the user must open in a browser to complete the
   * OAuth flow. Undefined if cached tokens are valid or the proactive
   * login RPC is not exposed by the SDK build in use.
   */
  authorizationUrl?: string
  /** Unique identifier for this OAuth request (matches the SDK event id). */
  requestId: string
  /** SDK session that emitted the event. */
  sessionId: string
}

/**
 * Lifecycle of a compaction the provider ran on its own inside a turn
 * (Copilot infinite sessions, Claude Code auto-compact, Codex and Freehand
 * auto-compaction). CoC's explicit `/compact` runs do not use this: they go
 * through `ISDKService.compactSession`.
 *
 * Events with the same `id` describe one compaction: `started` (only from
 * providers that announce it), then `completed` or `failed`. A provider that
 * reports compaction only after the fact sends just the terminal event.
 */
export interface ProviderCompactionEvent {
  /** Stable for one compaction attempt within the turn. */
  id: string
  phase: AgentCompactionPhase
  /**
   * What started it: `threshold` (context crossed the provider's automatic
   * threshold), `overflow` (the model rejected an over-long request) or
   * `other`.
   */
  trigger: AgentCompactionTrigger
  /** `background` when the turn keeps running while it compacts. */
  execution?: AgentCompactionExecution
  /** Context tokens before compaction, when known. */
  tokensBefore?: number
  /** Context tokens after compaction (terminal events), when known. */
  tokensAfter?: number
  /** Failure reason (for `failed`). */
  error?: string
}

/** SDK availability check result */
export interface SDKAvailabilityResult {
  errorCode?: string
  /** Whether the SDK is available and can be used */
  available: boolean
  /** Path to the SDK if found */
  sdkPath?: string
  /** Error message if not available */
  error?: string
}

/**
 * Minimal model descriptor that every SDK provider must supply.
 * `ModelInfo` (model-info.ts) satisfies it structurally.
 */
export interface IModelInfo {
  /** Unique model identifier (e.g. 'gpt-4.1', 'claude-sonnet-4.6') */
  id: string
  /** Human-readable model name */
  name: string
  /**
   * Provider-supplied model description (e.g. Claude CLI's
   * "Sonnet 4.6 · Best for everyday tasks"). Used for alias/family matching
   * when a configured model id is not an exact catalog id.
   */
  description?: string
  /**
   * Reasoning-effort levels this model supports, when the provider advertises
   * them (e.g. `['low', 'medium', 'high', 'xhigh']`). Omitted or empty means
   * the model exposes no selectable effort levels, so effort is left to the
   * provider default. Surfaced by the admin model/effort-tier UIs.
   */
  supportedReasoningEfforts?: Array<string>
}

/**
 * Availability check result returned by any SDK provider.
 * `SDKAvailabilityResult` (types.ts) satisfies it structurally.
 */
export interface IAvailabilityResult {
  /** Whether the provider is available and ready */
  available: boolean
  /** Human-readable error message when not available */
  error?: string
  errorCode?: string
}

/**
 * Invocation result returned by any SDK provider's sendMessage call.
 * `SDKInvocationResult` (types.ts) satisfies it structurally.
 */
export interface IInvocationResult {
  /** Whether the invocation completed without error */
  success: boolean
  /** Response text from the AI (populated on success) */
  response?: string
  /** Error message (populated on failure) */
  error?: string
  /** Session ID used for this request, if a session was created */
  sessionId?: string
  /** Model that the provider actually used. Omitted means provider default. */
  effectiveModel?: string
  /** Aggregated token usage / provider diagnostics, when the provider reports them. */
  tokenUsage?: TokenUsage
  /**
   * Provider-native id of the user message that began this turn — the durable
   * anchor for history rewind, persisted onto the user turn's `sdkEventId` and
   * handed back to {@link ISDKService.rewindSession}.
   *
   * Each provider supplies its own flavour of id:
   * - copilot — the `user.message` event id from the live event stream
   * - claude  — the user message's transcript uuid (`forkSession`'s `upToMessageId`)
   * - codex   — never populated; codex has no rewind primitive
   *
   * Undefined means the turn is simply not rewindable.
   */
  userMessageEventId?: string
}

/**
 * Result of a successful {@link ISDKService.rewindSession} call (AC-02).
 *
 * Reports how many provider events the truncation dropped and echoes the anchor
 * event id it truncated to (that event and everything after it are removed).
 */
export interface RewindResult {
  /** Number of provider events removed by the truncation. */
  eventsRemoved: number
  /** The anchor event id truncated to — this event and all later ones are gone. */
  upToEventId: string
  /**
   * Set only by providers whose rewind is a *fork* rather than an in-place
   * truncate: Claude branches the transcript into a brand-new session and
   * leaves the original untouched on disk, so the caller must swap this id
   * onto the process's `sdkSessionId` for the conversation to continue on the
   * rewound branch. Providers that truncate in place leave this undefined —
   * their session id is unchanged.
   */
  newSessionId?: string
}

/**
 * Result of a successful {@link ISDKService.compactSession} call (AC-01).
 *
 * Mirrors the Copilot SDK's `HistoryCompactResult`: it reports whether the
 * compaction ran, how much context the summarization reclaimed, and the summary
 * text it produced. Unlike {@link RewindResult}, compaction summarizes older
 * turns in place rather than truncating to an anchor — so there is no event id.
 * `summaryContent` is omitted when the provider produced no summary (e.g. a
 * no-op or failed compaction).
 */
export interface CompactResult {
  /** Whether compaction completed successfully. */
  success: boolean
  /** Number of tokens freed by compaction. */
  tokensRemoved: number
  /** Number of messages removed (summarized away) during compaction. */
  messagesRemoved: number
  /** Summary text produced by compaction; omitted when none was produced. */
  summaryContent?: string
  /**
   * Context usage measured AFTER compaction rewrote the transcript. Omitted
   * when the provider exposes no post-compaction read; the caller then derives
   * the new total by subtracting `tokensRemoved`.
   */
  contextUsage?: Partial<TokenUsage>
}

/**
 * Options for a {@link ISDKService.prewarm} call.
 *
 * Prewarm spins up (or keeps alive) the provider client process for the next
 * turn without creating a session. `warmKey` is a provider-neutral scope key:
 * together with the provider it forms the warm-client key, so a prewarm and the
 * follow-up send for the same conversation reuse one client.
 */
export interface PrewarmOptions {
  /** Provider-neutral warm scope key. CoC supplies the conversation process id. */
  warmKey: string
  /**
   * Working directory for the warm client process and per-turn execution
   * context. This is not part of the warm-client key.
   */
  workingDirectory?: string
  /** Pin the warm client (no idle TTL); see `SendMessageOptions.pinWarm`. */
  pinWarm?: boolean
  /** The chat's environment variables, so the warm process starts with them (`SendMessageOptions.environmentVariables`). */
  environmentVariables?: Record<string, string>
}

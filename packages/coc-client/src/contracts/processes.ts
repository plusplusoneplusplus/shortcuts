import type { ChatStyle, JsonObject } from './common';

/** Concrete AI providers a conversation turn can run on. */
export type ChatProviderId = 'copilot' | 'codex' | 'claude' | 'opencode' | 'freehand';

export type ConversationToolSource = 'builtin' | 'coc' | 'mcp';

/** Advertised callable descriptors, not permission grants or invocation records. */
export interface ConversationToolDescriptor {
  name: string;
  source: ConversationToolSource;
  serverName?: string;
  description?: string;
  inputSchema?: JsonObject | boolean;
}

export interface ConversationToolCategory {
  source: ConversationToolSource;
  status: 'complete' | 'partial' | 'unavailable';
  reason?: string;
}

export interface ConversationToolInventorySnapshot {
  version: 1;
  provider: string;
  capturedAt: string;
  tools: ConversationToolDescriptor[];
  categories: ConversationToolCategory[];
  truncated: boolean;
}

export interface ConversationToolInventoryTurn {
  turnId: string;
  turnIndex: number;
  provider: string;
  startedAt: string;
}

/** Latest started turn only; pending never carries the preceding turn's tools. */
export type ConversationToolInventoryResponse =
  | { state: 'unavailable' }
  | { state: 'pending'; turn: ConversationToolInventoryTurn }
  | { state: 'captured'; turn: ConversationToolInventoryTurn; snapshot: ConversationToolInventorySnapshot };

export type AIProcessStatus = 'queued' | 'running' | 'cancelling' | 'completed' | 'failed' | 'cancelled';

/** Server-validated presentation of external control, without private controller identity. */
export interface BotControlPresentation {
  state: 'active';
  source: 'teams' | 'whatsapp';
  controllerLabel: string;
  externalThreadUrl?: string;
}

export interface ConversationTurn {
  role: 'user' | 'assistant';
  content: string;
  timestamp: string | Date;
  turnIndex: number;
  optimisticId?: string;
  steered?: boolean;
  [key: string]: unknown;
}

/** Successful steering boundary within one logical assistant response. */
export interface SteeringBoundary {
  steeringId: string;
  /** Cumulative assistant text length at dispatch, in UTF-16 code units. */
  contentOffset: number;
  /** Position in the merged server timeline, including earlier accepted steering markers. */
  timelineIndex: number;
  /** Tool/lifecycle entries before this boundary, excluding content and steering markers. */
  eventOffset?: number;
  timestamp: string;
}

export interface MessageSteeringPayload {
  turnIndex: number;
  optimisticId?: string;
  boundary?: SteeringBoundary;
  userTurn?: ConversationTurn;
}

export interface ConversationSnapshotPayload {
  turns: ConversationTurn[];
  oldestTurnIndex?: number | null;
  hasMore?: boolean;
  totalTurns?: number;
  historyRevision?: number;
  activeProviderSession?: ActiveProviderSession;
  runningTurn?: { turnIndex: number; provider: ChatProviderId; segmentId?: string };
  /** Null explicitly clears control; omitted when identification is disabled. */
  botControl?: BotControlPresentation | null;
  sessionTokenLimit?: number;
  sessionCurrentTokens?: number;
  sessionSystemTokens?: number;
  sessionToolTokens?: number;
  sessionConversationTokens?: number;
}

export interface ActiveProviderSession {
  provider: ChatProviderId;
  sessionId?: string;
  segmentId: string;
  firstTurnIndex: number;
  boundAt?: string;
}

export interface ProviderSessionPayload {
  activeProviderSession: ActiveProviderSession;
  turnIndex: number;
}

export interface AIProcess {
  id: string;
  type: string;
  promptPreview: string;
  fullPrompt?: string;
  status: AIProcessStatus | string;
  startTime: string | Date;
  endTime?: string | Date;
  error?: string;
  result?: string;
  metadata?: JsonObject;
  botControl?: BotControlPresentation;
  activeProviderSession?: ActiveProviderSession;
  conversationTurns?: ConversationTurn[];
  title?: string;
  customTitle?: string;
  lastMessagePreview?: string;
  /** Bounded job progress/result projection requested with `preview=true`. */
  jobPreview?: { excerpt: string; source: 'progress' | 'result' | 'error' | 'empty'; updatedAt?: string };
  [key: string]: unknown;
}

export interface ProcessListQuery {
  workspace?: string;
  status?: AIProcessStatus | AIProcessStatus[] | string;
  type?: string;
  parentProcessId?: string;
  since?: string;
  until?: string;
  limit?: number;
  offset?: number;
  exclude?: 'conversation' | 'toolCalls' | Array<'conversation' | 'toolCalls'>;
  include?: 'children' | Array<'children'>;
  sdkSessionId?: string;
  archived?: boolean;
  q?: string;
}

export interface ProcessListResponse {
  processes: AIProcess[];
  total: number;
  limit: number;
  offset: number;
}

export interface ProcessSearchResult {
  processId: string;
  turnIndex: number;
  role: string;
  snippet: string;
  rank: number;
  processTitle?: string;
  promptPreview: string;
  processStatus: string;
  processType: string;
  workspaceId: string;
  startTime: string;
}

export interface ProcessSearchQuery {
  q: string;
  workspace?: string;
  status?: AIProcessStatus | AIProcessStatus[] | string;
  type?: string;
  since?: string;
  until?: string;
  limit?: number;
  offset?: number;
}

export interface ProcessSearchResponse {
  results: ProcessSearchResult[];
  total: number;
  query: string;
  limit: number;
  offset: number;
}

export interface ProcessSummariesResponse {
  summaries: ProcessIndexSummary[];
  total: number;
  limit: number;
  offset: number;
}

/** Lightweight public index entry, with server-validated control presentation. */
export interface ProcessIndexSummary extends JsonObject {
  botControl?: BotControlPresentation;
}

export interface ProcessDetailResponse {
  process: AIProcess;
  children: AIProcess[];
  total: number;
  /** Present only on an explicitly requested, enabled history page. */
  history?: ConversationHistoryMetadata;
}

export interface ConversationHistoryMetadata {
  oldestTurnIndex: number | null;
  hasMore: boolean;
  totalTurns: number;
  historyRevision: number;
}

export interface ConversationTurnsPage extends ConversationHistoryMetadata {
  turns: ConversationTurn[];
}

export interface ProcessGetOptions extends Pick<ProcessListQuery, 'workspace' | 'exclude' | 'include'> {
  turnsLimit?: number;
  preview?: boolean;
}

export interface ProcessTurnsQuery {
  workspace?: string;
  beforeTurnIndex?: number;
  limit?: number;
}

export interface ProcessMetadataPatchRequest {
  set?: JsonObject;
  unset?: string[];
}

export interface CreateProcessRequest extends Partial<AIProcess> {
  id: string;
  promptPreview: string;
  status: AIProcessStatus | string;
  startTime: string;
  workspaceId?: string;
}

export interface ProcessMessageRequest {
  content: string;
  mode?: 'ask' | 'autopilot';
  deliveryMode?: 'immediate' | 'enqueue' | 'steer';
  images?: string[];
  skillNames?: string[];
  model?: string;
  /**
   * Optional per-turn reasoning-effort override. One of
   * `'low' | 'medium' | 'high' | 'xhigh'`. When omitted, the executor
   * falls back to the per-model persisted preference, then the SDK
   * default. Sent as `body.reasoningEffort` to `POST /api/processes/:id/message`.
   */
  reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh';
  /**
   * Style selected for this turn. The server injects a style block into the
   * user message only when this differs from the conversation's recorded style
   * and is not `'default'`. An omitted field means `'default'`; an unknown
   * value is rejected with HTTP 400.
   */
  chatStyle?: ChatStyle;
  /**
   * Concrete AI provider that should run this follow-up. Omitted means "keep
   * the conversation's active provider", which is what every pre-provider-
   * switching client sends. `'auto'` is not accepted here: a follow-up must
   * name one concrete provider, otherwise the request fails with HTTP 400
   * `INVALID_PROVIDER`. Requesting a provider other than the active one while
   * the conversation is busy fails with HTTP 409
   * `PROVIDER_SWITCH_REQUIRES_IDLE`.
   */
  provider?: ChatProviderId;
  /** Reviewed demo context never authorizes browser input in this turn. */
  browserDemo?: { inputAllowed: false };
  [key: string]: unknown;
}

export interface ProcessMessageResponse extends JsonObject, Partial<MessageSteeringPayload> {
  /**
   * What happened to the message. `steered`: it joined the running turn.
   * `queued`: it runs as its own turn (buffered, enqueued or started now).
   * Older servers omit it.
   */
  delivery?: 'steered' | 'queued';
}

export type RalphGrillDepth = 'light' | 'standard' | 'deep';
export type RalphGrillAgentRole =
  | 'product'
  | 'ux'
  | 'architecture-system'
  | 'interaction'
  | 'failure-edge-cases'
  | 'quality-test'
  | 'deduplication'
  | 'provenance';
export type RalphGrillAgentProvider = 'copilot' | 'codex' | 'claude' | 'opencode' | 'freehand';
export type RalphGrillEffortTier = 'very-low' | 'low' | 'medium' | 'high';

export interface RalphGrillAgentModelSelection {
  role: RalphGrillAgentRole;
  provider?: RalphGrillAgentProvider;
  model?: string;
  reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh';
  effortTier?: RalphGrillEffortTier;
}

export interface RalphGrillSetup {
  enabled?: boolean;
  depth?: RalphGrillDepth;
  agents?: RalphGrillAgentModelSelection[];
}

export interface PendingProcessMessage {
  id: string;
  content: string;
  displayContent?: string;
  mode?: 'ask' | 'autopilot' | string;
  model?: string;
  /**
   * Optional per-turn reasoning-effort override captured at message-buffer
   * time, replayed when the message is drained as a follow-up.
   */
  reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh';
  images?: string[];
  pasteExternalized?: boolean;
  attachments?: unknown[];
  imageTempDir?: string;
  fileAttachmentMeta?: Array<{
    name: string;
    mimeType: string;
    size: number;
    category: 'image' | 'text' | 'binary';
  }>;
  skillNames?: string[];
  createdAt: string;
}

export interface CreatePendingProcessMessageResponse {
  message: PendingProcessMessage;
}

export interface TurnPinResponse {
  id: string;
  turnIndex: number;
  pinnedAt: string | null;
  archived?: boolean;
}

export interface TurnArchiveResponse {
  id: string;
  turnIndex: number;
  archived: boolean;
}

/**
 * Response from `POST /processes/:id/turns/:turnIndex/rewind`.
 *
 * The rewind destructively truncated the conversation at the target user turn:
 * that turn and everything after it were removed from both the SDK session
 * history and the CoC store. `restored` carries the removed user message's text
 * and images so the caller can repopulate the composer for edit/resend;
 * `turnsRemoved` is how many CoC turns were deleted.
 */
export interface TurnRewindResponse {
  restored: {
    /** The rewound user message's text, to restore into the composer. */
    content: string;
    /** Base64 data-URL image attachments on the rewound turn, if any. */
    images?: string[];
  };
  /** Number of CoC conversation turns removed (target turn + everything after). */
  turnsRemoved: number;
}

export interface PinnedTurnsResponse {
  turns: ConversationTurn[];
}

/**
 * Group-pin type. Open union: the known literals are the legacy pin type
 * names; any registered task-group type pins under its own type string.
 */
export type ProcessGroupPinType = 'ralph-session' | 'for-each-run' | 'map-reduce-run' | (string & {});

export interface ProcessGroupPin {
  type: ProcessGroupPinType;
  groupId: string;
  pinnedAt: string;
}

export interface ProcessGroupPinsResponse {
  pins: ProcessGroupPin[];
}

/** One entry of a `PUT /workspaces/:id/pin-order` request, in display order (top first). */
export type PinOrderEntry =
  | { kind: 'chat'; id: string }
  | { kind: 'group'; type: ProcessGroupPinType; groupId: string };

/** Chats that were restamped, plus the full re-sorted group pin list. */
export interface PinOrderResponse {
  chats: Array<{ id: string; pinnedAt: string }>;
  groups: ProcessGroupPin[];
}

export interface ProcessGroupPinResponse {
  pin: ProcessGroupPin | null;
}

/** The six preset chat-folder colors, stored by name. */
export type ChatFolderColor = 'purple' | 'green' | 'amber' | 'blue' | 'red' | 'pink';

/** A user-created chat folder — a manual organizing layer over the chat list. */
export interface ChatFolder {
  id: string;
  name: string;
  color: ChatFolderColor;
  sortIndex: number;
  createdAt: string;
  updatedAt: string;
}

export interface ChatFolderListResponse {
  folders: ChatFolder[];
}

export interface ChatFolderResponse {
  folder: ChatFolder;
}

export interface CreateChatFolderRequest {
  name: string;
  color?: ChatFolderColor;
}

export interface UpdateChatFolderRequest {
  name?: string;
  color?: ChatFolderColor;
  sortIndex?: number;
}

export interface DeleteChatFolderResponse {
  deleted: boolean;
  /** Process IDs that became unfiled because their folder was deleted. */
  unfiled: string[];
  /** `"<type>:<groupId>"` keys of groups unfiled by the same delete. */
  unfiledGroups?: string[];
}

/**
 * The chat-group types a folder can hold. Closed union, unlike
 * `ProcessGroupPinType`: a group folder assignment the renderer cannot resolve
 * would silently strand the group, so the server rejects unknown types.
 */
export type ProcessGroupFolderType =
  | 'ralph-session'
  | 'spawned-tree'
  | 'for-each-run'
  | 'map-reduce-run';

/** One filed chat group. */
export interface ProcessGroupFolder {
  type: ProcessGroupFolderType;
  groupId: string;
  folderId: string;
  updatedAt: string;
}

export interface ProcessGroupFoldersResponse {
  /** `"<type>:<groupId>" -> folderId`, ready to use as a lookup map. */
  groups: Record<string, string>;
  assignments: ProcessGroupFolder[];
}

export interface ProcessGroupFolderResponse {
  type: ProcessGroupFolderType;
  groupId: string;
  folderId: string | null;
  updatedAt?: string;
}

export interface ProcessFolderResponse {
  id: string;
  folderId: string | null;
}

export interface ProcessFolderBatchResponse {
  updated: string[];
  folderId: string | null;
}

export interface ProcessForkResponse {
  process: AIProcess;
}

/**
 * Response from `POST /processes/:id/compact`.
 *
 * Compaction summarizes the live SDK session history to shrink the model
 * context used on the *next* turn; CoC's displayed transcript is NOT rewritten.
 * Mirrors the provider SDK's history-compact result. `tokensRemoved` /
 * `messagesRemoved` are how much context the summary replaced; `summaryContent`
 * is the generated summary text when the provider returns it.
 */
export interface CompactResult {
  state?: 'queued' | 'running' | 'completed' | 'failed';
  taskId?: string;
  success?: boolean;
  tokensRemoved?: number;
  messagesRemoved?: number;
  summaryContent?: string;
}

/** Default absolute context-token threshold; auto-compact is off until explicitly enabled. */
export const AUTO_COMPACT_THRESHOLD_DEFAULT = 700000;
/** Consecutive failed or insufficient automatic compactions before auto-compact pauses. */
export const AUTO_COMPACT_MAX_CONSECUTIVE_FAILURES = 2;

/** Settled outcome of the latest automatic compaction attempt. */
export type AutoCompactOutcome = 'succeeded' | 'insufficient' | 'failed' | 'unsupported' | 'cancelled';

/**
 * Per-conversation chat auto-compact state, persisted at
 * `AIProcess.metadata.autoCompact`. Settings are written only through
 * `PUT /processes/:id/auto-compact`; the server owns the runtime fields.
 */
export interface ProcessAutoCompactState {
  enabled: boolean;
  /** Compact once total context usage strictly exceeds this positive safe-integer token count. */
  thresholdTokens: number;
  updatedAt?: string;
  /** Latest assistant turn already evaluated; one automatic attempt per response. */
  lastEvaluatedTurnIndex?: number;
  /** Durable queue task of the in-flight automatic compaction. */
  taskId?: string;
  consecutiveFailures?: number;
  /** Set while auto-compact waits for an explicit resume. */
  paused?: { reason: 'failures' | 'unsupported'; at: string };
  lastResult?: {
    outcome: AutoCompactOutcome;
    at: string;
    turnIndex?: number;
    tokensBefore?: number;
    tokensAfter?: number;
    tokenLimit?: number;
    error?: string;
  };
}

/** Body of `PUT /processes/:id/auto-compact`. */
export interface AutoCompactSettingsRequest {
  enabled: boolean;
  thresholdTokens: number;
}

/** Response from the auto-compact settings and resume endpoints. */
export interface AutoCompactSettingsResponse {
  autoCompact: ProcessAutoCompactState;
}

/** Maximum characters in a Sentinel chat's additional instructions. */
export const SENTINEL_ADDITIONAL_INSTRUCTIONS_MAX_CHARS = 10000;

/**
 * Per-conversation Sentinel additional instructions, persisted at
 * `AIProcess.metadata.additionalInstructions` and written only through
 * `PUT /processes/:id/additional-instructions`. Plain text, never copied to
 * other chats. Saved text applies when Sentinel context is next built (first
 * turn, fresh session or after a successful compaction).
 */
export interface ProcessAdditionalInstructions {
  text: string;
  updatedAt?: string;
}

/** Body of `PUT /processes/:id/additional-instructions`; blank text clears it. */
export interface AdditionalInstructionsRequest {
  text: string;
}

/** Response from the additional-instructions endpoints; cleared/missing → `text: ''`. */
export interface AdditionalInstructionsResponse {
  additionalInstructions: ProcessAdditionalInstructions;
}

/** Who last wrote a Chat Pad row. */
export type ChatPadEditor = 'ai' | 'user';

/** One key → value row on a chat's Chat Pad. */
export interface ChatPadRow {
  id: string;
  key: string;
  value: string;
  updatedAt: string;
  updatedBy: ChatPadEditor;
}

/** `GET`/`PUT /processes/:id/pad` response; an unset pad is `{ rows: [], note: '', revision: 0 }`. */
export interface ChatPad {
  rows: ChatPadRow[];
  note: string;
  revision: number;
}

/** A row in a user save; keep `id` for rows that already exist. */
export interface ChatPadRowInput {
  id?: string;
  key: string;
  value: string;
}

/**
 * Body of `PUT /processes/:id/pad`. A stale `expectedRevision` rejects with 409
 * `code: 'revision-conflict'` and the current pad in the error body.
 */
export interface ChatPadUpdateRequest {
  rows: ChatPadRowInput[];
  note: string;
  expectedRevision: number;
}

/** Payload of the process stream `pad-updated` event. */
export interface ChatPadUpdatedEvent extends ChatPad {
  editor: ChatPadEditor;
  /** Rows the write added or changed (empty for deletes and user saves). */
  changedRowIds: string[];
}

/**
 * Response from `POST /processes/:id/prewarm`.
 *
 * `warming` is `true` when the provider client was warmed (or was already
 * warm/warming); `false` when prewarm was a no-op — e.g. the provider cannot
 * stay warm (Claude) or a warm-start failed. `reason` is populated only when
 * `warming` is `false`. Prewarm is best-effort, so a `false` result is never an
 * error the caller must handle.
 */
export interface ProcessPrewarmResponse {
  warming: boolean;
  /** Conversation provider that was (or would have been) warmed. */
  provider: string;
  /** Why warming was skipped, when `warming` is `false`. */
  reason?: 'unsupported' | 'error';
}

export interface PromoteToRalphResult {
  promoted: true;
  /** Queue-prefixed ID of the promoted process (now grilling-phase). */
  processId: string;
  /** Newly minted Ralph session ID grouping the promoted process. */
  sessionId: string;
  /** Queue-prefixed ID of the enqueued synthesis follow-up turn. */
  synthesisTaskId: string;
}

export interface ProcessResumeCliResponse extends JsonObject {
  processId?: string;
  sessionId?: string;
  workingDirectory?: string;
  /** CLI tool the resume command targets: copilot | codex | claude. */
  provider?: string;
  launched?: boolean;
  terminal?: string;
  reason?: string;
  command?: string;
}

export interface ProcessOutputResponse {
  content: string;
  format: string;
}

export interface ProcessOutputQuery {
  workspace?: string;
  range?: string;
  offset?: number;
}

export interface AskUserResponseRequest {
  batchId: string;
  answers: Array<{
    questionId: string;
    answer?: string | string[] | boolean;
    skipped?: boolean;
    deferred?: boolean;
    /** `unavailable` (with `skipped: true`) only answers a `sensitive-input` question. */
    reason?: 'needs-context' | 'unavailable';
    note?: string;
    /**
     * The only answer a `sensitive-input` question takes. The dashboard runs
     * the sink itself and reports the outcome; the secret never reaches the server.
     */
    receipt?: { ok: true; count: number } | { ok: false; reason: 'invalid-input' | 'import-failed' };
  }>;
}

export interface AskUserResponseResponse {
  ok: boolean;
}

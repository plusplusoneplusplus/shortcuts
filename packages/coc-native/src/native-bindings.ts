/* eslint-disable */
/**
 * The addon's type surface, generated from the `#[napi]` items in
 * `rust/napi/src/` by `npm run build:native`. Do not edit.
 *
 * Committed on purpose: `npm run build` is plain `tsc`, so the TypeScript
 * build must not need a Rust toolchain. CI regenerates this and fails on a
 * diff, which is what keeps it honest.
 *
 * Declarations only — this emits no runtime code. Capability modules re-export
 * these under the package's own names; the real implementations come from the
 * binary the loader resolves.
 */

/** r" Well-known CoC error codes; the TypeScript constants are generated from this enum. */
export declare const enum ErrorCode {
  /** r" Operation was cancelled by user or system. */
  Cancelled = 'CANCELLED',
  /** r" Operation exceeded its timeout limit. */
  Timeout = 'TIMEOUT',
  /** r" All retry attempts have been exhausted. */
  RetryExhausted = 'RETRY_EXHAUSTED',
  /** r" AI invocation failed (SDK, CLI, or other backend). */
  AiInvocationFailed = 'AI_INVOCATION_FAILED',
  /** r" AI response could not be parsed. */
  AiResponseParseFailed = 'AI_RESPONSE_PARSE_FAILED',
  /** r" AI session pool exhausted. */
  AiPoolExhausted = 'AI_POOL_EXHAUSTED',
  /** r" Generic pipeline execution failure. */
  PipelineExecutionFailed = 'PIPELINE_EXECUTION_FAILED',
  /** r" Pipeline filter phase failed. */
  PipelineFilterFailed = 'PIPELINE_FILTER_FAILED',
  /** r" Pipeline input validation failed. */
  PipelineInputInvalid = 'PIPELINE_INPUT_INVALID',
  /** r" Pipeline configuration is invalid. */
  PipelineConfigInvalid = 'PIPELINE_CONFIG_INVALID',
  /** r" Split phase failed. */
  MapReduceSplitFailed = 'MAP_REDUCE_SPLIT_FAILED',
  /** r" Map phase failed for one or more items. */
  MapReduceMapFailed = 'MAP_REDUCE_MAP_FAILED',
  /** r" Reduce phase failed. */
  MapReduceReduceFailed = 'MAP_REDUCE_REDUCE_FAILED',
  /** r" Task exceeded its timeout. */
  QueueTaskTimeout = 'QUEUE_TASK_TIMEOUT',
  /** r" Task execution failed. */
  QueueTaskFailed = 'QUEUE_TASK_FAILED',
  /** r" Queue is not running. */
  QueueNotRunning = 'QUEUE_NOT_RUNNING',
  /** r" CSV parsing failed. */
  CsvParseError = 'CSV_PARSE_ERROR',
  /** r" Template rendering failed. */
  TemplateError = 'TEMPLATE_ERROR',
  /** r" Required template variable is missing. */
  MissingVariable = 'MISSING_VARIABLE',
  /** r" Prompt file resolution failed. */
  PromptResolutionFailed = 'PROMPT_RESOLUTION_FAILED',
  /** r" Skill resolution failed. */
  SkillResolutionFailed = 'SKILL_RESOLUTION_FAILED',
  /** r" Input generation failed. */
  InputGenerationFailed = 'INPUT_GENERATION_FAILED',
  /** r" File not found (wrapper for ENOENT). */
  FileNotFound = 'FILE_NOT_FOUND',
  /** r" Permission denied (wrapper for EACCES). */
  PermissionDenied = 'PERMISSION_DENIED',
  /** r" Generic file system error. */
  FileSystemError = 'FILE_SYSTEM_ERROR',
  /** r" Error code could not be determined. */
  Unknown = 'UNKNOWN',
}

/** r" DAG workflow error codes; the TypeScript constants are generated from this enum. */
export declare const enum WorkflowErrorCode {
  /** r" Workflow has no nodes defined. */
  WorkflowEmpty = 'WORKFLOW_EMPTY',
  /** r" A `from` reference points to a non-existent node ID. */
  UnknownNodeRef = 'UNKNOWN_NODE_REF',
  /** r" The DAG contains a cycle. */
  CycleDetected = 'CYCLE_DETECTED',
  /** r" An AI-capable node is missing a required prompt or promptFile. */
  MissingPrompt = 'MISSING_PROMPT',
  /** r" A filter node is missing a required rule. */
  MissingRule = 'MISSING_RULE',
  /** r" A reduce node is missing a required strategy. */
  MissingStrategy = 'MISSING_STRATEGY',
  /** r" A script node is missing a required `run` command. */
  MissingCommand = 'MISSING_COMMAND',
  /** r" A merge node has fewer than two entries in `from`. */
  MergeNeedsMultipleParents = 'MERGE_NEEDS_MULTIPLE_PARENTS',
  /** r" A script node produced output that could not be parsed. */
  ScriptInvalidOutput = 'SCRIPT_INVALID_OUTPUT',
  /** r" A script node exited with a non-zero exit code. */
  ScriptNonzeroExit = 'SCRIPT_NONZERO_EXIT',
}

/**
 * An Azure DevOps REST client with `azure-devops-node-api`'s request and
 * error semantics. Tokens are the caller's; only server location data is
 * cached.
 */
export declare class AdoRestClient {
  constructor(options: AdoRestClientOptions)
  /**
   * Call an SDK method (`git.getPullRequests`, `wit.updateWorkItem`, ...)
   * with named route and query parameters (`params`, JSON object text) and
   * an optional request body (JSON text).
   */
  request(method: string, params?: string | undefined | null, body?: string | undefined | null): Promise<AdoRestResult>
  /**
   * `WebApi._getResourceAreaUrl`: the URL the client for `areaId` (a
   * resource area GUID) talks to.
   */
  resourceAreaUrl(areaId: string): Promise<AdoResourceAreaResult>
}

/**
 * Claude Code's MCP OAuth tokens: the `mcpOAuth` map of its credentials
 * Keychain item (macOS) and `.credentials.json`.
 */
export declare class ClaudeMcpOAuthStore {
  constructor(options: ClaudeMcpOAuthStoreOptions, readSecret?: (service: string, account: string) => string | undefined | null)
  /** Where the tokens are, for display. */
  get location(): string
  /** Status for one server; stdio transports are `not-required`. */
  getAuthInfo(nowMs: number, serverUrl?: string | undefined | null, transport?: string | undefined | null, serverName?: string | undefined | null, headers?: Array<McpServerHeader> | undefined | null): McpOAuthAuthInfo
  /** A still-valid access token, never refreshed. */
  getAccessToken(nowMs: number, serverUrl: string, serverName?: string | undefined | null, headers?: Array<McpServerHeader> | undefined | null): string | null
  /** Delete the server's entries from the credentials file. */
  clear(serverUrl: string, serverName?: string | undefined | null): boolean
}

/**
 * Codex's MCP OAuth tokens: the `Codex MCP Credentials` keyring and
 * `$CODEX_HOME/.credentials.json`.
 */
export declare class CodexMcpOAuthStore {
  constructor(options: CodexMcpOAuthStoreOptions, readSecret?: (service: string, account: string) => string | undefined | null)
  get location(): string
  getAuthInfo(nowMs: number, serverUrl?: string | undefined | null, transport?: string | undefined | null, serverName?: string | undefined | null): McpOAuthAuthInfo
  getAccessToken(nowMs: number, serverUrl: string, serverName?: string | undefined | null): string | null
  clear(serverUrl: string, serverName?: string | undefined | null): boolean
}

/** One prepared completion: its checks passed (or `errorJson` says why not). */
export declare class CopilotHttpPrepared {
  /** The failure envelope, when a local check failed. */
  get errorJson(): string | null
  /**
   * Whether the inference request was sent (failures after it may have
   * been billed).
   */
  get dispatched(): boolean
}

/** Learned fixes on this machine, kept in one JSON file. */
export declare class DictationFixStore {
  constructor(file: string)
  /** Fixes made often enough to apply, longest heard phrase first. */
  active(): Array<VoiceLearnedFix>
  /**
   * Count the fixes between what was dictated and what was sent at `now`
   * (ms); returns them. Throws when the file cannot be written.
   */
  record(dictated: string, sent: string, now: number): Array<VoiceLearnedFix>
}

/** Cancels one `forgeGitExec` (its `AbortSignal`). */
export declare class ForgeGitCancellation {
  constructor()
  cancel(): void
}

/** forge's `GitOpsStore` over one data directory. */
export declare class ForgeGitOpsStore {
  /** Throws when `coc-server` owns the store. */
  constructor(dataDir: string, maxJobs: number)
  /**
   * Run one operation on its JSON input; resolves with
   * `{"result": ..., "warnings": [...]}` as JSON text.
   */
  call(op: string, inputJson: string): Promise<string>
}

/**
 * A GitHub REST client with Octokit's request and error semantics. Tokens
 * are the caller's; nothing is cached or persisted.
 */
export declare class GitHubRestClient {
  constructor(options: GitHubRestClientOptions)
  /**
   * The request Octokit would send for `route` (an Octokit method name such
   * as `pulls.list`, or `"METHOD /path/{var}"`) and `params` (JSON object
   * text), with the token redacted. Sends nothing.
   */
  prepare(route: string, params?: string | undefined | null): GitHubRestRequest
  /**
   * The request `octokit.graphql(query, options)` would send, with the
   * token redacted. Sends nothing.
   */
  prepareGraphql(query: string, options?: string | undefined | null): GitHubRestRequest
  /**
   * `octokit.graphql(query, options)`: `POST {baseUrl}/graphql` with
   * `{ query, variables }`. HTTP failures and GraphQL `errors` resolve with
   * `ok: false`; a forbidden variable name (`query`, `method`, `url`)
   * rejects with Octokit's message.
   */
  graphql(query: string, options?: string | undefined | null): Promise<GitHubGraphqlResult>
  /** Send one request. HTTP and network failures resolve with `ok: false`. */
  request(route: string, params?: string | undefined | null): Promise<GitHubRestResult>
}

/** A single-use, handle-bound patch request for host execution or external transport. */
export declare class GitPatchRequest {
  /** Execute a host patch with cancellation retained after worker submission. */
  revisionPatch(mode: string, base: string, head?: string | undefined | null, path?: string | undefined | null, context?: number | undefined | null, maxLines?: number | undefined | null, options?: GitExecOptions | undefined | null): Promise<PatchResult>
  workingTreePatch(scope: string, path?: string | undefined | null, context?: number | undefined | null, maxLines?: number | undefined | null, headings?: boolean | undefined | null): Promise<PatchResult>
  /** Validate an unsent continuation so external transport can stop revoked I/O. */
  checkActive(): void
  processWorkingTree(outputs: Array<string>, maxLines?: number | undefined | null, headings?: boolean | undefined | null): Promise<PatchResult>
  process(raw: string, maxLines?: number | undefined | null): Promise<PatchResult>
  cancel(): void
}

/**
 * Scoped Rust-owned patch snapshots keyed by object IDs or supplied bytes.
 * Work runs on workers; `dispose` rejects later calls.
 */
export declare class GitPatchStore {
  /** Fresh Git bytes fingerprint mutable index/disk state before retaining snapshots. */
  workingTreePatch(scope: string, path?: string | undefined | null, context?: number | undefined | null, maxLines?: number | undefined | null, headings?: boolean | undefined | null): Promise<PatchResult>
  /** Capture the generation before external I/O without blocking a worker. */
  beginTransport(): GitPatchRequest
  /** `mode` is `commit` or `show` (no head), or `range` or `comparison`. */
  revisionPatch(mode: string, base: string, head?: string | undefined | null, path?: string | undefined | null, context?: number | undefined | null, maxLines?: number | undefined | null, options?: GitExecOptions | undefined | null): Promise<PatchResult>
  /** Drop retained snapshots; pending computations cannot publish. */
  refresh(): void
  dispose(): void
}

export declare class McpOauthManager {
  constructor(ttlMs?: number | undefined | null, nowMs?: number | undefined | null)
  addPending(input: RegisterMcpOAuthInput, nowMs?: number | undefined | null): PendingMcpOAuth
  getPending(id: string, nowMs?: number | undefined | null): PendingMcpOAuth | null
  listPending(status?: string | undefined | null, processId?: string | undefined | null, workspaceId?: string | undefined | null, nowMs?: number | undefined | null): Array<PendingMcpOAuth>
  resolve(id: string, status: string, error?: string | undefined | null, nowMs?: number | undefined | null): PendingMcpOAuth | null
  remove(id: string): boolean
  clear(): void
  sweepExpired(nowMs?: number | undefined | null): void
}

/**
 * One turn on a fresh agent process: started by the constructor, which
 * opens the session; the agent is killed when the turn ends.
 */
export declare class NativeAcpTurn {
  /**
   * Start the agent and open the session. Outputs arrive in batches
   * through `onOutput`, which is held until the turn's last output.
   */
  constructor(options: AcpTurnOptions, onOutput: (arg: Array<AcpTurnOutput>) => void)
  /** Send the prompt, after `opened`. */
  prompt(text: string, attachments: Array<AcpAttachment>): void
  /**
   * Answer permission request `ask`: allowed or rejected, `lasting` for
   * the session or location; `cancel` answers it cancelled.
   */
  answer(ask: number, approved: boolean, lasting: boolean, cancel: boolean): void
  /** Ask the agent to stop (`session/cancel`) and kill it 5 s later. */
  cancel(): void
  /**
   * Kill the agent now; the turn ends `connection disposed` unless it
   * already ended.
   */
  dispose(): void
}

/**
 * One Autopilot request's progress: decides when nudged turns stopped
 * making progress.
 */
export declare class NativeAutopilotProgress {
  constructor()
  get continuations(): number
  /**
   * Feed one session event. `subAgent`: the event has a `parentToolCallId`;
   * `continuation`: `data.isAutopilotContinuation === true`; `toolRequests`:
   * `data.toolRequests` is a non-empty array. Returns the stop reason the
   * first time continuations must be switched off.
   */
  observe(eventType: string, subAgent: boolean, continuation: boolean, toolRequests: boolean): 'repeat-continuation' | 'text-only-continuation' | null
}

/** Browser commands sent to desktop windows: windows, turns, prompts, takeovers. */
export declare class NativeBrowserRelay {
  constructor()
  /** Runs one operation (`op` names it; see `browser::BrowserRelay::run`). */
  run(opJson: string): string
}

/** One running canvas extension. Dropping it kills the process. */
export declare class NativeCanvasExtensionHost {
  /** Starts the extension. Events do not keep Node running. */
  constructor(options: CanvasExtensionHostStart, onEvent: (arg: CanvasExtensionHostEvent) => void)
  /** Whether the extension still takes requests. */
  get running(): boolean
  /**
   * Ask the extension for `op` (`open`, `invoke`, `close`, `callTool`,
   * `runCommand` or `dispose`) with JSON `params`. The outcome is the
   * `reply` event for `id`.
   */
  request(id: number, op: string, params: string): void
  /** Give up on a `callTool` or `runCommand` request. */
  cancel(id: number): void
  /** Answer a `call` with JSON text, or with the `error` it failed with. */
  answer(id: number, result?: string | undefined | null, error?: string | undefined | null): void
  /**
   * One process output event of the owning conversation, as JSON text,
   * with the conversation snapshot the event needs.
   */
  output(event: string, snapshot?: string | undefined | null): void
  /** Revoke outstanding scripts and tool requests at once. */
  cancelScripts(): void
}

/** A staged and journalled candidate package. */
export declare class NativeCanvasPublication {
  /**
   * Recover the owner's packages, stage the candidate and journal it.
   * `args` is the tool's arguments as JSON text.
   */
  static begin(store: NativeCanvasStore, workspaceId: string, processId: string, cwd: string, roots: Array<string>, args: string): NativeCanvasPublication
  plan(): CanvasPublicationPlan
  /**
   * Save the opened instances (`titles` in plan order) and commit. The
   * published record comes first.
   */
  commit(titles: Array<string>): CanvasPublicationWrites
  /** Remove the candidate; the records returned now ask for a reload. */
  rollback(retired: boolean, active: boolean, refresh: boolean): CanvasPublicationWrites
}

/** The canvas and artifact record store over one data directory. */
export declare class NativeCanvasStore {
  constructor(dataDir: string)
  /** The new record as JSON text; `now` is `new Date().toISOString()`. */
  createCanvas(inputJson: string, now: string): string
  /** `{ ok, ... }` as JSON text; `now` is `new Date().toISOString()`. */
  updateCanvas(workspaceId: string, canvasId: string, inputJson: string, now: string): string
  /** A user's save as JSON text: `{ kind, ... }` (`CanvasSaveOutcome`). */
  saveCanvas(workspaceId: string, canvasId: string, inputJson: string, now: string): string
  /** Add a comment from `{ selectedText?, comment }`. */
  addComment(workspaceId: string, canvasId: string, bodyJson: string, now: string): AddCanvasCommentResult
  getCanvas(workspaceId: string, canvasId: string): string | null
  retireUnsupportedCanvas(workspaceId: string, canvasId: string): void
  listCanvases(workspaceId: string, processId?: string | undefined | null): string
  listArtifacts(workspaceId: string, processId?: string | undefined | null): string
  /** Artifact descriptors off the Node thread, without the legacy repairs. */
  listArtifactsAsync(workspaceId: string, processId?: string | undefined | null): Promise<string>
  findWorkspaceIds(canvasId: string): Array<string>
  moveProcessRecords(fromWorkspaceId: string, toWorkspaceId: string, processIds: Array<string>): number
  deleteCanvas(workspaceId: string, canvasId: string): void
  listVersions(workspaceId: string, canvasId: string): string
  getVersion(workspaceId: string, canvasId: string, revision: number): string | null
  readComments(workspaceId: string, canvasId: string): string | null
  /**
   * Under the record's lock: `change` gets the comments as JSON text and
   * answers the next ones as JSON text, or null for "no change".
   */
  updateComments(workspaceId: string, canvasId: string, change: (arg: string) => string | null): boolean
  /** True while this store is inside a record's critical section. */
  isHeld(workspaceId: string, canvasId: string): boolean
  /** Reports recorded since the last call, oldest first. */
  takeCorruptionReports(): Array<CanvasCorruptionReport>
}

/**
 * One `EventService.Watch` changes subscription's pending scopes, a pair per
 * topic (by index). Each signal merges in with the proved `merge_scope`: no
 * workspace or item is lost or repeated, and a signal that names none widens
 * the topic to "any" until it is taken.
 */
export declare class NativeChangeScopes {
  constructor(topics: number)
  /**
   * One signal of `topic`: its workspace (none = any) and the items it
   * names (none = none named). An unknown topic index is ignored.
   */
  record(topic: number, workspaceId?: string | undefined | null, ids?: Array<string> | undefined | null): void
  /** The topic's pending scope, cleared (empty for an unknown topic index). */
  take(topic: number): NativeChangeScope
}

/** The chats bound to commits, or to pull requests, one per key and scope. */
export declare class NativeChatBindings {
  constructor(database: NativeDatabaseHandle, boundTo: 'commit' | 'pullRequest')
  list(scope: string): Array<NativeChatBinding>
  listByTask(scope: string, taskId: string): Array<NativeChatBinding>
  get(scope: string, key: string): NativeChatBinding | null
  bind(scope: string, key: string, taskId: string, now: string): void
  unbind(scope: string, key: string): boolean
  rebind(scope: string, from: string, to: string): boolean
  migrate(scope: string, legacy: Array<string>): void
}

/** The chat folders, pinned and filed groups and pin order of each workspace. */
export declare class NativeChatLayout {
  constructor(database: NativeDatabaseHandle)
  folders(workspaceId: string): Array<ChatFolder>
  createFolder(workspaceId: string, id: string, name: string, color: string | undefined | null, now: string): ChatFolder
  updateFolder(workspaceId: string, id: string, name: string | undefined | null, color: string | undefined | null, sortIndex: number | undefined | null, now: string): ChatFolder
  deleteFolder(workspaceId: string, id: string): UnfiledChats
  groups(workspaceId: string): Array<ChatGroupState>
  pinGroup(workspaceId: string, groupType: string, groupId: string, pinned: boolean, now: number): ChatGroupState
  fileGroup(workspaceId: string, groupType: string, groupId: string, folderId: string | undefined | null, now: number): ChatGroupState
  setPinOrder(workspaceId: string, items: Array<PinOrderItem>, now: number): PinOrderResult
  fileChat(workspaceId: string, processId: string, folderId: string | undefined | null, now: string): void
  folderOf(workspaceId: string, processId: string): string | null
}

/** The Chat Pads of the chats in one data folder. */
export declare class NativeChatPads {
  constructor(database: NativeDatabaseHandle, dataDir: string)
  get(workspaceId: string, processId: string): string
  setValue(workspaceId: string, processId: string, key: string, value: string, editor: string): string
  /** `edit` is JSON: `{ rows, note, expectedRevision }`. */
  replace(workspaceId: string, processId: string, edit: string): string
  delete(workspaceId: string, processId: string): void
}

/** A live CLI child. Dropping it (or `dispose`) kills the whole process tree. */
export declare class NativeClaudeCli {
  /**
   * Start the CLI. Events arrive in batches through `onEvents`, which is
   * held until `closed`. Throws when the program can't start.
   */
  constructor(launch: ClaudeCliLaunch, onEvents: (arg: Array<ClaudeCliEvent>) => void)
  /** The child's process id. */
  get pid(): number
  /** Why the connection closed, once it has. */
  get closedReason(): string | null
  /**
   * Send a `control_request` with `subtype` and the fields of `params`
   * (a JSON object's text); its `response` event carries the returned id.
   * Throws when closed or `params` isn't JSON.
   */
  request(subtype: string, params?: string | undefined | null): number
  /** Write one message (JSON text, a `user` message for one) as a line. */
  send(message: string): void
  /** Answer a CLI `request` with `result` (a JSON object's text). */
  respond(requestId: string, result: string): void
  /** Answer a CLI `request` with an error. */
  respondError(requestId: string, message: string): void
  /**
   * Close the CLI's stdin (EOF) so it can finish and exit on its own; its
   * exit arrives as the `closed` event.
   */
  endInput(): void
  /**
   * Kill the CLI now. No event follows: the connection is closed with
   * `Claude Code process closed` and requests still waiting are the
   * caller's to fail.
   */
  dispose(): void
}

/**
 * Pending Claude forks under `<cocHome>/claude/forks`, transcripts under
 * `<claudeConfigDir>/projects`.
 */
export declare class NativeClaudeForkStore {
  constructor(cocHome: string, claudeConfigDir: string)
  /** The session's transcript in any project folder, or `null`. */
  transcriptPath(sessionId: string): Promise<string | null>
  /**
   * The fork still to be written for the session; a record whose
   * transcript now exists is removed.
   */
  pending(sessionId: string): Promise<ClaudePendingFork | null>
  /** How a run on the session resumes it. */
  resumeOptions(sessionId: string): Promise<ClaudeResumeOptions>
  /**
   * Record a fork of the session (all of it, or up to `resumeSessionAt`)
   * and return the new id.
   */
  fork(sessionId: string, resumeSessionAt?: string | undefined | null): Promise<string>
  /** Plan a rewind that drops `eventId` (a user message) and what follows. */
  planRewind(sessionId: string, eventId: string): Promise<ClaudeRewindPlan>
  /** Store a fork under a new session id and return that id. */
  record(fork: ClaudePendingFork): Promise<string>
}

/**
 * When a query's run ends: a `result` with the session idle
 * (`coc_native_core::claude::run`). The caller runs the one timer.
 */
export declare class NativeClaudeRun {
  /** `bidirectional`: the CLI may call back (permission prompts, hooks). */
  constructor(bidirectional: boolean)
  get ended(): boolean
  /** A user message was written; the caller clears the timer. */
  input(): void
  /** The timer fired. */
  expire(): void
  /** One message line the CLI wrote. */
  message(line: string): ClaudeRunStep
  /**
   * The error the query ends with when the CLI exits for `reason`;
   * `null` for a clean exit.
   */
  exitError(reason: string): string | null
}

/** One Claude turn (one prompt plus the steers sent into it). */
export declare class NativeClaudeTurn {
  /**
   * `promptUuid`: the uuid sent with the prompt. `sessionId`: the id the
   * turn starts on. `live`: the turn runs on a live session that stays
   * open after it.
   */
  constructor(promptUuid: string, sessionId: string, live: boolean)
  /** The reply so far. */
  get response(): string
  get hasChunks(): boolean
  /** Tool calls started this turn. */
  get startedToolCount(): number
  /** Tool calls started and not answered yet. */
  get activeToolCount(): number
  get backgroundTaskCount(): number
  /** The CLI took the prompt. */
  get accepted(): boolean
  /** The prompt's transcript uuid: the turn's rewind anchor. */
  get userMessageEventId(): string | null
  /** The session id the turn runs on now. */
  get sessionId(): string
  /** The turn's `TokenUsage` as JSON text, once known. */
  get tokenUsage(): string | null
  /**
   * First half of a frame (JSON text): prompt delivery, session id, tool
   * inventory.
   */
  push(frameJson: string): Array<ClaudeTurnOutput>
  /** Second half of the frame given to `push`. */
  process(): Array<ClaudeTurnOutput>
  /** May a steer join this turn now? */
  steerAllowed(): boolean
  /** A steer went into the turn's input. */
  steerPushed(): Array<ClaudeTurnOutput>
  /** The post-drain quiet window ended. */
  postDrainFired(): Array<ClaudeTurnOutput>
  /**
   * The user stopped a finished reply's background tasks; `null` when
   * there is nothing to stop.
   */
  stopBackgroundTasks(): Array<ClaudeTurnOutput> | null
  /** The turn is over: its background tasks are dropped. */
  teardown(): Array<ClaudeTurnOutput>
  /** Fold a `get_context_usage` reply (JSON text) into the turn's usage. */
  addContextUsage(contextJson: string): void
}

export declare class NativeCocToolBridge {
  /**
   * `heartbeatMs`: SSE keep-alive interval while a tool call is pending
   * (default 15 s).
   */
  constructor(heartbeatMs?: number | undefined | null)
  /** Number of registered runtimes. */
  get activeCount(): number
  /** `http://127.0.0.1:<port>` while the server is listening. */
  get endpoint(): string | null
  /** Register a turn's tool runtime, starting the server if needed. */
  register(host: (request: string) => Promise<string>): Promise<NativeCocToolBridgeRegistration>
  /**
   * Remove a registration; the last one stops the server. False when the
   * token was not registered.
   */
  unregister(token: string): boolean
  /** Drop every registration and stop the server. */
  closeAll(): void
}

/** A Codex client on one `codex app-server` process. */
export declare class NativeCodexClient {
  /** With `idleClose`, the process stops whenever no turn runs. */
  constructor(idleClose: boolean)
  /**
   * Start the process now. Rejects with the reason it could not
   * start or `Codex app-server client is closed`.
   */
  connect(spawn: CodexAppServerConnectionOptions): Promise<void>
  /**
   * The `config` (JSON object text, e.g. `mcp_servers`) new and resumed
   * threads load with; a change restarts a process that loaded threads.
   */
  setThreadConfig(configJson?: string | undefined | null): void
  /**
   * Skill folders (one subfolder per skill) Codex offers besides its own;
   * a change restarts a process that loaded threads.
   */
  setSkillRoots(roots: Array<string>): void
  /**
   * Run a turn on `threadId` (`null` starts a thread). `inputJson` is the
   * SDK-style input as JSON text. Returns the turn's handle for `cancel`.
   */
  runTurn(spawn: CodexAppServerConnectionOptions, threadId: string | undefined | null, options: CodexClientThreadOptions, inputJson: string, onOutput: (arg: Array<CodexClientTurnOutput>) => void): number
  /** Abort a turn: interrupt it once it runs; it ends `Request aborted`. */
  cancel(turn: number): void
  /** Answer an `approval` output: run the command (`allow`) or decline it. */
  answerApproval(turn: number, approval: number, allow: boolean): void
  /** Whether a turn of `threadId` is running. */
  hasActiveTurn(threadId: string): boolean
  /**
   * Steer the running turn of `threadId`; `false` when no turn is live or
   * Codex refused.
   */
  steer(threadId: string, inputJson: string): Promise<boolean>
  /**
   * Stop the process; running turns end `Codex app-server closed`, later
   * work `Codex app-server client is closed`.
   */
  close(): void
}

/**
 * One turn's auto-compactions (`coc_native_core::codex::compaction_watch`).
 * Calls must not overlap.
 */
export declare class NativeCodexCompactionWatch {
  constructor()
  /**
   * Note where the rollout ends before the turn starts. A resumed thread
   * without one is not watched.
   */
  begin(rolloutPath: string | undefined | null, resumed: boolean): Promise<void>
  /** Whether the next `scan` needs the rollout's path. */
  get needsRollout(): boolean
  /**
   * Compactions written since the last scan. One without `tokensAfter` may
   * come again, with it, from a later scan.
   */
  scan(rolloutPath?: string | undefined | null): Promise<CodexRolloutCompaction[]>
}

/** One Codex turn as the service reads it. */
export declare class NativeCodexExecTurn {
  /**
   * `contextWindow`: the model's known context window, or nothing to
   * leave the context meter unset.
   */
  constructor(contextWindow?: number | undefined | null)
  /** The reply so far. */
  get response(): string
  /** Tool calls started and not finished yet. */
  get activeToolCount(): number
  /** The turn's `TokenUsage` as JSON text, once any request reported it. */
  get tokenUsage(): string | null
  /**
   * The turn's `ToolCall` records as a JSON array (`startTime` and
   * `endTime` in epoch ms).
   */
  get toolCalls(): string
  /** One exec-style event (JSON text); `nowMs` stamps tool-call records. */
  push(eventJson: string, nowMs: number): Array<CodexExecOutput>
  /** The diff-enriched parameters (JSON object) an `enrich` output asked for. */
  enriched(parametersJson: string, nowMs: number): Array<CodexExecOutput>
  /** The stream ended. */
  finish(): Array<CodexExecOutput>
}

/**
 * Unified diffs for the files one Codex turn changes. Outside a repository
 * and after a failure there are none; nothing here rejects.
 */
export declare class NativeCodexFileDiffs {
  constructor(workingDirectory?: string | undefined | null)
  /** Note the files that are dirty before the turn. Call once, first. */
  start(): Promise<void>
  /** What changed in `paths` since they were last seen, or `null`. */
  diff(paths: Array<string>): Promise<string | null>
}

/** Deadline bookkeeping for one health wait. */
export declare class NativeConnectorHealthWait {
  constructor(label: string, timeoutMs: number, requestTimeoutMs: number, now: number)
  /** The next request's time budget; absent once the deadline has passed. */
  nextAttempt(now: number): number | null
  recordError(message: string): void
  shouldPollAgain(now: number): boolean
  timeoutMessage(): string
  cancelledMessage(): string
}

/** A live CLI child. Dropping it (or `dispose`) kills the whole process tree. */
export declare class NativeCopilotCli {
  /**
   * Start the CLI. Events arrive in batches through `onEvents`, which is
   * held until `closed`. Throws when the program can't start.
   */
  constructor(launch: CopilotCliLaunch, onEvents: (arg: Array<CopilotCliEvent>) => void)
  /** The child's process id. */
  get pid(): number
  /** Why the connection closed, once it has. */
  get closedReason(): string | null
  /**
   * Send a request (`params` as JSON text); its `response` event carries
   * the returned id. Throws when closed or `params` isn't JSON.
   */
  request(method: string, params?: string | undefined | null): number
  /** Send a notification. */
  notify(method: string, params?: string | undefined | null): void
  /** Answer a CLI `request` with `result` (JSON text). */
  respond(requestId: string, result: string): void
  /** Answer a CLI `request` with an error. */
  respondError(requestId: string, code: number, message: string): void
  /**
   * Close the CLI's stdin (EOF) so it can exit on its own; its exit
   * arrives as the `closed` event. Requests sent afterwards never reach it.
   */
  endInput(): void
  /**
   * Kill the CLI now. No event follows: the connection is closed with
   * `Copilot CLI connection closed` and requests still waiting are the
   * caller's to fail.
   */
  dispose(): void
}

/**
 * The sessions of one `session-state` folder. A session's files are read
 * again only when they change.
 */
export declare class NativeCopilotCliSessions {
  constructor(sessionStateDir: string)
  /** One page of a repo's sessions, newest activity first. */
  list(query: CopilotCliSessionQuery): Promise<CopilotCliSessionPage>
  /**
   * A session as a new idle chat (process JSON with ISO dates), or `null`
   * when it has no readable history.
   */
  importChat(sessionId: string, chat: CopilotCliNewChat): Promise<string | null>
}

/** A direct Copilot HTTP client with its catalog cache. */
export declare class NativeCopilotHttp {
  /**
   * `trusted`: the embedder's own endpoint policy approved `endpoint`.
   * `bindingsJson`: a JSON object of model bindings replacing the defaults.
   */
  constructor(endpoint: string | undefined | null, trusted: boolean, bindingsJson?: string | undefined | null)
  /** The endpoint origin, or why the endpoint is not allowed. */
  checkEndpoint(): string
  /** The validated binding for `model`, as JSON. */
  checkBinding(modelJson: string): string
  checkCredentialHost(host: string): string
  /**
   * Run every local check for `inputJson` (`keys` are the caller's
   * `Object.keys(input)`).
   */
  prepare(inputJson: string, keys: Array<string>): CopilotHttpPrepared
  /**
   * Send a prepared completion with `credentialJson`
   * (`{token, host, login, source}`). Resolves an envelope; a cancelled
   * call resolves `{"ok":true,"value":null}`.
   */
  complete(prepared: CopilotHttpPrepared, credentialJson: string, cancel?: ProviderCancel | undefined | null): Promise<string>
  /** Stop catalog fetches and forget every cached catalog. */
  cleanup(): void
}

/** Default models the account lost, for one runner. */
export declare class NativeCopilotModelFallback {
  constructor()
  /** Start this turn on Auto (a default model already known to be gone). */
  startOnAuto(model: string | undefined | null, modelIsDefault: boolean): boolean
  /** The turn failed with `error`: run it again on Auto, remembering the model. */
  retryOnAuto(model: string | undefined | null, modelIsDefault: boolean, effectiveModel: string | undefined | null, error: string): boolean
}

/** One Copilot run (one `session.send` plus the steers sent into it). */
export declare class NativeCopilotTurn {
  /**
   * `streams`: the caller streams reply text, so a message that arrived
   * without deltas is streamed whole.
   */
  constructor(streams: boolean)
  /**
   * `Streaming` until the first settle or failure, then `Settled` or
   * `Cancelled`.
   */
  get state(): 'Streaming' | 'Settled' | 'Cancelled'
  /** A provider-run compaction is in flight. */
  get compactionPending(): boolean
  /** Background tasks started and `session.idle` has not arrived since. */
  get waitingForBackgroundTasks(): boolean
  /** `assistant.turn_end` events seen so far. */
  get turnCount(): number
  /**
   * One session event as JSON text. `now` is `Date.now()`, used only to
   * name a compaction that carries no id.
   */
  push(eventJson: string, now: number): Array<CopilotTurnOutput>
  /** About to send a steer: false once the run stopped streaming. */
  steerStarted(): boolean
  /** The steer's send failed. */
  steerFailed(): Array<CopilotTurnOutput>
  /** The turn-end grace timer fired. */
  graceFired(): Array<CopilotTurnOutput>
  /** The run failed outside the event stream (send error, timeout). */
  fail(message: string): Array<CopilotTurnOutput>
}

/**
 * The cron store over one shared `NativeDatabaseHandle`. Creating it
 * creates the `crons` table, its indexes and the `workspace_id` column.
 */
export declare class NativeCronStoreHandle {
  constructor(database: NativeDatabaseHandle)
  /** Insert a cron; an active one past the server-wide limit (50) throws. */
  insert(cron: NativeCronEntry): void
  update(cron: NativeCronEntry): void
  getById(id: string): NativeCronEntry | null
  getByProcess(processId: string): Array<NativeCronEntry>
  getByWorkspace(workspaceId: string): Array<NativeCronEntry>
  getActive(): Array<NativeCronEntry>
  getAll(): Array<NativeCronEntry>
}

/** Read-only questions to an open dashboard. */
export declare class NativeDashboardRelay {
  constructor()
  /** Runs one operation (`op` names it; see `dashboard::DashboardRelay::run`). */
  run(opJson: string): string
}

export declare class NativeDatabaseHandle {
  constructor(path: string, options?: NativeDatabaseOptions | undefined | null)
  exec(sql: string): void
  pragma(sql: string): Array<Record<string, number | string | Buffer | null>>
  prepare(sql: string): NativeStatementHandle
  close(): void
  transaction(callback: () => unknown): unknown
  searchConversations(query: string, filter?: NativeConversationSearchFilter | undefined | null): Promise<NativeConversationSearchPage>
  getConversationTurns(processId: string): Promise<Array<Record<string, number | string | Buffer | null>>>
  getConversationTurnsJson(processId: string): Promise<string>
  getTokenUsageTurns(processIds?: Array<string> | undefined | null): Promise<Array<Record<string, number | string | Buffer | null>>>
  getAllProcesses(filter?: NativeProcessReadFilter | undefined | null): Promise<Array<NativeProcessWithTurns>>
  getAllProcessesJson(filter?: NativeProcessReadFilter | undefined | null): Promise<string>
  upsertStreamingTurn(processId: string, content: string, streaming: boolean, timeline: string, timestamp: string): Promise<void>
}

export declare class NativeDevTunnelConnectorCore {
  constructor()
  /** Creates an idle entry for an unknown id; throws once disposed. */
  state(tunnelId: string): DevTunnelConnectionState
  peekState(tunnelId: string): DevTunnelConnectionState | null
  states(): Array<DevTunnelConnectionState>
  connect(tunnelId: string, hasPending: boolean): DevTunnelStep
  disconnect(tunnelId: string, now: number): DevTunnelOutcome
  dispose(now: number): Array<ConnectorEffect>
  beginAttempt(tunnelId: string, now: number): void
  portList(tunnelId: string, generation: number, stdout: string, stderr: string): DevTunnelPortList
  spawnFailed(tunnelId: string, token: number): void
  child(tunnelId: string): number | null
  childOutput(tunnelId: string, token: number, chunk: string, hostPort: number): void
  forward(tunnelId: string, token?: number | undefined | null): DevTunnelForward
  isCurrent(tunnelId: string, generation: number): boolean
  attemptSucceeded(tunnelId: string, generation: number, localPort: number, publicUrl: string | undefined | null, now: number): DevTunnelOutcome
  attemptFailed(tunnelId: string, generation: number, failure: DevTunnelFailure, now: number): DevTunnelOutcome
  timerDue(tunnelId: string, token: number, generation: number, hasPending: boolean): string
  childExit(tunnelId: string, token: number, code: number | undefined | null, signal: string | undefined | null, now: number): Array<ConnectorEffect>
  childError(tunnelId: string, token: number, message: string, now: number): Array<ConnectorEffect>
}

/** A running `devtunnel host` child. */
export declare class NativeDevTunnelHost {
  /**
   * Spawn `cliPath args…`. Output and the exit (last, once) arrive through
   * `onEvent`. Throws when the program cannot be started.
   */
  constructor(cliPath: string, args: Array<string>, onEvent: (arg: DevTunnelHostEvent) => void)
  get pid(): number
  /** Kill the whole process tree. Best-effort; a no-op after the exit. */
  kill(): void
}

/**
 * Host lifecycle owner. All I/O effects and their completions are generation
 * scoped; stopped or replaced hosts cannot publish late results.
 */
export declare class NativeDevTunnelHostManager {
  constructor(options: DevTunnelHostManagerOptions)
  get generation(): number
  get state(): DevTunnelHostState
  dispatch(input: DevTunnelHostInput): DevTunnelHostTransition
}

/** Reconnect episode and liveness state for one managed host. */
export declare class NativeDevTunnelHostRecovery {
  constructor()
  endEpisode(): void
  reset(): void
  nudge(): void
  attemptFailed(notifyOnNewEpisode: boolean): boolean
  disconnected(): boolean
  nextDelay(random: number): DevTunnelReconnectDelay
  probeResult(hosts?: number | undefined | null): boolean
}

/** One collection of the `documents` table; creating it creates the table. */
export declare class NativeDocumentsHandle {
  constructor(database: NativeDatabaseHandle, collection: string)
  /** The record's JSON text. */
  get(workspaceId: string, id: string): string | null
  /** The record's JSON text, from the cached listing. */
  getCached(workspaceId: string, id: string): string | null
  /** The workspace's records as one JSON array, ordered by id. */
  list(workspaceId: string): string
  /** `list`, from memory while nothing in this process wrote the table. */
  listCached(workspaceId: string): string
  listIds(workspaceId: string): Array<string>
  listWorkspaceIds(): Array<string>
  put(workspaceId: string, id: string, json: string, nowMs: number): void
  /** Whether a record was removed. */
  delete(workspaceId: string, id: string): boolean
  /** Delete every workspace's records last written before `cutoffMs`. */
  deleteOlderThan(cutoffMs: number): number
}

/** The dream lists over one shared `NativeDatabaseHandle`. */
export declare class NativeDreamStoreHandle {
  /** Creates the `documents` table when it is missing. */
  constructor(database: NativeDatabaseHandle)
  /**
   * Pins `Date.now()` and the id suffixes of the next operations (golden
   * replays); `null` returns to the wall clock.
   */
  setClockForTesting(nowMs?: number | undefined | null, suffixes?: Array<string> | undefined | null): void
  /**
   * One dream run (see `core::dreams::run::run`) on a worker thread, as an
   * envelope of the queue task's result, or `{ thrown }` with the number of
   * the error `ask` answered. `ask` gets `{ kind, value }` JSON text and
   * answers `{ ok }` or `{ thrown, message, processId? }`.
   */
  run(jobJson: string, ask: (request: string) => Promise<string>): Promise<string>
  /**
   * The JSON of one operation's arguments, answered as an envelope.
   * `op` is the TypeScript method name; `args` its arguments as a JSON
   * array.
   */
  callJson(op: string, argsJson: string): string
}

/** A rolling count of fires per schedule. */
export declare class NativeFireRateLimiter {
  constructor(limit: number, windowMs: number)
  /** Counts a fire if the key is under its limit; false refuses it. */
  tryAcquire(key: string, now: number): boolean
  forget(key: string): void
}

/**
 * Every language server on this machine and the sockets attached to them.
 * Dropping it kills what still runs; the `dispose` call stops it properly.
 */
export declare class NativeLanguageServerHost {
  /**
   * `resolveBundled` is asked once per package CoC ships for its path.
   * Events do not keep Node running.
   */
  constructor(options: LanguageServerHostOptions, resolveBundled: (arg: string) => string | null, onEvent: (arg: LanguageServerHostEvent) => void)
  /** A socket connected to a known workspace. */
  clientOpen(client: string, workspaceId: string, workspaceRoot: string, editingSessionId: string): void
  /**
   * A message arrived on a socket. The limits are the live bounds on
   * sessions, across workspaces and in one.
   */
  clientText(client: string, text: string, maxSessions: number, maxSessionsPerWorkspace: number): void
  /** A socket is gone. */
  clientClosed(client: string): void
  /**
   * Ask the host something; the answer is the `reply` event for `call`:
   * `states` and `retry` (`workspaceId`, `sessionId`), `configChanged` and
   * `disposeWorkspace` (`workspaceId`), or `dispose`.
   */
  call(call: number, op: string, workspaceId?: string | undefined | null, sessionId?: string | undefined | null): void
}

/** One result per config file path, kept until invalidated. */
export declare class NativeMcpConfigCache {
  constructor()
  /** The cached result for `path`, or a fresh read (then cached). */
  load(path: string, kind: 'global' | 'workspace', forceReload: boolean): McpConfigFileLoad
  /** The cached result, without reading. */
  cached(path: string): McpConfigFileLoad | null
  invalidate(path: string): void
  clear(): void
}

/**
 * Note chat bindings over one shared `NativeDatabaseHandle`. Synchronous on
 * the writer connection, so calls join an enclosing transaction.
 */
export declare class NativeNoteChatBindingsHandle {
  constructor(database: NativeDatabaseHandle)
  list(workspaceId: string): Array<NativeNoteChatBinding>
  get(workspaceId: string, notePath: string): NativeNoteChatBinding | null
  bind(workspaceId: string, notePath: string, taskId: string, now: string): void
  unbind(workspaceId: string, notePath: string): boolean
  unbindTask(workspaceId: string, taskId: string): number
  renamePath(workspaceId: string, from: string, to: string): number
  renameFolder(workspaceId: string, from: string, to: string): number
  deleteFolder(workspaceId: string, folder: string): number
}

/**
 * Which notes roots have a search index, and when each refreshes. Methods
 * that close scopes return their ids.
 */
export declare class NativeNoteSearchScopes {
  constructor()
  /**
   * The scope to search, created when the root has none. Throws when the
   * root cannot be searched.
   */
  open(scope: NoteSearchScope): NoteSearchOpened
  has(workspaceId: string, rootId: string): boolean
  isOpen(scope: number): boolean
  close(scope: number): void
  /**
   * Drop one root and refuse it until it is reconciled or its workspace
   * is activated again.
   */
  evictRoot(workspaceId: string, rootId: string): Array<number>
  /** Drop a workspace and refuse it until it is activated again. */
  evictWorkspace(workspaceId: string): Array<number>
  activateWorkspace(workspaceId: string): void
  /**
   * Allow these roots and evict the workspace's others. `configuredOnly`
   * leaves the default root and task-derived roots alone.
   */
  reconcileRoots(workspaceId: string, rootIds: Array<string>, configuredOnly: boolean): Array<number>
  dispose(): Array<number>
  /** Files changed under the scope's root; the refresh to start, if any. */
  changed(scope: number, paths: Array<string>, rescan: boolean): NoteSearchRefresh | null
  /** The scope's refresh ended; the next one to start, if any. */
  refreshed(scope: number, failed: boolean): NoteSearchRefresh | null
}

/** This server's end of the event channel. */
export declare class NativePeerChannel {
  /**
   * Open the channel's store at `path` (`null` keeps it in memory) and
   * start it. `onEvent` gets every received event; `onGivenUp` gets
   * events this server stopped trying to deliver.
   */
  constructor(path: string | undefined | null, identity: string, onEvent: (arg: NativePeerInbound) => void, onGivenUp: (arg: Array<NativeDeadPeerEvent>) => void)
  /**
   * Answer received event `token`: handled with an optional `result`, or
   * failed with `error` (it is sent again later).
   */
  complete(token: number, result?: string | undefined | null, error?: string | undefined | null): void
  /**
   * Queue an event for `peer`; returns its id. Sending again with the same
   * `id` is the same event.
   */
  send(peer: string, eventType: string, payloadJson: string, coalesceKey?: string | undefined | null, id?: string | undefined | null): Promise<string>
  /**
   * Send one event straight to a dialed peer and resolve with its
   * handler's result (`null` when it gave none).
   */
  request(peer: string, eventType: string, payloadJson: string, timeoutMs: number): Promise<string | null>
  /** The peers this server can dial. */
  setPeers(peers: Array<NativePeer>): void
  /**
   * Share the file at `path` with `peer` as data of `dataType`; returns
   * its id. The file is copied first.
   */
  share(peer: string, path: string, dataType: string, metaJson: string): Promise<string>
  /**
   * `PeerService.Fetch`: a piece of data shared with `peer`; `null` when
   * this server no longer has it.
   */
  fetchChunk(peer: string, id: string, offset: number): Promise<Buffer | null>
  /** `PeerService.Put`: write a piece of data `from` shares here. */
  putChunk(from: string, id: string, offset: number, chunk: Buffer): Promise<NativePeerPut>
  /** This open database's epoch. */
  get epoch(): string
  /** Whether this server can dial `peer`. */
  dials(peer: string): boolean
  /**
   * Whether the stream `peer` holds here carries this server's events (not
   * while this server delivers them itself).
   */
  streamCarriesEvents(peer: string): boolean
  /**
   * Handle `sender`'s event (from Deliver or as the answer path of a
   * request): run once, one at a time per sender; a repeat resolves with
   * the first run's result. Rejects when it was not handled.
   */
  receive(sender: string, event: NativePeerEvent): Promise<string | null>
  /** Events queued for `peer` after `afterSeq` of `epoch`, oldest first. */
  pending(peer: string, afterSeq: number, epoch: string, limit: number): Promise<Array<NativePeerEvent>>
  /**
   * Refuses (with why) a call named for another identity; an empty `to`
   * (an older sender) is accepted.
   */
  addressed(to: string): void
  ack(peer: string, upToSeq: number): Promise<void>
  /** Events given up on, newest first. */
  dead(limit: number): Promise<Array<NativeDeadPeerEvent>>
  /** Give up on expired events now. */
  expire(): Promise<Array<NativeDeadPeerEvent>>
  status(): Array<NativePeerLink>
  close(): Promise<void>
}

/** One connection's batches of images waiting for instructions. */
export declare class NativePendingImages {
  constructor()
  /**
   * `batch` is the batch the images join; without one the message is a
   * duplicate.
   */
  add(context: NativePendingImageContext, target: NativePendingImageTarget, messageId: string, images: number, now: number): NativePendingImageOutcome
  /** `count` is 1 when the sender has a batch. */
  has(context: NativePendingImageContext): NativePendingImageOutcome
  count(context: NativePendingImageContext, target: NativePendingImageTarget, now: number): NativePendingImageOutcome
  take(context: NativePendingImageContext, target: NativePendingImageTarget, now: number): NativePendingImageOutcome
  discard(context: NativePendingImageContext): NativePendingImageOutcome
  discardConversation(platform: string, conversationId: string, threadId?: string | undefined | null): NativePendingImageOutcome
  dispose(): void
}

export declare class NativePluginStore {
  /** `root` is `<dataDir>/plugins`. */
  constructor(root: string)
  /**
   * Run one operation with its arguments as JSON text; answers
   * `{ ok } | { error }` JSON text. Changes run one at a time, in the order
   * they were asked for.
   */
  run(op: string, argsJson: string, cwd: string, home: string, nowMs: number, tokenFor: (remoteUrl: string) => Promise<string>, fetch?: ((request: string) => Promise<NativePluginHttpAnswer>) | undefined | null): Promise<string>
}

/**
 * The PR auto-repair ledger (`pr_auto_repair_armed`) over one shared
 * `NativeDatabaseHandle`: which (origin, PR, task) a project thread's PR
 * monitor was auto-armed for.
 */
export declare class NativePrAutoRepairLedgerHandle {
  /** Opens the ledger, creating its table when missing. */
  constructor(database: NativeDatabaseHandle)
  has(originId: string, prId: string, taskId: string): boolean
  /** Record an auto-arm; an existing row is kept. */
  record(originId: string, prId: string, taskId: string, armedAt: string): void
}

/** The process store's queries over one shared `NativeDatabaseHandle`. */
export declare class NativeProcessStoreHandle {
  constructor(database: NativeDatabaseHandle)
  /** Insert a process and its turns in one transaction. */
  insertProcess(process: Record<string, number | string | Buffer | null>, turns: Array<Record<string, number | string | Buffer | null>>): void
  getProcessRow(id: string): Record<string, number | string | Buffer | null> | null
  getProcess(id: string): NativeProcessRecord | null
  getProcessBySdkSessionId(sdkSessionId: string): NativeProcessRecord | null
  getTurnRows(processId: string): Array<Record<string, number | string | Buffer | null>>
  getSdkSessionIds(workspaceId: string): Array<string>
  getPendingAskUserCounts(processIds: Array<string>): Array<NativePendingAskUserCount>
  getProcessHistory(id: string, workspaceId: string | undefined | null, limit: number, beforeTurnIndex?: number | undefined | null, light?: boolean | undefined | null): NativeProcessHistoryPage | null
  /** * `getProcessHistory` on a libuv worker, so a long chat's page read never
   * holds the Node thread (GetChat, ListMessages).
   */
  getProcessHistoryAsync(id: string, workspaceId: string | undefined | null, limit: number, beforeTurnIndex?: number | undefined | null, light?: boolean | undefined | null): Promise<NativeProcessHistoryPage | null>
  /** `getProcess` (header and every turn) on a libuv worker.  */
  getProcessAsync(id: string): Promise<NativeProcessRecord | null>
  countProcesses(filter?: NativeProcessReadFilter | undefined | null): number
  getProcessIds(filter?: NativeProcessReadFilter | undefined | null): Array<string>
  /** Deletes some of the matching processes; call it until it returns 0. */
  clearProcesses(filter?: NativeProcessReadFilter | undefined | null): number
  /** Deletes a batch and returns the ids of the removed processes. */
  clearProcessesWithIds(filter?: NativeProcessReadFilter | undefined | null): Array<string>
  deleteProcess(id: string): number
  /**
   * Assign `columns[i] = values[i]`; `syncSessionId` also moves the active
   * provider binding's `sessionId`. Unknown columns are rejected.
   */
  updateProcess(id: string, columns: string[], values: Array<number | string | Buffer | null>, syncSessionId?: string | null): number
  setProcessPinned(id: string, pinnedAt?: string | undefined | null): number
  setPinOrder(workspaceId: string, entries: Array<NativePinOrderEntry>): Array<string>
  setProcessesArchived(ids: Array<string>, archived: boolean): number
  setTurnDeleted(processId: string, turnIndex: number, deletedAt?: string | undefined | null): number
  hardDeleteTurn(processId: string, turnIndex: number): number
  setTurnPinned(processId: string, turnIndex: number, pinnedAt?: string | undefined | null): number
  setTurnArchived(processId: string, turnIndex: number, archived: boolean): number
  getPinnedTurnRows(processId: string): Array<Record<string, number | string | Buffer | null>>
  updateTurnContent(processId: string, turnIndex: number, content: string): number
  /** `field` is `sdk_event_id`, `repo_group_context` or `chat_mode_context`. */
  updateUserTurnField(processId: string, turnIndex: number, field: string, value: string): number
  copyTurns(targetId: string, sourceId: string, upToTurnIndex?: number | undefined | null): number
  getSeenMap(workspaceId: string): Array<NativeSeenEntry>
  markSeen(entries: Array<NativeSeenEntry>): void
  getUnseenCount(workspaceId: string): number
  /**
   * The index for a turn about to be appended; `filterStreaming` first
   * drops live streaming placeholders and reuses the assistant one's index.
   */
  claimTurnIndex(processId: string, filterStreaming: boolean): number
  insertTurns(turns: Array<Record<string, number | string | Buffer | null>>): void
  /** Stamp `last_event_at`; `preview` also replaces `last_message_preview`. */
  touchProcess(processId: string, lastEventAt: string, preview?: string | undefined | null): number
  /** Hard-delete turns from `fromTurnIndex` on; returns them in order. */
  truncateTurns(processId: string, fromTurnIndex: number): Array<Record<string, number | string | Buffer | null>>
  registerWorkspace(workspace: Record<string, number | string | Buffer | null>): void
  getWorkspaceRows(): Array<Record<string, number | string | Buffer | null>>
  getWorkspaceRow(id: string): Record<string, number | string | Buffer | null> | null
  removeWorkspace(id: string): number
  clearWorkspaces(): number
  /** Assign `columns[i] = values[i]`; unknown columns (and `id`) are rejected. */
  updateWorkspace(id: string, columns: string[], values: Array<number | string | Buffer | null>): number
  /**
   * Re-key every reference to a workspace; false (nothing changed) for an
   * unknown old id or a taken new one.
   */
  renameWorkspaceId(oldId: string, newId: string): boolean
  storageCounts(): NativeStorageCounts
  /**
   * `likePattern` is escaped with `\`; candidates must be longer than
   * `minLength` characters.
   */
  bestPromptCompletion(likePattern: string, minLength: number): NativePromptCompletion | null
  promptAutocompleteRows(query: NativePromptAutocompleteQuery): NativePromptAutocompleteRows
  recentUserPrompts(workspaceId: string, limit: number): Array<string>
  /** `id`, `status`, `error`, `owner` and `mode`. */
  getProcessOwnerRow(id: string): Record<string, number | string | Buffer | null> | null
  hasRelayRequestAdmission(processId: string, relayRequestId: string): boolean
  hasRelayReceiptTurn(processId: string, relayRequestId: string): boolean
  getRelayRequestProjection(processId: string, relayRequestId: string): NativeRelayProjection
  /** * Pack up to `batchSize` finished turns after row id `afterId` that were
   * stored before tool args and results were stored once per turn. One
   * write transaction; `scanned` 0 means nothing is left.
   */
  compactTurnToolOutput(afterId: number, batchSize: number): NativeCompactionBatch
  /** Drop the fields the final turn holds from up to `batchSize` stored results after `afterRowId`.  */
  compactProcessResults(afterRowId: number, batchSize: number): NativeCompactionBatch
  /** The process and every turn, as `AIProcess` JSON, on a libuv worker.  */
  getProcessJsonAsync(id: string): Promise<string | null>
  /** The process without turns; `info` leaves out the full prompt and results.  */
  getProcessHeadJson(id: string, info: boolean): string | null
  getProcessBySdkSessionIdJson(sdkSessionId: string): string | null
  /** `{ process, turns, hasMore, totalTurns, historyRevision }` on a libuv worker.  */
  getProcessHistoryJsonAsync(id: string, workspaceId: string | undefined | null, limit: number, beforeTurnIndex?: number | undefined | null, light?: boolean | undefined | null): Promise<string | null>
  getTurnsJson(processId: string): string
  getPinnedTurnsJson(processId: string): string
  /** A process's turns on a read connection.  */
  getConversationTurnsJsonAsync(processId: string): Promise<string>
  /**
   * Rewind: hard-delete the turns at or after `fromTurnIndex` and restamp
   * the process from the rest. `{ removed, allTurns }`, or null when missing.
   */
  truncateConversationJson(processId: string, fromTurnIndex: number): string | null
  /** Buffer a message (JSON); the process's pending messages, or null when missing. */
  appendPendingMessageJson(processId: string, messageJson: string): string | null
  /** Drop a buffered message; the process's pending messages, or null when missing. */
  removePendingMessageJson(processId: string, messageId: string): string | null
  /**
   * `{ entries, total }`, reply previews included. `lastOutput` holds the
   * ISO time each streaming chat last produced output.
   */
  getProcessSummariesJson(filter: NativeProcessReadFilter | undefined | null, lastOutput: Record<string, string>): Promise<string>
  listRecentProcessesJson(filter?: NativeRecentProcessFilter | undefined | null): Promise<string>
  getPinnedProcessesJson(workspaceId: string): string
  /** A workspace's chat heads as JSON rows; every status when `statuses` is empty. */
  processHeadsJson(workspaceId: string, statuses: Array<string>): string
  nextTurnIndex(processId: string): number
  /** `getAllProcesses` on a read connection, as an `AIProcess[]` JSON.  */
  getAllProcessesJsonAsync(filter: NativeProcessReadFilter | undefined | null, withoutToolCalls: boolean): Promise<string>
  /** Insert `JSON.stringify(process)` (without turns) and `JSON.stringify(turns)`.  */
  insertProcessJson(process: string, turns: string): void
  insertTurnJson(processId: string, turn: string): void
  /** * Apply `JSON.stringify(updates)`; `keys` is `Object.keys(updates)`.
   * With `madeFrom`, the metadata (JSON) that new `metadata` was made from,
   * only the fields that differ between the two are written. False when
   * there was nothing to write.
   */
  updateProcessJson(id: string, updates: string, keys: Array<string>, madeFrom?: string | undefined | null): boolean
  getWorkspacesJson(): string
  registerWorkspaceJson(workspace: string): void
  /** Apply a workspace update; the workspace afterwards, or null when missing.  */
  updateWorkspaceJson(id: string, updates: string, keys: Array<string>): string | null
  /** * Create or update the process's live assistant turn on a libuv worker;
   * `timeline` is `JSON.stringify` of its domain timeline items.
   */
  upsertStreamingTurnJson(processId: string, content: string, streaming: boolean, timeline: string, timestamp: string): Promise<void>
  /** Copy a process as a finished chat stamped `now`; the copy with its turns.  */
  forkProcessJson(sourceId: string, newId: string, upToTurnIndex: number | undefined | null, options: NativeForkOptions, now: string): string
  /** Clear a conversation; false for a missing process.  */
  resetConversation(id: string, start?: NativeResetStart | undefined | null): boolean
  /** Rebuild previews that start with an injected block; how many were repaired.  */
  repairInjectedPromptPreviews(): number
  /** The completion suffix for a typed prefix, or null.  */
  promptCompletion(prefix: string, minPrefixLen: number): NativePromptCompletion | null
  /** forge's `PromptAutocompleteContext` as JSON.  */
  promptAutocompleteContextJson(prefix: string, options?: NativeAutocompleteOptions | undefined | null): string
}

/** One request's aggregated chat list (see `feed::ChatFeed`). */
export declare class NativeProjectChatFeed {
  constructor(workspaceIds: Array<string>, queryJson: string)
  isSelected(source: number): boolean
  fail(source: number): void
  addQueue(source: number, queueJson: string): void
  addChats(source: number, headsJson: string): string
  addActive(source: number, chatsJson: string): void
  /** `hits`: the ids whose messages match, when there is a search. */
  finish(source: number, hits?: Array<string> | undefined | null): void
  /**
   * The page, or `{"error": "stale" | "invalid"}` for a cursor that is not
   * this list's.
   */
  page(): string
  /** The workspace each chat is listed from; null when it is not listed. */
  ownersOf(idsJson: string): string
  /**
   * Unread finished chats of a source. `heads_json` when they were not
   * added.
   */
  unread(source: number, seenJson: string, headsJson?: string | undefined | null): number
  counts(unread?: number | undefined | null): string
}

/** What a project reads and moves in the process database. */
export declare class NativeProjectChats {
  constructor(database: NativeDatabaseHandle)
  /**
   * `[chat id, snippet]` of each chat of the workspace whose messages hold
   * every word of `query`.
   */
  search(workspaceId: string, query: string): Array<Array<string>>
  /** `[chat id, folder id, folder name]` of each chat in a shown folder. */
  folders(workspaceId: string): Array<Array<string>>
  /** The tasks bound to a pull request of any repo, with how many. */
  pullRequestCounts(taskIds: Array<string>): Array<TaskPullRequests>
  /**
   * Moves idle chats between repos and the projects that own them (see
   * `chats::ProjectChats::reconcile`); answers the moves made.
   */
  reconcile(owners: Array<Array<string>>, registered: Array<string>, padsCollection: string): string
}

/** What each chat looked like last (see `notifications::Notifier`). */
export declare class NativeProjectNotifier {
  constructor()
  /** Notes a chat's state; answers what changed since the last one. */
  changed(id: string, status: string, asks: number, openDecisionIds: Array<string>): ProjectChatChange | null
  /** The same for a thread's chat on another server, named by `key`. */
  remoteChanged(key: string, status: string, endTime: string, asks: number, openDecisions: number): ProjectChatChange | null
}

/**
 * Review progress and "Recently opened" records in the `documents` table.
 * Every call is synchronous on the writer connection.
 */
export declare class NativePrReviewStateHandle {
  /** Opens the collections, creating the `documents` table when missing. */
  constructor(database: NativeDatabaseHandle)
  /** The record's JSON text (the empty record's when the head moved). */
  readReviewProgress(workspaceId: string, repoId: string, prId: string, headSha: string, scope?: string | NativePrStorageScope | undefined | null): string
  /** Store a PR's progress; answers the stored record's JSON text. */
  writeReviewProgress(workspaceId: string, repoId: string, prId: string, record: NativeReviewProgressWrite, updatedAt: string | undefined | null, nowMs: number, scope?: string | NativePrStorageScope | undefined | null): string
  /** The scope's newest entries as a JSON array text. */
  listRecentOpened(workspaceId: string, repoId: string, scope?: string | NativePrStorageScope | undefined | null): string
  /** Record a PR (newest first, capped); answers the list as JSON text. */
  recordRecentOpened(workspaceId: string, repoId: string, entry: NativeRecentOpenedWrite, openedAt: string | undefined | null, nowMs: number, scope?: string | NativePrStorageScope | undefined | null): string
  /** Remove a PR's entry; answers the list as JSON text. */
  removeRecentOpened(workspaceId: string, repoId: string, number: number, scope?: string | NativePrStorageScope | undefined | null): string
}

export declare class NativePty {
  /**
   * Spawn `options.file` on a new PTY. Throws when the PTY cannot be
   * opened or the program cannot be started.
   */
  constructor(options: NativePtySpawnOptions, onEvent: (arg: NativePtyEvent) => void)
  get pid(): number
  /** Queue UTF-8 input for the child; dropped once it has exited. */
  write(data: string): void
  resize(cols: number, rows: number): void
  /**
   * Signal the child (`SIGHUP` by default) on Unix; terminate it on
   * Windows, where `signal` is ignored. A no-op after the exit.
   */
  kill(signal?: number | undefined | null): void
}

/** One forge `QueueExecutor`'s concurrency slots and cancel marks. */
export declare class NativeQueueExecutorStateHandle {
  /** Throws the message the executor's constructor threw. */
  constructor(options: QueueExecutorConcurrencyOptions)
  maxConcurrency(): number | null
  sharedConcurrency(): number | null
  exclusiveConcurrency(): number | null
  setMaxConcurrency(n?: number | undefined | null): void
  setSharedConcurrency(n?: number | undefined | null): void
  setExclusiveConcurrency(n?: number | undefined | null): void
  /** A token for the slot taken, or nothing when none is free. */
  tryAcquire(exclusive: boolean): number | null
  release(token: number): void
  counts(): QueueExecutorSlotCounts
  /** `keepRunning` is `config.cancelRunning === false`. */
  requestCancel(taskId: string, status: string | undefined | null, keepRunning: boolean): boolean
  isCancelled(taskId: string): boolean
  forgetCancelled(taskId: string): boolean
  clearCancelled(): void
}

/** The queue persistence state of one shared `NativeDatabaseHandle`. */
export declare class NativeQueuePersistenceHandle {
  /** Creates `queue_repo_paths` when missing. */
  constructor(database: NativeDatabaseHandle)
  repoPathChanged(repoId: string, rootPath: string): void
  handleChange(repoId: string, rootPath: string, eventJson: string, snapshot: NativeQueueChangeSnapshot): void
  loadRepoPaths(): Array<NativeQueueRepoPath>
  repoControlPlans(now: number): Array<NativeQueueRepoControlRestore>
  queuedGroups(): Array<NativeQueueRestoreGroup>
  runningGroups(): Array<NativeQueueRestoreGroup>
  planRunningRestore(taskJson: string, repoId: string, policy: string, retained: boolean | undefined | null, now: number): NativeQueueRunningRestore
  terminalWorkspaces(): Array<string>
  /** Workspaces left out of `retained` keep all their terminal rows. */
  cleanTerminalTasks(retained: Array<NativeQueueRetainedTasks>): number
}

/** The queue store's queries over one shared `NativeDatabaseHandle`. */
export declare class NativeQueueStoreHandle {
  constructor(database: NativeDatabaseHandle)
  /** Insert or replace a task, from `JSON.stringify` of a `QueuedTask`. */
  upsertQueueTaskJson(taskJson: string, queuePosition?: number | undefined | null): void
  /**
   * Insert or replace a task or pause marker, from `JSON.stringify` of a
   * `QueueItem`; `repoId` stands in for a marker without one.
   */
  upsertQueueItemJson(itemJson: string, repoId: string, queuePosition?: number | undefined | null): void
  removeQueueTask(id: string): number
  /** Remove a chat's finished tasks; how many there were. */
  removeFinishedTasksOf(processId: string): number
  /** `QueuedTask[]` as JSON, in queue order (no pause markers). */
  getQueueTasksJson(repoId?: string | undefined | null, statuses?: Array<string> | undefined | null): string
  /** `QueueItem[]` (tasks and pause markers) as JSON, in queue order. */
  getQueueItemsJson(repoId?: string | undefined | null, statuses?: Array<string> | undefined | null): string
  clearQueueTasks(repoId?: string | undefined | null): number
  /** A repo's `QueueRepoState` as JSON, or `null` when it has none. */
  getQueueRepoStateJson(repoId: string): string | null
  /** Every repo's state as JSON `[repoId, QueueRepoState]` pairs. */
  getAllQueueRepoStatesJson(): string
  /** `pauseReason` is JSON. */
  setQueueRepoState(repoId: string, isPaused: boolean, pauseReason?: string | undefined | null): void
  setQueueControlState(repoId: string, state: NativeQueueControlState): void
  /** `gate` is JSON; `null` clears it. */
  setRepoGateState(repoId: string, gate?: string | undefined | null): void
  removeQueueRepoState(repoId: string): number
}

/**
 * What is known about each remote server's connection (see
 * `runtime::RemoteServerRuntime`).
 */
export declare class NativeRemoteServerRuntime {
  constructor()
  /**
   * A server's runtime, from its record and its connector's state (`null`
   * when it never connected).
   */
  runtime(serverJson: string, stateJson: string): string
  /** Starts a probe and answers its number; probes before it are revoked. */
  beginProbe(id: string): number
  isCurrent(id: string, probe: number): boolean
  /** Ends the current probe, keeping its health record when there is one. */
  endProbe(id: string, healthJson?: string | undefined | null): void
  /** Whether listing should probe this server now. */
  claimListedProbe(id: string, now: number, freshMs: number): boolean
  listedProbeDone(id: string): void
  /** Notes a probe through a Dev Tunnel; true when it should be reconnected. */
  tunnelProbed(tunnelId: string, healthy: boolean, connected: boolean): boolean
  /** Forgets a server that was changed or removed. */
  forget(id: string): void
}

/** The saved remote servers. */
export declare class NativeRemoteServerStore {
  constructor(database: NativeDatabaseHandle)
  /** Every saved server, oldest first. */
  list(): string
  create(inputJson: string, id: string, now: number): string
  /** The checked fields of a new server, without saving it. */
  validateCreate(inputJson: string): string
  update(id: string, patchJson: string, now: number): string
  /**
   * Keeps the identity seen through an SSH server's own forward; answers
   * whether anything was written.
   */
  rememberIdentity(serverJson: string, identity: string, now: number): boolean
  /**
   * Keeps the identity a server last answered with; answers whether
   * anything was written.
   */
  rememberKnownIdentity(serverJson: string, identity: string, now: number): boolean
  /** Removes a server; answers its record, or `null`. */
  remove(id: string): string | null
  /**
   * Fills in missing SSH identities from stored thread results; answers
   * whether anything was written.
   */
  recoverIdentities(now: number): boolean
}

/**
 * The repo-event poller's cursors, receipts, skips and item chats in the
 * shared `documents` table. Every write takes the caller's `now` (ms).
 */
export declare class NativeRepoEventStoreHandle {
  /** Creates the `documents` table when it is missing. */
  constructor(database: NativeDatabaseHandle)
  /** The cursor's JSON text, or `null`. */
  getCursor(workspaceId: string, key: string): string | null
  putCursor(workspaceId: string, key: string, cursorJson: string, nowMs: number): void
  retainCursors(workspaceId: string, keep: Array<string>): void
  hasReceipt(workspaceId: string, scheduleId: string, dedupeKey: string): boolean
  putReceipt(workspaceId: string, scheduleId: string, dedupeKey: string, nowMs: number): void
  /** The record's `processId` as JSON text, or `null`. */
  getItemChat(workspaceId: string, scheduleId: string, itemKey: string): string | null
  putItemChat(workspaceId: string, scheduleId: string, itemKey: string, processId: string, nowMs: number): void
  addSkip(workspaceId: string, scheduleId: string, skipJson: string, nowMs: number): void
  /** The schedule's skips as a JSON array, newest first. */
  listSkips(workspaceId: string, scheduleId: string): string
  removeSchedule(workspaceId: string, scheduleId: string): void
  prune(nowMs: number): void
}

/**
 * What the repo-event poller remembers between passes: when each schedule's
 * triggers were first seen, and the loop guards.
 */
export declare class NativeRepoEventWatch {
  constructor()
  /** Starts a pass: which workspaces to poll and which were dropped (JSON). */
  begin(schedulesJson: string, now: number): string
  /** Fire, skip or ignore one event for one schedule (JSON); null ignores. */
  deliver(repoId: string, scheduleJson: string, eventJson: string, hasReceipt: boolean, now: number): string | null
  /** A fire finished (`cooldown`) or never started. */
  release(guard: string, cooldown: boolean, now: number): void
}

/**
 * One router's repo id <-> path registry. `win32` picks Node's path
 * flavour and `cwd` is `process.cwd()` at the call.
 */
export declare class NativeRepoIdPathsHandle {
  constructor()
  pathFor(repoId: string): string | null
  idAt(win32: boolean, cwd: string, rootPath: string): string | null
  idFor(win32: boolean, cwd: string, rootPath: string): string
  plannedMove(win32: boolean, cwd: string, repoId: string, rootPath: string): QueueRepoMove | null
  register(win32: boolean, cwd: string, repoId: string, rootPath: string): QueueRepoMove | null
  clear(): void
}

/**
 * One forge `RepoQueueRegistry`'s repository keys. `cwd` is Node's
 * `process.cwd()` at the call.
 */
export declare class NativeRepoQueueKeysHandle {
  constructor()
  getOrInsert(cwd: string, repoPath: string): QueueRegistryAdmission
  find(cwd: string, repoPath: string): QueueRegistryKey | null
  /** Nothing when nothing moved; throws when the new path has a queue. */
  relocate(cwd: string, previous: string, next: string): QueueRegistryRelocation | null
  remove(cwd: string, repoPath: string): QueueRegistryKey | null
  entries(): Array<QueueRegistryKey>
  clear(): Array<QueueRegistryKey>
}

/**
 * The sandbox manager (`core::sandboxes::engine`) over a host function it
 * keeps; one per data folder.
 */
export declare class NativeSandboxEngine {
  constructor(dataDir: string, host: (request: string) => Promise<string>)
  /** Run one operation; answers `{ ok? }` or `{ error: { message, status? } }`. */
  call(op: string, argsJson: string): Promise<string>
}

/**
 * Schedule run history over one shared `NativeDatabaseHandle`, trimmed to
 * `maxRuns` (default 100) per repository.
 */
export declare class NativeScheduleRunStoreHandle {
  constructor(database: NativeDatabaseHandle, maxRuns?: number | undefined | null)
  upsert(run: NativeScheduleRun): void
  /** Every run grouped by repository and schedule, newest first. */
  loadAll(): Array<NativeScheduleRunGroup>
  /** Drop a repository's oldest finished runs past the limit. */
  trim(repoId: string): void
}

/** The side notes of one chat. Notes cross as JSON text. */
export declare class NativeSideNotes {
  constructor(dataDir: string, workspaceId: string, processId: string)
  list(): Promise<string>
  add(noteJson: string, id: string, now: string): Promise<string>
  /** The note with the new turn, or `null` when it is gone or full. */
  appendTurn(id: string, turnJson: string): Promise<string>
  delete(id: string): Promise<boolean>
}

export declare class NativeSshConnectorCore {
  constructor(options: SshConnectorCoreOptions)
  state(serverId: string): SshConnectionState | null
  states(): Array<SshConnectionState>
  configuredState(server: SshServerRef): SshConnectionState
  /** Throws the disposed error text. */
  connect(server: SshServerRef, hasPending: boolean, now: number): SshStep
  reconnect(server: SshServerRef, now: number): SshStep
  disconnect(serverId: string, now: number): SshOutcome
  dispose(now: number): Array<ConnectorEffect>
  beginAttempt(serverId: string, background: boolean, now: number): SshAttempt
  spawnFailed(serverId: string, token: number): void
  childStderr(serverId: string, token: number, chunk: string): void
  childExit(serverId: string, token: number, code: number | undefined | null, signal: string | undefined | null, now: number): Array<ConnectorEffect>
  childError(serverId: string, token: number, message: string, code: string | undefined | null, now: number): Array<ConnectorEffect>
  attemptSucceeded(serverId: string, generation: number, now: number): SshOutcome
  attemptFailed(serverId: string, generation: number, message: string, permanent: boolean, now: number): SshOutcome
  scheduleRetry(serverId: string, random: number, now: number): Array<ConnectorEffect>
  forwardUnhealthy(serverId: string, generation: number, message: string, now: number): SshOutcome
  retryDue(serverId: string, token: number, generation: number, hasPending: boolean): boolean
}

/** Reads the `ssh -v` output of one tunnel child. */
export declare class NativeSshOutput {
  constructor(localPort: number)
  /** Returns the finished lines that are not debug output. */
  push(chunk: string): string
  /** The child ended: reads a last line without a newline. */
  end(): string
  confirmed(): boolean
  failed(): boolean
  timeoutMessage(label: string): string | null
}

export declare class NativeStatementHandle {
  allWithStats(values?: Array<number | string | Buffer | null>, names?: string[]): NativeSqliteReadStats
  run(values?: Array<number | string | Buffer | null>, names?: string[]): NativeRunResult
  get(values?: Array<number | string | Buffer | null>, names?: string[]): Record<string, number | string | Buffer | null> | null
  all(values?: Array<number | string | Buffer | null>, names?: string[]): Array<Record<string, number | string | Buffer | null>>
  iterate(values?: Array<number | string | Buffer | null>, names?: string[]): Array<Record<string, number | string | Buffer | null>>
}

/**
 * Task file comments, or diff comments, over one shared
 * `NativeDatabaseHandle`. Synchronous on the writer connection, so calls
 * join an enclosing transaction. The key is the task path or the diff key.
 */
export declare class NativeStoredCommentsHandle {
  constructor(database: NativeDatabaseHandle, diff: boolean)
  /** Every comment on a target. */
  read(workspaceId: string, key: string): string
  /** Replace every comment on a target. */
  write(workspaceId: string, key: string, commentsJson: string): void
  /** Add a comment; a diff comment goes to the diff its `context` names. */
  add(workspaceId: string, key: string, fieldsJson: string, id: string, now: string): string
  /**
   * Create a comment from a request body: `{ comment, key }` or
   * `{ error, status? }`.
   */
  create(workspaceId: string, key: string | undefined | null, bodyJson: string, id: string, now: string): string
  /** Merge fields into a comment; `null` when it is gone. */
  update(workspaceId: string, key: string, id: string, updatesJson: string, now: string): string | null
  /**
   * Apply one edit to one comment, as one step. `mutation_json` is what
   * `mutate_comments_json` takes; returns `{ comment?, reply? }` or
   * `{ error, status }`.
   */
  mutate(workspaceId: string, key: string, id: string, mutationJson: string, now: string): string
  /**
   * Every comment on a task file whose text is now `content`, those whose
   * text moved stored where it is now.
   */
  relocated(workspaceId: string, key: string, content: string): string
  /** Every comment in the workspace, narrowed to a diff range. */
  listAll(workspaceId: string, oldRef?: string | undefined | null, newRef?: string | undefined | null): string
  /** Comments per task path or diff key; only diffs take the filters. */
  counts(workspaceId: string, oldRef?: string | undefined | null, newRef?: string | undefined | null, statuses?: Array<string> | undefined | null): string
  /** Comments per commit hash (the diff's `newRef`). */
  totals(workspaceId: string, hashes: Array<string>, statuses?: Array<string> | undefined | null): string
  /** What "Resolve with AI" sends: `{ run, total }` or `{ error, status? }`. */
  prepareResolve(workspaceId: string, key: string | undefined | null, absolutePath: string | undefined | null, bodyJson: string): string
}

/** The task-group store's queries over one shared `NativeDatabaseHandle`. */
export declare class NativeTaskGroupStoreHandle {
  constructor(database: NativeDatabaseHandle)
  /**
   * Insert a group or update it from `JSON.stringify` of a record, keeping
   * `created_at` and, where the new value is absent, its title, origin
   * process and extra. Returns the stored summary as JSON.
   */
  upsertGroupJson(recordJson: string): string | null
  /**
   * Merge `JSON.stringify` of a partial update over a stored group;
   * returns the updated summary as JSON, or `null` when it does not exist.
   */
  updateGroupJson(workspaceId: string, groupId: string, updatesJson: string): string | null
  /** A group with its children as JSON, or `null`. */
  getGroupJson(workspaceId: string, groupId: string): string | null
  /** A group's child links as a JSON array. */
  getChildrenJson(workspaceId: string, groupId: string): string
  /**
   * The oldest group with this id in any workspace, optionally of one
   * type, as a JSON record without children.
   */
  findGroupAnywhereJson(groupId: string, groupType?: string | undefined | null): string | null
  /**
   * A workspace's matching groups with children, most recently updated
   * first, as a JSON array.
   */
  listGroupsJson(workspaceId: string, filter?: NativeTaskGroupFilter | undefined | null): string
  /** Record or refresh a child link (one transaction). */
  linkChild(workspaceId: string, groupId: string, link: NativeTaskGroupChildLink): void
  unlinkChild(workspaceId: string, groupId: string, processId: string): number
  /**
   * `{ groupId, link }` as JSON for the group a process most recently
   * joined, optionally of one type, or `null`.
   */
  findMembershipJson(workspaceId: string, processId: string, groupType?: string | undefined | null): string | null
  /** Oldest link first, so the last entry for a process is its latest. */
  listMemberships(workspaceId: string, groupType?: string | undefined | null): Array<NativeTaskGroupMembership>
  removeGroup(workspaceId: string, groupId: string): boolean
}

/**
 * The scheduling state of one task queue: pauses, cooldowns, drain mode,
 * paused repositories and their pause reasons, busy conversations,
 * repository gates, the queue order and running set, and the history.
 * Task objects stay with the manager.
 */
export declare class NativeTaskQueueStateHandle {
  constructor()
  /** Everything the state holds. */
  snapshot(): QueueStateSnapshot
  /**
   * Replace the scheduling state with `snapshot`; the gates and the order
   * stay.
   */
  restore(snapshot: QueueStateSnapshot): void
  /**
   * Back to a fresh queue's state, gates, order and history included;
   * the history's cap and the pause reasons stay.
   */
  reset(): void
  /** Pause the queue, until `until` when finite. Whether anything changed. */
  pause(until?: number | undefined | null): boolean
  resume(): boolean
  isPaused(): boolean
  pausedUntil(): number | null
  /**
   * Pause autopilot work, until `until` when finite. Whether anything
   * changed.
   */
  pauseAutopilot(until?: number | undefined | null): boolean
  resumeAutopilot(): boolean
  isAutopilotPaused(): boolean
  autopilotPausedUntil(): number | null
  /** Whether a timed queue or autopilot pause is in force. */
  hasTimedPause(): boolean
  /**
   * Set the scope's cooldown, or turn it off with `null`. The range is the
   * caller's to check. Whether the setting changed.
   */
  setTaskDelayMinutes(scopeName: string, minutes?: number | undefined | null): boolean
  taskDelayMinutes(scopeName: string): number | null
  /**
   * Whether a cooldown is set and a task has ended since: only then can
   * the scope hold anything back.
   */
  taskDelayArmed(scopeName: string): boolean
  /** A task ended at `now`; `exclusive` also starts the autopilot clock. */
  recordTaskEnd(now: number, exclusive: boolean): void
  /** Whether drain mode was entered (it was off). */
  enterDrainMode(): boolean
  /** Whether drain mode was left (it was on). */
  exitDrainMode(): boolean
  isDraining(): boolean
  /**
   * Whether the repository was newly paused; only then is `reason` (JSON)
   * recorded.
   */
  pauseRepo(repoId: string, reason?: string | undefined | null): boolean
  /** Whether the repository was paused; only then is its reason dropped. */
  resumeRepo(repoId: string): boolean
  isRepoPaused(repoId: string): boolean
  /** In pause order. */
  pausedRepos(): Array<string>
  /** Why the repository was paused (JSON), or `null`. */
  pauseReason(repoId: string): string | null
  /** Every pause reason, in `Map` order. */
  pauseReasons(): Array<QueuePauseReason>
  /** A task of conversation `processId` started running. */
  taskStarted(processId: string): void
  /** A task of conversation `processId` stopped running. */
  taskEnded(processId: string): void
  /** An execution of `taskId` owns conversation `processId` until it settles. */
  beginExecution(taskId: string, processId: string): void
  endExecution(taskId: string): void
  /** A copy of the repository's gate, or `null`. */
  repoGate(repoId: string): RepoGateRecord | null
  hasRepoGate(repoId: string): boolean
  /** Every gate, in activation order. */
  repoGates(): Array<RepoGateEntry>
  /**
   * Put a persisted gate in place; a repository that has one keeps its
   * position.
   */
  restoreRepoGate(repoId: string, gate: RepoGateRecord): void
  /**
   * Gate the repository for `chainId`, unless it has a gate or an id is
   * empty. The new gate, or `null`.
   */
  activateRepoGate(repoId: string, chainId: string, implementTaskId: string): RepoGateRecord | null
  /**
   * Merge `update` into the gate when it is `chainId`'s and, given
   * `implementTaskId`, that task's. The merged gate, or `null` when none
   * matched.
   */
  updateRepoGate(repoId: string, chainId: string, implementTaskId: string | undefined | null, update: RepoGateUpdateRecord): RepoGateRecord | null
  /**
   * Remove the repository's gate if `chainId` (when given) is its chain.
   * The released gate, or `null`.
   */
  releaseRepoGate(repoId: string, chainId?: string | undefined | null): RepoGateRecord | null
  /** Every queued item's key, in order. */
  queuedKeys(): Array<number>
  /** Queued items, pause markers included. */
  queuedLength(): number
  /** Queued tasks, pause markers excluded. */
  queuedTaskCount(): number
  /** The first queued item with `id`; `kind` is `task`, `marker` or `any`. */
  findQueued(id: string, kind: string): QueueOrderSlot | null
  /** Append an item; its key. */
  pushQueued(item: QueueSchedulerEntry, status?: string | undefined | null): number
  /**
   * Insert a task where the scheduler puts it: admission routing
   * (`route`) or priority order alone. Its key.
   */
  insertQueued(item: QueueSchedulerEntry, status: string | undefined | null, route: boolean): number
  /** Insert an item at `index`, clamped to the end; its key. */
  insertQueuedAt(index: number, item: QueueSchedulerEntry, status?: string | undefined | null): number
  /** Whether the item with `key` was queued and is now removed. */
  removeQueued(key: number): boolean
  /**
   * Move the item at `from` to `to`, clamped to the end. Whether `from`
   * was in range.
   */
  moveQueued(from: number, to: number): boolean
  /**
   * The first queued task with `id` swaps with the item before it. Its
   * key, when it moved.
   */
  moveQueuedUp(id: string): number | null
  /**
   * The first queued task with `id` swaps with the item after it. Its
   * key, when it moved.
   */
  moveQueuedDown(id: string): number | null
  /** The first queued task with `id` goes to the head. */
  moveQueuedToTop(id: string): QueueOrderTopMove | null
  /**
   * The first queued task with `id` goes to `target`, clamped to the
   * queue (`NaN` is the head, a fraction truncates).
   */
  moveQueuedToPosition(id: string, target: number): QueueOrderMove | null
  /**
   * Insert an item at `index`, clamped to the queue as `Math.max(0,
   * Math.min(index, length))` and truncated (`NaN` is the head); its key.
   */
  insertQueuedClamped(index: number, item: QueueSchedulerEntry, status?: string | undefined | null): number
  /** The 1-based place of the first queued item with `id`, or -1. */
  queuedPosition(id: string): number
  /**
   * Why `enqueue` may not admit a task (draining, or `max_queue_size`
   * queued tasks when it is positive), as the message it throws.
   */
  checkAdmission(maxQueueSize: number): string | null
  /**
   * Replace the fields and status of the item with `key`, which keeps its
   * place. Whether it was queued.
   */
  syncQueued(key: number, item: QueueSchedulerEntry, status?: string | undefined | null): boolean
  /** Empty the queue; the keys it held, in order. */
  clearQueued(): Array<number>
  /** Every queued task loses its admission. */
  clearQueuedAdmissions(): void
  /** The queued items in order, with keys and statuses. */
  queuedItems(): Array<QueueOrderItem>
  /** Set a running task by id; one that runs already is replaced in place. */
  setRunning(item: QueueSchedulerEntry, status?: string | undefined | null): void
  /** Whether a task with `id` was running and is now removed. */
  deleteRunning(id: string): boolean
  /** The running tasks in start order, with statuses. */
  runningItems(): Array<QueueOrderItem>
  /**
   * Whether finished tasks are kept, and the cap (`Number(maxHistorySize)`:
   * `NaN` never trims, anything else trims as `slice(0, maxSize)`).
   */
  configureHistory(keep: boolean, maxSize: number): void
  /**
   * Record a finished task as the newest entry and trim to the cap; `null`
   * when history is off.
   */
  addHistory(id: string, status?: string | undefined | null): QueueHistoryAdd | null
  /** The key of the newest entry with `id`, or `null`. */
  findHistory(id: string): number | null
  /** Whether the entry with `key` was in history and is now removed. */
  removeHistory(key: number): boolean
  /** Replace an entry's id and status in place. Whether it was there. */
  syncHistory(key: number, id: string, status?: string | undefined | null): boolean
  /** Empty the history; the keys it held, newest first. */
  clearHistory(): Array<number>
  /** The keys of the entries with `status` (all when absent), newest first. */
  historyKeys(status?: string | undefined | null): Array<number>
  /** How many entries have `status` (all when absent). */
  historyCount(status?: string | undefined | null): number
  /** The entries, newest first. */
  historyItems(): Array<QueueHistoryItem>
  /**
   * History statuses that can hold a successor back: per id, the newest
   * entry's status when it is `queued` or `running`.
   */
  historyStatuses(): Array<QueueHistoryStatus>
  /**
   * The queued item that runs next, or `null`. `mode` is `peek` or
   * `dequeue`; nothing is removed.
   */
  pickQueued(mode: string, now: number): QueueOrderSlot | null
  /**
   * Which timed pauses and freezes of queued tasks expired by `now`.
   * Nothing is applied.
   */
  sweepQueued(now: number): QueueOrderSweep
  /** When the scope's cooldown elapses over the queue, or `null`. */
  queuedTaskDelayUntil(scopeName: string, now: number): number | null
  /**
   * Release the scope's pending cooldown over the queue. Whether one was
   * pending.
   */
  skipQueuedTaskDelay(scopeName: string, now: number): boolean
  /** The dependency links for the task `taskId` joining conversation `processId`. */
  planQueuedAdmission(processId: string, hasPredecessorKey: boolean, beforeQueued: boolean, taskId: string): QueueOrderAdmission
  /** The key of the queued task whose chain takes `repoId`'s released gate. */
  queuedGateSuccessor(repoId: string, releasedChain: string): number | null
  /** Whether nothing is queued (markers aside) or running. */
  isIdle(): boolean
  /**
   * The queued item with `key` starts running with `item` (its current
   * fields), marking its conversation busy. Whether it was queued.
   */
  startQueued(key: number, item: QueueSchedulerEntry): boolean
  /**
   * The history entry with `key` runs again with `item`. Whether it was
   * in the history.
   */
  startFromHistory(key: number, item: QueueSchedulerEntry): boolean
  /**
   * Running task `id`, of conversation `processId` (the task's current
   * one), ended at `now` with `status`: it leaves the running set, frees
   * the conversation, goes to the history and starts the cooldown clocks
   * (the autopilot one only for `exclusive` work). The history entry, or
   * `null` when history is off.
   */
  finishRunning(id: string, processId: string | undefined | null, status: string, now: number, exclusive: boolean): QueueHistoryAdd | null
  /**
   * Running task `id` goes back to the queue in priority order with
   * `item`, freeing conversation `processId`. Its queue key.
   */
  requeueRunning(id: string, processId: string | undefined | null, item: QueueSchedulerEntry): number
  /**
   * The history entry with `key` is queued again with `item`, routed as
   * an admission. Its queue key, or `null` when it was not in history.
   */
  requeueFromHistory(key: number, item: QueueSchedulerEntry): number | null
  /**
   * The queued item with `key` (task `id`) goes to the history with
   * `status`. The history entry, or `null` when it was not queued or
   * history is off.
   */
  finishQueued(key: number, id: string, status: string): QueueHistoryAdd | null
  /** The keys of queued tasks that wait for task `id`, in queue order. */
  queuedSuccessors(id: string): Array<number>
  /**
   * Undo a failed admission: the queued item with `key` (if still queued) leaves, and
   * `repoId`'s gate goes when that admission of `taskId` opened it.
   * Whether the gate was released.
   */
  rollbackAdmission(key: number | undefined | null, repoId: string | undefined | null, taskId: string, hadGate: boolean): boolean
  /** What `getStats()` reports at `now`; sweep expiries first. */
  stats(now: number): QueueStateStats
}

/**
 * The Teams connection history over a shared `NativeDatabaseHandle`. Times
 * are epoch milliseconds.
 */
export declare class NativeTeamsAttempts {
  constructor(database: NativeDatabaseHandle, now: number)
  /** The attempts as JSON text, newest first. */
  list(now: number): string
  start(now: number): string
  phase(id: string, stage: string, now: number): void
  finish(id: string, result: string, category: string | undefined | null, now: number): void
  poll(id: string, succeeded: boolean, now: number): void
  send(id: string, accepted: boolean, now: number): void
  event(id: string, event: string, reason: string | undefined | null, now: number): void
}

/** History of the thread a command was written in, then of the chat before it. */
export declare class NativeTeamsCommandHistory {
  /** Takes a page of the thread. Returns whether to read an older one. */
  addThreadPage(items: string, rawCount: number, more: boolean): boolean
  /** Ends the thread's pages. Returns whether to read the chat's too. */
  endThread(): boolean
  /** Takes a page of the chat. Returns whether to read an older one. */
  addChatPage(items: string, rawCount: number, more: boolean): boolean
  /** The history as marked reference data, then the request. */
  prompt(request: string): string
}

/** Admits the account's own Robot reactions, each addition once. */
export declare class NativeTeamsReactionAdmission {
  constructor(tenantId: string, userId: string, startedAt: number)
  admit(evidence: string, now: number): NativeTeamsReactionDecision
}

/** History around the message a reaction was added to. */
export declare class NativeTeamsReactionHistory {
  constructor(chatId: string, messageId: string)
  /** Takes a page, newest first. Returns whether to read an older one. */
  addPage(items: string, rawCount: number, more: boolean): boolean
  finish(): NativeTeamsReactionContext
}

/** The Teams answer relay's records. */
export declare class NativeTeamsReceipts {
  constructor(dataDir: string)
  load(workspaceIds: Array<string>, now: number): void
  get(file: string): NativeTeamsReceipt | null
  setStatus(file: string, status: string): void
  /** Saves the task a follow-up runs as. */
  setTask(file: string, taskId: string): void
  threadRoots(teamId: string, channelId: string): Array<string>
  foundRoot(root: NativeTeamsMessageRef): void
  thread(root: NativeTeamsMessageRef): NativeTeamsThreadChat | null
  select(root: NativeTeamsMessageRef, workspaceId: string, processId: string | undefined | null, taskId: string | undefined | null, commandId: string | undefined | null, now: number): void
  hasCommand(root: NativeTeamsMessageRef, messageId: string): boolean
  recordCommand(root: NativeTeamsMessageRef, messageId: string): void
  hasMessage(message: NativeTeamsMessageRef, admittedOnly: boolean): boolean
  taskOf(message: NativeTeamsMessageRef): string | null
  isOwnReply(root: NativeTeamsMessageRef, messageId: string, text: string): boolean
  hasSeen(root: NativeTeamsMessageRef, messageId: string, at: number): boolean
  recordSeen(root: NativeTeamsMessageRef, messageId: string, at: number): void
  recordSent(root: NativeTeamsMessageRef, messageId: string): void
  admit(request: NativeTeamsAdmission, now: number): NativeTeamsAdmitted
  discard(file: string): void
  acknowledgeTask(taskId: string): void
  acknowledgeMessage(message: NativeTeamsMessageRef): Array<string>
  unsettled(): Array<NativeTeamsReceipt>
  starting(teamId: string, channelId: string, id: string): NativeTeamsReceipt | null
  asking(processId: string, requestId: string): NativeTeamsReceipt | null
  taskEnded(task: NativeTeamsEndedTask): void
  nextDue(cursor: number, taskId: string | undefined | null, now: number): NativeTeamsDueReceipt | null
  tasksOf(processId: string): Array<string>
  nextRetry(): number | null
  startAnswer(file: string, text: string, source?: string | undefined | null): NativeTeamsAnswerStep
  nextPart(file: string, source?: string | undefined | null): NativeTeamsAnswerStep
  partSent(file: string, messageId: string, now: number): boolean
  /** Teams refused the send; returns whether it is tried again. */
  partRefused(file: string, retryAfterMs: number | undefined | null, now: number): boolean
  endAnswer(file: string): void
  fileOf(workspaceId: string, message: NativeTeamsMessageRef): string | null
  releasing(workspaceId: string, processId: string): boolean
  unreleased(): Array<NativeTeamsReceipt>
  release(file: string): NativeTeamsRelease | null
  setRelease(file: string, state: string): void
}

/** Every Teams user's selection. */
export declare class NativeTeamsUserStates {
  constructor(file: string)
  get(user: string): NativeTeamsUserState
  update(user: string, changes: Array<NativeTeamsUserChange>): NativeTeamsUserState
}

/** The session map. Timestamps (`now`) are the caller's `Date.now()`. */
export declare class NativeTerminalRegistry {
  /** `dataDir` enables persistence under `<dataDir>/repos/<id>/terminals`. */
  constructor(dataDir?: string | undefined | null, maxSessions?: number | undefined | null, maxClosedSessions?: number | undefined | null)
  get persistenceEnabled(): boolean
  get size(): number
  get liveSize(): number
  sessionIds(): Array<string>
  /** The error message for one more live session, if the cap is reached. */
  capacityError(): string | null
  /** Register a spawned PTY's session, persist it, and return its new id. */
  create(workspaceId: string, shell: string, cwd: string, cols: number, rows: number, now: number): string
  /** `false` when the session is gone: schedule no flush. */
  recordOutput(id: string, data: string, now: number): boolean
  /**
   * `false` when the exit was ignored (destroyed, flushed at shutdown, or
   * already exited).
   */
  recordExit(id: string, exitCode: number, now: number): boolean
  /** `"live"` (activity stamped), `"not-found"` or `"exited"`. */
  touchLive(id: string, now: number): string
  setSize(id: string, cols: number, rows: number): void
  setTitle(id: string, title: string): void
  session(id: string): NativeTerminalSession | null
  scrollback(id: string): NativeTerminalScrollback | null
  /** Ids of a workspace's sessions (hydrating it first), in map order. */
  sessionIdsByWorkspace(workspaceId: string): Array<string>
  hydrate(workspaceId: string): void
  planRestart(id: string, fallbackCwd: string): NativeTerminalRestartPlan
  finishRestart(oldId: string, newId: string, now: number): boolean
  destroy(id: string): boolean
  /**
   * Flush running sessions as shut down, forget all; returns the ids that
   * were running.
   */
  destroyAll(now: number): Array<string>
  flush(id: string): void
}

/** The pending `set_thread_resolved` requests. */
export declare class NativeThreadResolveRequests {
  constructor(database: NativeDatabaseHandle)
  request(processId: string, at: string): void
  cancel(processId: string): boolean
  list(): Array<ThreadResolveRequest>
}

/** Holds and posts the finished runs of project threads (`core::sandboxes::run_reports`). */
export declare class NativeThreadRunReporter {
  constructor()
  /** Hands one finished run to the chat that started the thread. */
  report(reportJson: string, contextJson: string, host: (request: string) => Promise<string>): Promise<string>
  /** Posts the held results that are ready. */
  endPass(contextJson: string, host: (request: string) => Promise<string>): Promise<string>
}

/** Each chat's latest tool inventory; creating it creates the table. */
export declare class NativeToolInventoryHandle {
  constructor(database: NativeDatabaseHandle)
  /** Make the chat's row pending for this turn. */
  begin(turn: NativeToolInventoryTurn): void
  /** Store the turn's inventory; false when the turn no longer owns the row. */
  record(turn: NativeToolInventoryTurn, inventory: string, unsafeSchemas: Array<number>): boolean
  /** `null` when the process is missing or another workspace's. */
  get(workspaceId: string, processId: string): NativeToolInventory | null
}

/** The trigger store's queries over one shared `NativeDatabaseHandle`. */
export declare class NativeTriggerStoreHandle {
  /** Opens the store, creating the table (and the to-do columns) when missing. */
  constructor(database: NativeDatabaseHandle)
  /** Insert a trigger; an active one throws once the server-wide limit is reached. */
  insert(record: NativeTriggerRecord): void
  update(record: NativeTriggerRecord): void
  /** Write only while the stored revision is still `expectedRevision`. */
  updateIfRevision(record: NativeTriggerRecord, expectedRevision: number): boolean
  getById(id: string): NativeTriggerRecord | null
  getByProcess(processId: string): Array<NativeTriggerRecord>
  getByWorkspace(workspaceId: string): Array<NativeTriggerRecord>
  getActive(): Array<NativeTriggerRecord>
  getAll(): Array<NativeTriggerRecord>
  delete(id: string): boolean
  countActive(): number
}

/** The turn timings; creating it creates the table and its indexes. */
export declare class NativeTurnPerformanceHandle {
  constructor(database: NativeDatabaseHandle)
  /** Insert or replace one turn. */
  record(row: NativeTurnPerformanceRow): void
  /** The matching turns, newest first. */
  query(query: NativeTurnPerformanceQuery): Array<NativeTurnPerformanceRow>
  pruneOlderThan(cutoff: string): number
  deleteAll(): void
}

/**
 * One turn's wall-clock, idle and turn-end grace timers. Lengths that are
 * zero, negative or not finite turn that timer off.
 */
export declare class NativeTurnTimers {
  constructor(timeoutMs: number, idleMs: number, graceMs: number)
  /** The idle window in ms, or null when the idle timer is off. */
  get idleMs(): number | null
  /** Whether the turn-end grace timer is armed. */
  get graceArmed(): boolean
  /** Arm the wall-clock cap and the idle window. */
  start(now: number): void
  /** Provider activity: restart the idle window. */
  activity(now: number): void
  /** `turn_end`: arm the grace timer unless it is armed. */
  turnEnd(now: number): void
  /** `turn_start`: cancel the grace timer. */
  turnStart(): void
  /** Clear every timer for good. */
  dispose(): void
  /** The earliest armed deadline (same clock as the times passed in). */
  nextDeadline(): number | null
  /**
   * Take the timers due at `now`, earliest first: `timeout`, `idle`, `grace`.
   * Call `idleFired` for an `idle`.
   */
  takeDue(now: number): Array<'timeout' | 'idle' | 'grace'>
  /**
   * After an idle fire: true when the turn is idle; false when it was
   * suppressed (a fresh window started) or the timers are disposed.
   */
  idleFired(now: number, suppressed: boolean): boolean
}

/**
 * The wakeup store over one shared `NativeDatabaseHandle`. Creating it
 * creates the `wakeups` table and its indexes.
 */
export declare class NativeWakeupStoreHandle {
  constructor(database: NativeDatabaseHandle)
  insert(wakeup: NativeWakeupEntry): void
  getById(id: string): NativeWakeupEntry | null
  getByProcess(processId: string): Array<NativeWakeupEntry>
  getByWorkspace(workspaceId: string): Array<NativeWakeupEntry>
  getPending(): Array<NativeWakeupEntry>
  getAll(): Array<NativeWakeupEntry>
  markFired(id: string, firedAt: string): boolean
  markFailed(id: string, failureReason: string, firedAt: string): boolean
  cancel(id: string): boolean
  pruneTerminalBefore(cutoffIso: string): number
}

/**
 * Every warm key of one registry: refcounts, starts in flight, idle
 * deadlines, pins and the statuses observers saw.
 */
export declare class NativeWarmScopes {
  /**
   * `ttlMs` above zero turns warming on; `maxPinned` at or below zero turns
   * pinning off.
   */
  constructor(ttlMs: number, maxPinned: number)
  get warmingEnabled(): boolean
  get ttlMs(): number
  /** A turn takes the key. Pair it with one `release`. */
  acquire(key: string, pin: boolean, now: number): WarmAcquire
  /** The start an acquire attached to failed. */
  attachFailed(key: string, generationId: number): Array<WarmStatusChange>
  /** An acquire's own start succeeded; false when the key was evicted meanwhile. */
  coldStarted(key: string, generationId: number): boolean
  /** An acquire's own start failed. */
  coldFailed(key: string, generationId: number): Array<WarmStatusChange>
  /** A turn lets go of the key. */
  release(key: string, keep: boolean, now: number): WarmRelease
  /** Drop the key. */
  evict(key: string): WarmEviction
  /** The earliest idle deadline (same clock as the times passed in). */
  nextDeadline(): number | null
  /** Keys whose idle deadline passed, earliest first; evict them. */
  takeDue(now: number): Array<string>
  status(key: string): 'cold' | 'warm' | 'active'
  has(key: string): boolean
  isWarm(key: string): boolean
  isActive(key: string): boolean
  isPinned(key: string): boolean
  get size(): number
  /** Keys in insertion order. */
  keys(): Array<string>
  /** The first key with a parked client and no turn. */
  idleKey(): string | null
}

export declare class NativeWatchService {
  constructor(onBatch: (arg: WatchBatch) => void)
  subscribe(options: NativeWatchSubscriptionOptions): number
  /**
   * `subscribe` on a libuv worker: adding a recursive watch walks the whole
   * tree, which held the Node thread for ~0.3 s on a large repo. Changes
   * seen before the promise resolves may not be delivered, so a caller
   * reads the tree after it resolves.
   */
  subscribeAsync(options: NativeWatchSubscriptionOptions): Promise<number>
  unsubscribe(id: number): void
  unwatchWorkspace(workspaceId: string): void
  dispose(): void
}

/** The WhatsApp account's selected repo and chats, and its own message ids. */
export declare class NativeWhatsAppSelection {
  constructor(file: string)
  selectedRepo(): string | null
  topic(workspaceId: string): string | null
  selectRepo(workspaceId: string): void
  selectTopic(workspaceId: string, processId?: string | undefined | null): void
  isOutbound(messageId: string): boolean
  recordOutbound(messageId: string): void
}

export declare class NativeWorktrees {
  constructor(database: NativeDatabaseHandle, dataDir: string)
  /** A workspace's records, newest first. */
  list(workspaceId: string): string
  /** Makes a worktree of the repo at `repo_root` (see `Worktrees::create`). */
  create(repoRoot: string, inputJson: string): Promise<string>
  /**
   * Removes a worktree's checkout and keeps its branch; `repo_root` is the
   * workspace's folder, when it is known.
   */
  remove(workspaceId: string, id: string, repoRoot?: string | undefined | null): Promise<string>
}

/** An in-memory content index for one already-authorized Notes root. */
export declare class NotesIndex {
  /**
   * Search the current complete snapshot and return at most 50 matching
   * files and 100 total filename/content matches.
   */
  search(query: string): Promise<NotesSearchResponse>
  /**
   * Rebuild the complete root and atomically replace the searchable
   * snapshot. A failed rebuild retains the last complete snapshot.
   */
  refresh(): Promise<void>
  /**
   * Apply at most 1,024 normalized, root-relative changed file paths and
   * atomically replace the searchable snapshot. Missing files are removed;
   * existing lowercase-Markdown files are upserted from disk.
   */
  refreshChanged(changedPaths: Array<string>): Promise<void>
}

/** Cancels the calls it was passed to (the `AbortSignal` of the old API). */
export declare class ProviderCancel {
  constructor()
  cancel(): void
}

/**
 * A pull request service, or why there is none: `status` is `service`,
 * `no-ado-credentials`, `none` or `error` (then `errorJson` says why).
 */
export declare class ProviderServiceHandle {
  get status(): string
  get errorJson(): string | null
  /** A GitHub service for one repository (`createGitHubPullRequestsAdapter`). */
  static github(token: string, owner: string, repo: string, baseUrl?: string | undefined | null): ProviderServiceHandle
  /** An Azure DevOps service (`createAdoPullRequestsAdapter`). */
  static ado(orgUrl: string, token: string, project?: string | undefined | null, repo?: string | undefined | null): ProviderServiceHandle
  /** The optional methods this service has, as JSON. */
  capabilities(): string
  /** Run `method` with positional JSON `argsJson`; resolves an envelope. */
  call(method: string, argsJson: string, cancel?: ProviderCancel | undefined | null): Promise<string>
}

/** What follows one finished Ralph task. Call `next` until it returns `done`. */
export declare class RalphRun {
  /** The next step, in order. Rejects if the run ended without finishing. */
  next(): Promise<RalphRunStep>
  /** Answer the step returned last. */
  answer(answer: RalphRunAnswer): void
}

/**
 * The repository-file backend for one resolved root. It owns that root's
 * file indexes until `dispose`; Node opens one per workspace root.
 */
export declare class RepoFiles {
  /**
   * Permanently remove one guarded entry on a worker. Failures retain the
   * mutation count; every mutation refreshes both built index variants.
   */
  deleteEntry(path: string): Promise<void>
  /**
   * Git argv and limits for Node's WSL execution adapter. Checks disposal;
   * validates the root on a worker before the adapter executes Git.
   */
  prepareContentCandidates(includeUntracked: boolean): Promise<ContentCandidateCommand>
  /**
   * Fresh content search with native Git eligibility. For WSL, pass the
   * prepared ls-files stdout (including an empty string); host Git is then
   * suppressed. Tracked enumeration errors carry the internal prefix
   * [repo-files:tracked-unavailable] for the REST adapter to map and strip.
   */
  searchContent(query: string, options?: SearchContentOptions | undefined | null, tracked?: boolean | undefined | null, includeUntracked?: boolean | undefined | null, wslOutput?: string | undefined | null): Promise<ContentSearchResult>
  /** List a directory: dirs first, locale order, per-directory cap. */
  listDirectory(path: string, options: RepoListOptions): Promise<RepoTreeListing>
  /** Every file under a subdirectory, depth-first in locale order. */
  listFiles(path: string, options: RepoListOptions): Promise<RepoFileListing>
  /**
   * The first `maxEntries` paths of the whole-root index, in index order.
   * The index itself is uncapped, so search still reaches every file.
   */
  indexFiles(options: RepoListOptions): Promise<RepoFileListing>
  /**
   * Fuzzy-search the whole-root index; the best `limit` matches first.
   * `under` (root-relative folder) keeps only the paths inside it.
   */
  searchFiles(query: string, limit: number, showIgnored: boolean, under?: string | undefined | null): Promise<FileMatch[]>
  /** `searchFiles` plus the native ordering tuple for server-side merging. */
  searchFilesRanked(query: string, limit: number, showIgnored: boolean): Promise<RankedFileMatch[]>
  /**
   * Re-walk the built indexes after an outside change, queued behind any
   * scan in flight. Resolves `false` when a walk failed and the previous
   * snapshot was kept.
   */
  invalidate(): Promise<boolean>
  /** Close the handle: later calls reject, background work publishes nothing. */
  dispose(): void
  /** Read a file: text or base64, MIME type, 1 MiB cap. */
  readBlob(path: string): Promise<RepoBlob>
  /**
   * Write text to a file, creating missing parent directories, then
   * refresh the indexes so search sees it. A failed refresh keeps the old
   * snapshot but does not fail the committed write.
   */
  writeBlob(path: string, content: string): Promise<void>
  /**
   * Rewrite exactly the supplied spans; stale files are skipped whole and
   * reported. A bad query rejects with `InvalidArg` before any write.
   * Indexes are refreshed whenever a file may have been written, including
   * a request that failed part way through.
   */
  replaceContent(query: string, replacement: string, files: Array<RepoReplaceFile>, options?: RepoReplaceOptions | undefined | null): Promise<RepoReplaceResult>
}

/**
 * The lock on every project's files in a data directory, which `coc-server`
 * takes too (`repo_groups::lock`).
 */
export declare class RepoGroupLock {
  /** Frees the lock; again does nothing. */
  release(): void
}

/** One running sync. Call `next` until it returns a `done` step. */
export declare class SyncRun {
  /** The next step, in order. Rejects if the sync ended without finishing. */
  next(): Promise<SyncRunStep>
  /** Answer the `resolve` step returned last. */
  answer(answer: SyncRunAnswer): void
}

/**
 * A read-only Claude Code or Codex transcript store with a stat-keyed
 * metadata cache. Every method resolves on a libuv worker.
 */
export declare class TranscriptStore {
  constructor(options: TranscriptStoreOptions)
  /**
   * Metadata for every usable `.jsonl` transcript under `roots`, in walk
   * order. Unchanged files (same mtime and size) are served from the cache.
   */
  list(options: TranscriptListOptions): Promise<Array<TranscriptMetadataEntry>>
  /**
   * The full conversation as the JSON text of
   * `ReconstructedConversationTurn[] | null`. Rejects when the file cannot
   * be read.
   */
  readConversation(filePath: string): Promise<string>
  /**
   * For each file, the whitespace-collapsed text within 60 UTF-16 code
   * units of the first case-insensitive match of `query`, or `null` when
   * the file does not match or cannot be read.
   */
  snippets(filePaths: Array<string>, query: string): Promise<Array<string | null>>
  /** Cache counters, for tests and diagnostics. */
  stats(): TranscriptStoreStats
}

/** One warm whisper-server at a time, keyed by binary + model + language. */
export declare class WhisperServerPool {
  /** A private pool that stops its server after `idleMs` (default 3 min). */
  constructor(idleMs?: number | undefined | null)
  /** The process-wide pool. */
  static shared(): WhisperServerPool
  get isRunning(): boolean
  stop(): void
  /** Transcribe a WAV clip on the warm server, starting it when needed. */
  transcribe(key: WhisperServerKey, wav: Buffer, prompt?: string | undefined | null): Promise<string>
  /**
   * Transcribe with the configured engine, using this pool for the warm
   * server. Never rejects: the outcome is in the result.
   */
  transcribeVoice(dataDir: string, config: VoiceEngineConfig, wav: Buffer, prompt?: string | undefined | null, modelBaseUrl?: string | undefined | null): Promise<VoiceTranscript>
}

/** A work item service (GitHub issues or Azure DevOps work items). */
export declare class WorkItemsHandle {
  static github(token: string, owner: string, repo: string, baseUrl?: string | undefined | null): WorkItemsHandle
  static ado(orgUrl: string, token: string): WorkItemsHandle
  call(method: string, argsJson: string): Promise<string>
}

export declare function aadTokenEndpoint(authorizationServerUrl?: string | undefined | null): string | null

/** The usable files among those sent (at most 10). */
export declare function acceptAttachments(uploads: Array<AttachmentUpload>): Array<AcceptedAttachment>

/** An accepted file; `index` is its place in the request. */
export interface AcceptedAttachment {
  index: number
  name: string
  mimeType: string
  size: number
  category: 'image' | 'text' | 'binary'
}

/**
 * Runs one change on the account list in `data_dir` and writes it (see
 * `accounts::change`). Throws when the store belongs to coc-server.
 */
export declare function accountsChange(dataDir: string, opJson: string): string

/** Runs one operation (`op` names it; see `accounts::run`). */
export declare function accountsRun(opJson: string): string

/**
 * How to start the agent. `env` is the whole environment; omitted, the
 * agent inherits this process's.
 */
export interface AcpAgentLaunch {
  command: string
  args: Array<string>
  cwd?: string
  env?: Record<string, string>
}

/** A file the user attached. */
export interface AcpAttachment {
  path: string
  /** `file` or `directory`. */
  type: string
}

/** One of CoC's MCP servers: its name and config as JSON text. */
export interface AcpMcpServerConfig {
  name: string
  configJson: string
}

/** A name and a value (headers, environment variables). */
export interface AcpNameValue {
  name: string
  value: string
}

/**
 * Start the agent, complete the `initialize` handshake within `timeoutMs`
 * and stop it. Rejects with why the agent can't be used.
 */
export declare function acpProbe(agent: AcpAgentLaunch, timeoutMs: number): Promise<void>

/**
 * CoC's own tools as an MCP server: the HTTP endpoint and the stdio bridge
 * child; the agent's capabilities pick one.
 */
export interface AcpToolBridge {
  httpUrl: string
  httpHeaders: Array<AcpNameValue>
  command: string
  args: Array<string>
  env: Array<AcpNameValue>
}

/** What a turn needs before its prompt. */
export interface AcpTurnOptions {
  agent: AcpAgentLaunch
  /** The session's working directory. */
  cwd: string
  /** The agent session to continue. */
  sessionId?: string
  /** Fail instead of starting a new session when it can't be continued. */
  strictResume?: boolean
  /** The chat's system message, trimmed; omitted or empty for none. */
  systemText?: string
  mcpServers: Array<AcpMcpServerConfig>
  bridge?: AcpToolBridge
}

/**
 * One thing a turn did, in order; `ended` or `error` comes last, once.
 *
 * - `skippedServer`: `name`, `transport` (an MCP server the agent can't use).
 * - `loadFailed`: `message`; continuing the session failed, a new one follows.
 * - `opened`: `sessionId`; send the prompt.
 * - `activity`: the agent sent an update for this session.
 * - `text`: `text`, `newBlock` (first text after a tool call).
 * - `toolStart`: `toolCallId`, `toolName`, `parameters` (JSON text, absent
 *   without an input object).
 * - `toolInput`: `toolCallId`, `parameters`.
 * - `toolProgress`: `toolCallId`, `toolName`, `message`.
 * - `toolCompleted`: `toolCallId`, `toolName`, `result`.
 * - `toolFailed`: `toolCallId`, `toolName`, `message`.
 * - `usage`: `used`, `size`, `cost`, each when the update had it.
 * - `permission`: `ask`, `request` (CoC's permission request as JSON
 *   text), `toolCallId`; answer with `answer(ask, ...)`.
 * - `ended`: `stopReason`.
 * - `error`: `message`, or `noLoadSession` for a strict resume on an
 *   agent that can't load sessions.
 */
export interface AcpTurnOutput {
  kind: string
  sessionId?: string
  message?: string
  name?: string
  transport?: string
  text?: string
  newBlock?: boolean
  toolCallId?: string
  toolName?: string
  parameters?: string
  result?: string
  used?: number
  size?: number
  cost?: number
  ask?: number
  request?: string
  stopReason?: string
  noLoadSession?: boolean
}

/** The added comment as JSON text, or why it was refused. */
export interface AddCanvasCommentResult {
  comment?: string
  error?: string
  notFound: boolean
}

/**
 * Add a comment to a note's comments file, in one step. `commentsJson` is
 * the comment.
 */
export declare function addNoteCommentJson(request: NoteRootRequest, home: string, notePath: string, commentJson: string): Promise<NoteCommentsRead>

/** Check a root path to add to the configured roots. */
export declare function addNotesRoot(rootPath: string, existing: Array<string>): NativeNotesRootChange

/** `resourceAreaUrl`'s answer. */
export interface AdoResourceAreaResult {
  ok: boolean
  url?: string
  error?: AdoRestError
}

/** How an `AdoRestClient` talks to Azure DevOps. */
export interface AdoRestClientOptions {
  /**
   * The organization URL (`https://dev.azure.com/<org>`), or an area URL
   * from `resourceAreaUrl`.
   */
  baseUrl: string
  /**
   * The bearer token, from the caller's token provider. Omit to send no
   * `Authorization` header.
   */
  token?: string
  /** Defaults to `coc-native/<version>`. */
  userAgent?: string
  /** Whole-request deadline in milliseconds. Default: none, as the SDK. */
  timeoutMs?: number
}

/** typed-rest-client's rejection. */
export interface AdoRestError {
  /**
   * The body's `message` (`TF400813: ...`), else the body, else
   * `Failed request: (<status>)`; or the transport / location failure.
   */
  message: string
  /**
   * `unauthorized`, `forbidden`, `rate-limited`, `http`, `network` or
   * `location`.
   */
  kind: string
  /** Absent for network and location failures. */
  statusCode?: number
  /** The parsed error body, as JSON text. */
  result?: string
  /** Lowercase names; empty where typed-rest-client attaches `{}`. */
  responseHeaders?: Record<string, string>
  rateLimit?: AdoRestRateLimit
}

/** Azure DevOps throttling headers (`X-RateLimit-*`, `Retry-After`). */
export interface AdoRestRateLimit {
  resource?: string
  delay?: number
  limit?: number
  remaining?: number
  reset?: number
  retryAfter?: number
}

/** One response, or one failure. */
export interface AdoRestResult {
  ok: boolean
  statusCode: number
  /**
   * JSON calls: the result as JSON text; absent for `null` (404, empty or
   * non-JSON body).
   */
  result?: string
  /**
   * Stream calls (`git.getItemText`, `git.getItemContent`): the body of
   * any status.
   */
  body?: Buffer
  /** Stream calls: lowercase response headers. */
  headers?: Record<string, string>
  rateLimit?: AdoRestRateLimit
  error?: AdoRestError
}

export interface AgentProvidersQuotaResponse {
  providers: ProviderQuotaResult[]
  lastUpdated: string | null
}

/**
 * Runs one decision (`op` names it; see `agent_rules::run`). Arguments and
 * answers are JSON text; `null` stands for `undefined`.
 */
export declare function agentRule(op: string, argsJson: string): string | null

/** Usage of a set of chats, each priced on its own model. */
export declare function aggregateChatUsage(recordsIn: Array<UsageRecordInput>): ChatUsageTotals

/**
 * Usage per day and model for turns in the last `days` (all
 * when undefined), days in `timeZone` (UTC when absent or unknown). Chat-total
 * usage not represented by retained turns stays on the chat's start day. Throws
 * `Invalid time value` for an unparsable start time.
 */
export declare function aggregateTokenUsageStats(recordsIn: Array<UsageRecordInput>, days: number | undefined | null, timeZone: string | undefined | null, nowMs: number): UsageStatsTotals

/**
 * Completed events grouped by `groupBy` (`provider` when empty) with TTFT
 * and TPS distributions per group. Throws for an unknown dimension.
 */
export declare function aggregateTurnPerformance(events: Array<TurnPerformanceEventInput>, groupBy: Array<string>): TurnPerformanceTotals

export interface AnchorContext {
  contextBefore: string
  contextAfter: string
}

export interface AnchorMatchConfig {
  contextCharsBefore: number
  contextCharsAfter: number
  minSimilarityThreshold: number
  maxLineSearchDistance: number
}

export interface AnchorRelocationResult {
  found: boolean
  startLine?: number
  endLine?: number
  startColumn?: number
  endColumn?: number
  confidence: number
  reason: 'exact_match' | 'fuzzy_match' | 'context_match' | 'line_fallback' | 'not_found'
}

/** `text` with the safe edits applied; the rest skipped. */
export declare function applyDictationEdits(text: string, edits: Array<VoiceDictationEdit>): string

/** Learned fixes, then code-like terms split into words or cased differently. */
export declare function applyDictationFixes(text: string, terms: Array<string>, fixes: Array<VoiceLearnedFix>): string

export declare function applyGlobalPreferencesPatchJson(existingJson: string, rawPatchJson: string): PreferencesPatchJson

export declare function applyRepoPreferencesPatchJson(existingJson: string, rawPatchJson: string, policyIn: PreferencesToolPolicy): PreferencesPatchJson

/** Move an item into the `archive` folder or back; its new path. */
export declare function archiveTaskItem(repo: TaskRepoRequest, path: string, archived: boolean, root: string): Promise<string>

/** `sandboxes`: the workspaces of the project's sandboxes on this computer. */
export declare function artifactsFolderSettings(dataDir: string, projectId: string, sandboxes: Array<string>): Promise<string>

/** Throw unless this (Node) process may open store `id` itself. */
export declare function assertNodeMayOpenStore(id: string): void

/** A file that is neither text nor an image: the prompt names its path. */
export interface AttachedBinaryFile {
  name: string
  filePath: string
  mimeType: string
  size: number
}

/** One file appended to a stored user prompt. */
export interface AttachedFileBlock {
  name: string
  /** Empty for an inlined text file. */
  path: string
  /** Empty when the stored block has no MIME type. */
  type: string
  /** Bytes, or -1 when the stored block has no valid size. */
  size: number
  /** Empty when the block names a saved path. */
  content: string
}

export declare function attachedFileBlocks(text?: string | undefined | null): Array<AttachedFileBlock>

/** A text file sent with a message: its content or its path goes into the prompt. */
export interface AttachedTextFile {
  name: string
  content: string
  filePath?: string
  mimeType?: string
  size?: number
}

/** A file as the client sent it; a field of the wrong type is left out. */
export interface AttachmentUpload {
  name?: string
  mimeType?: string
  size?: number
  dataUrl?: string
}

/** Metadata after a cancelled queued compaction, or nothing when unchanged. */
export declare function autoCompactCancelledMetadata(metadataJson: string, taskId: string, at: string): string | null

/** Whether the provider compacts in the background itself. */
export declare function autoCompactCompactsNatively(provider: string, codexBackgroundCompaction: boolean): boolean

/** A finite, non-negative `currentTokens`. */
export declare function autoCompactContextUsageTokens(currentTokensJson?: string | undefined | null): number | null

/**
 * Provider-native compaction options (JSON object). `context_window` stands
 * in for a `tokenLimit` the process has not reported yet.
 */
export declare function autoCompactNativeOptions(provider: string, metadataJson: string | undefined | null, tokenLimitJson: string | undefined | null, codexBackgroundCompaction: boolean, contextWindow?: number | undefined | null): string

/** Validate an auto-compact settings body (JSON; `null` for `undefined`). */
export declare function autoCompactParseSettings(bodyJson: string): NativeAutoCompactSettingsResult

/** Plan the post-response auto-compact check. */
export declare function autoCompactPlanCheck(input: NativeAutoCompactCheckInput): NativeAutoCompactCheckPlan

/** The orchestrator default's metadata, or nothing to write. */
export declare function autoCompactPlanOrchestrator(metadataJson: string | undefined | null, thresholdTokens: number, now: string): string | null

/** Plan resuming a paused auto-compact. */
export declare function autoCompactPlanResume(metadataJson?: string | undefined | null): NativeAutoCompactResume

/** Plan saving validated settings. */
export declare function autoCompactPlanSave(metadataJson: string | undefined | null, enabled: boolean, thresholdTokens: number, now: string): NativeAutoCompactWrite

/** Plan settling an automatic compaction; nothing when it is not ours. */
export declare function autoCompactPlanSettle(input: NativeAutoCompactSettleInput): NativeAutoCompactWrite | null

/** The state after a settled automatic attempt (JSON). */
export declare function autoCompactSettleState(stateJson: string, outcome: string, detailsJson: string, at: string): string

export interface AutoProviderAvailability {
  enabled: boolean
  available: boolean
  error?: string
  reason?: string
}

export interface AutoProviderFallbackDecision {
  provider: 'copilot' | 'codex' | 'claude' | 'freehand'
  used: boolean
  providerEnabled: boolean
  providerAvailable: boolean
  reason: string
  warnings: string[]
}

export interface AutoProviderQuotaCheck {
  status: 'passed' | 'failed' | 'disabled' | 'missing' | 'not_checked' | 'unlimited'
  minimumRemainingPercent: number
  remainingPercent?: number
  quotaType?: string
  quotaTypes?: string[]
  reason: string
}

export interface AutoProviderResolutionResult {
  provider?: 'copilot' | 'codex' | 'claude' | 'freehand'
  selectedByAuto: boolean
  fallbackUsed: boolean
  error?: string
  decisions: AutoProviderRuleDecision[]
  fallback?: AutoProviderFallbackDecision
  warnings: string[]
}

export interface AutoProviderRuleDecision {
  provider: 'copilot' | 'codex' | 'claude' | 'freehand'
  ruleEnabled: boolean
  providerEnabled: boolean
  providerAvailable: boolean
  eligible: boolean
  selected: boolean
  reason: string
  availabilityReason?: string
  normalThreshold: AutoProviderQuotaCheck
  weeklyGuard: AutoProviderQuotaCheck & { enabled: boolean }
  warnings: string[]
}

export interface BaseAnchorData {
  selectedText: string
  contextBefore: string
  contextAfter: string
  originalLine: number
  textHash: string
}

export declare function batchRelocateAnchorPositions(content: string, anchors: Array<BaseAnchorData>, options?: AnchorMatchConfig | undefined | null): Array<AnchorRelocationResult>

/** Most specific matching pattern, or undefined. */
export declare function bestLanguageServerPattern(patterns: Array<string>, filePath: string): string | null

/** Binds a channel to a chat; `false` when the bindings are unavailable. */
export declare function bindTeamsChannel(file: string, identity: NativeTeamsChannelIdentity, chat: NativeTeamsChannelChat): boolean

/** The controller of a bridge. */
export declare function botController(source: string): NativeBotController

/**
 * The repository identity a branch-merged lookup reads; undefined for an
 * unsupported URL.
 */
export declare function branchMergedTarget(repoUrl: string): NativeBranchMergedTarget | null

export interface BrowserAnnotationComment {
  number: number
  comment: string
  selection: BrowserAnnotationPayloadSelection
}

export interface BrowserAnnotationPayloadSelection {
  type: 'selection'
  kind: 'element' | 'area'
  rect: { x: number; y: number; width: number; height: number }
  tag?: string
  immediate: boolean
  page: { url: string; title: string; viewport: { width: number; height: number; devicePixelRatio: number } }
  element?: { selector: string | null; shadowHosts: (string | null)[]; tag: string; id: string;
  classes: string[]; text: string; outerHTML: string }
}

export interface BrowserCommand {
  action: 'tabs' | 'open' | 'select' | 'snapshot' | 'read' | 'click' | 'type' | 'select_option' | 'press' | 'scroll' | 'navigate' | 'wait' | 'screenshot' | 'eval' | 'frames' | 'paste_html' | 'request_human'
  tab?: string
  ref?: string
  frame?: string
  url?: string
  text?: string
  value?: string
  key?: string
  direction?: string
  ms?: number
  js?: string
  all?: boolean
  offset?: number
  newTab?: boolean
  submit?: boolean
  format?: 'jpeg' | 'png'
  view?: boolean
  html?: string
  replaceClipboard?: boolean
}

export interface BrowserCommandRequest {
  id: string
  turnId?: string
  workspaceId: string
  processId: string
  command: BrowserCommand
  selectedTab?: string
  framesEnabled?: boolean
  richPasteEnabled?: boolean
  humanTakeoverEnabled?: boolean
  cursorOverlayEnabled?: boolean
  validateAfterTakeover?: boolean
}

export interface BrowserCommandResult {
  tab?: string
  title?: string
  url?: string
  tabs?: BrowserControlTab[]
  elements?: BrowserControlElement[]
  interactiveElements?: BrowserControlElement[]
  frames?: BrowserControlFrame[]
  frame?: string
  document?: string
  truncated?: string
  text?: string
  textTotal?: number
  value?: unknown
  valueJson?: string
  valueTruncated?: boolean
  handoffNote?: string
  lateBlock?: string
  image?: { data: string; mimeType: 'image/jpeg' | 'image/png' }
}

export interface BrowserControlElement {
  ref: string
  role: string
  name: string
  depth: number
  checked?: boolean
  frame?: string
}

export interface BrowserControlFrame {
  id: string
  parent?: string
  origin: string
  name: string
  document: string
  status: 'ready' | 'loading' | 'unavailable'
  depth: number
}

export interface BrowserControlTab {
  id: string
  title: string
  url: string
  engine: 'electron' | 'webview2' | 'wkwebview' | 'chromium'
}

export interface BrowserNavigationPrompt {
  checkId: string
  workspaceId: string
  processId: string
  turnId: string
  site: string
  url: string
}

export interface BrowserTakeoverState {
  workspaceId: string
  processId: string
  turnId: string
  routingRef: string
  viewIds?: string[]
  status: 'agent' | 'taking-over' | 'human' | 'checking' | 'terminated'
  reason?: string
  error?: string
}

/** `mode` is `mixed`, `rerun-unavailable` or `already-rerun`. */
export declare function buildCiInfraSection(prNumber: string, mode: string, jobs: Array<NativeCiInfraFailedJob>): string

export declare function buildConflictGaveUpNotice(args: NativeConflictGaveUpArgs): string

export declare function buildConflictHeadsUp(args: NativeConflictHeadsUpArgs): string

/** The AI pass's prompt for `text`. */
export declare function buildDictationFixPrompt(text: string, context: string | undefined | null, terms: Array<string>): string

/** Address comments on code changes across files; `""` when none has one. */
export declare function buildDiffResolvePrompt(files: Array<ResolveCommentFile>, oldRef: string, newRef: string, userContext?: string | undefined | null): string

/** Revise one document; the model outputs the whole revised document. */
export declare function buildDocumentResolvePrompt(displayPath: string, absolutePath: string | undefined | null, documentContent: string | undefined | null, items: Array<ResolveCommentItem>, userContext?: string | undefined | null): string

export declare function buildInfraRerunNote(jobs: Array<NativeCiInfraFailedJob>): string

/** Recursively build a complete immutable snapshot for one resolved Notes root. */
export declare function buildNotesIndex(root: string, options?: NotesIndexBuildOptions | undefined | null): Promise<NotesIndex>

export declare function buildPromptPreview(text?: string | undefined | null): string

/** Construct a batch of remote patches on a worker; authentication stays in transport. */
export declare function buildRemoteGitPatch(files: Array<RemotePatchInput>): Promise<string>

/**
 * JSON text of the trigger a validated request builds (random id);
 * throws `Invalid time value` where the old code threw its `RangeError`.
 */
export declare function buildTriggerFromCreateRequestJson(workspaceId: string, bodyJson: string, now: number): string

/** `buildWslCommandArgs`. */
export declare function buildWslCommandArgs(context: WslExecutionContext, argv: Array<string>): Array<string>

export declare function calculateSimilarity(a: string, b: string): number

export declare function cancelArtifactsMove(dataDir: string, projectId: string): void

export declare function cancelCronEntry(cron: NativeCronEntry): NativeCronChange

export declare function canonicalDevTunnelPublicUrl(url: string): string | null

/** The canonical path of an existing directory, or `null`. */
export declare function canonicalizeExistingNotesDirectory(directoryPath: string): string | null

export interface CanonicalOriginIdentity {
  originId: string
  provider: 'github' | 'azure-devops' | 'git' | 'local'
  remoteUrl: string | null
  normalizedRemoteUrl: string | null
  workspaceId?: string
  owner?: string
  repo?: string
  org?: string
  project?: string
  remoteHash?: string
}

export interface CanonicalOriginInput {
  remoteUrl?: string | null
  workspaceId?: string | null
}

/** One file the store skipped (`reportCanvasCorruption`'s fields). */
export interface CanvasCorruptionReport {
  workspaceId: string
  canvasId?: string
  role: string
  file?: string
  errorClass: string
  errorCode?: string
}

/** `assertManagedPath`. */
export declare function canvasExtAssertManagedPath(dataDir: string, target: string): void

/** Mark a generated package as being deleted; the package as JSON text. */
export declare function canvasExtBeginDeletion(store: NativeCanvasStore, workspaceId: string, processId: string, extensionKey: string): string

/**
 * `readCanvasExtensionInstance`'s verdict: `ok`, `not-extension`, `syntax`
 * (the caller lets `JSON.parse` throw) or `invalid`.
 */
export declare function canvasExtCheckInstance(canvasType: string, content: string): string

/** A successful open clears a generated package's failed replacement. */
export declare function canvasExtConfirmPackage(store: NativeCanvasStore, workspaceId: string, processId: string, extensionKey: string): void

/** Remove the records of every package generated for the owner; their ids. */
export declare function canvasExtDeleteGeneratedRecords(store: NativeCanvasStore, workspaceId: string, processId: string): Array<string>

/** One extensions directory's folders (`discoverDirectory`), on a worker. */
export declare function canvasExtDiscoverDirectory(directory: string, ownerWorkspaceId: string, repoRoot?: string | undefined | null): Promise<Array<DiscoveredCanvasExtensionEntry>>

/**
 * One thing the host tells Node, in order:
 *
 * - `log`: `text`, a line for the server log.
 * - `joined`: `text`, JSON `{ declarations, tools, commands }`.
 * - `startFailed`: `error`; the process is gone.
 * - `stopped`: `running` is false from now on; comes before the failures of
 *   what was pending.
 * - `call`: `id`, `method` and `text` (JSON params); answer with `answer`.
 * - `abort`: `id`, and `error`, the reason when there is one.
 * - `reply`: `id`, and `text` (JSON) or `error` (JSON `{ message, code?,
 *   data? }`), the outcome of a request.
 */
export interface CanvasExtensionHostEvent {
  kind: string
  id?: number
  method?: string
  text?: string
  error?: string
}

export interface CanvasExtensionHostStart {
  /**
   * The Node executable, its arguments and the whole environment
   * (`[name, value]` pairs).
   */
  command: string
  args: Array<string>
  env: Array<Array<string>>
  cwd: string
  workspaceId: string
  processId: string
  dataDir: string
  extensionKey: string
  extensionPath: string
  generatedId?: string
  /** The installed Copilot SDK's protocol version. */
  protocolVersion: number
  /** Replaces every request deadline. */
  timeoutMs?: number
  /** The `call` methods this caller answers. */
  callbacks: Array<string>
}

/** A conversation that owns extension state. */
export interface CanvasExtensionOwnerRef {
  workspaceId: string
  processId: string
}

/** Remove a marked package with its state and records; the records as JSON text. */
export declare function canvasExtFinishDeletion(store: NativeCanvasStore, workspaceId: string, processId: string, id: string): Array<string>

/** `generatedExtensionKey`. */
export declare function canvasExtGeneratedExtensionKey(workspaceId: string, processId: string, id: string): string

/** `generatedOwnerRoot`. */
export declare function canvasExtGeneratedOwnerRoot(dataDir: string, workspaceId: string, processId: string): string

/** `generatedPackageRoot`. */
export declare function canvasExtGeneratedPackageRoot(dataDir: string, workspaceId: string, processId: string, id: string): string

/**
 * Whether a canvas script may call this tool: registered, scriptable,
 * read-only, not `run_tool_script`.
 */
export declare function canvasExtIsScriptTool(name: string): boolean

/** `listGeneratedPackages` as a JSON array. */
export declare function canvasExtListGeneratedPackages(dataDir: string, workspaceId: string, processId: string): string

/**
 * Every saved instance of a conversation, newest first: a JSON array of
 * `{ canvas, instance }`.
 */
export declare function canvasExtListInstances(store: NativeCanvasStore, workspaceId: string, processId: string): string

/** `listSessionWorkspaceOwners(dataDir)`, on a worker. */
export declare function canvasExtListSessionOwners(dataDir: string): Promise<Array<CanvasExtensionOwnerRef>>

/** `readGeneratedPackage` as JSON text, or `null` without a publication. */
export declare function canvasExtReadGeneratedPackage(dataDir: string, workspaceId: string, processId: string, id: string): string | null

/** `readSource`; `source` is `null` when the caller's value is not a string. */
export declare function canvasExtReadSource(source: string | undefined | null, roots: Array<string>, limit: number): Buffer

/** Undo or finish the publications and deletions a stopped server left. */
export declare function canvasExtReconcilePublications(store: NativeCanvasStore, workspaceId: string, processId: string): void

/** `removeManagedPath`. */
export declare function canvasExtRemoveManagedPath(dataDir: string, target: string): void

/** The saved `{ canvas, instance }` an open request means, as JSON text. */
export declare function canvasExtResolveInstance(store: NativeCanvasStore, workspaceId: string, processId: string, extensionKey: string, canvasId: string, instanceId?: string | undefined | null): string | null

/**
 * The problem with an extension's declared script tools (JSON text), or
 * null when they are valid.
 */
export declare function canvasExtScriptToolsError(tools: string): string | null

/** `sessionWorkspacePath(dataDir, owner)`. */
export declare function canvasExtSessionWorkspacePath(dataDir: string, workspaceId: string, processId: string): string

/**
 * `stageGeneratedPackage`; `args` is the tool's `{ sourcePath, assets }` as
 * JSON text. Answers the staged package as JSON text.
 */
export declare function canvasExtStageGeneratedPackage(dataDir: string, workspaceId: string, processId: string, cwd: string, roots: Array<string>, args: string, id: string, revision: string): string

/** `writeGeneratedPublication`; `publication` is JSON text. */
export declare function canvasExtWriteGeneratedPublication(dataDir: string, workspaceId: string, processId: string, publication: string): void

/** One `session.mcp.list` server. */
export interface CanvasMcpServerEntry {
  name: string
  status: string
  source: string
}

/** A resolved MCP server's name and definition source. */
export interface CanvasMcpServerSource {
  name: string
  source: string
}

/** `session.mcp.list`'s servers from a resolution and `enabledMcpServers`. */
export declare function canvasMcpServerStatuses(servers: Array<CanvasMcpServerSource>, enabled?: Array<string> | undefined | null): Array<CanvasMcpServerEntry>

/** An instance to open on a candidate package. `input` is JSON text. */
export interface CanvasPublicationOpening {
  canvasId: string
  instanceId: string
  input?: string
  title?: string
}

/**
 * What coc runs between staging a candidate and committing it.
 * `candidate` and `previous` are packages as JSON text.
 */
export interface CanvasPublicationPlan {
  candidate: string
  previous?: string
  declaredCanvasId: string
  requiredCanvasIds: Array<string>
  openings: Array<CanvasPublicationOpening>
}

/** Canvas records written, as JSON text, and why the cleanup after them stopped. */
export interface CanvasPublicationWrites {
  canvases: Array<string>
  cleanupError?: string
}

export interface CanvasReference {
  canvasId: string
  artifact: boolean
  owner?: CanvasReferenceOwner
}

export interface CanvasReferenceOwner {
  serverIdentity: string
  workspaceId: string
  processId: string
}

/**
 * Snapshot `rootPid` and its descendants. Empty when the root is gone, is
 * this process or one of its ancestors, or the listing fails.
 */
export declare function captureProcessTree(rootPid: number): Promise<ProcessTreeSnapshot>

/**
 * The topics (by index) whose feed version moved since a subscription last
 * sent them, in order. Proved: exactly those. Extra entries of the longer
 * list are ignored.
 */
export declare function changedFeedTopics(seen: Array<number>, versions: Array<number>): Array<number>

/** The notice detail of an automatic compaction. */
export declare function chatAutoCompactionDetail(run: NativeChatAutoCompaction): string

/** The `compact` reply; `queued` is `queued`, `running`, or absent once done. */
export declare function chatCompactReply(title: string, queued?: string | undefined | null, tokensBefore?: number | undefined | null, tokensAfter?: number | undefined | null): string

export declare function chatDisplayTitle(source?: ChatTitleSource | undefined | null): string

/** How a connector may echo a chunk CoC sent. */
export declare function chatEchoForms(teams: boolean, chunk: string): Array<string>

/** `text` as echoes are compared: single spaces, trimmed. */
export declare function chatEchoText(text: string): string

/** A chat folder. */
export interface ChatFolder {
  id: string
  name: string
  color: string
  sortIndex: number
  createdAt: string
  updatedAt: string
}

/** Split `git status` output into ordinary changes and conflicts. */
export declare function chatGitChanges(v2: string, v1: string): NativeChatGitChanges

/** Why a repo's status could not be read, without the error itself. */
export declare function chatGitFailure(message: string): string

/** The `git status` reply. */
export declare function chatGitReply(repos: number, lines: Array<string>): string

/** One repo's status in a few words. */
export declare function chatGitSummary(counts: NativeChatGitCounts): string

/** A group of chats as the chat list shows it: pinned, filed, or both. */
export interface ChatGroupState {
  type: string
  groupId: string
  pinnedAt?: string
  folderId?: string
}

/** An image to send on; `image` is its place in the chat's images. */
export interface ChatImageAttachment {
  name: string
  mimeType: string
  size: number
  image: number
}

export declare function chatImageAttachments(idsJson: string, images: Array<string>): ChatImageChoice

/** The chosen images of a chat, or why none of them can be sent. */
export interface ChatImageChoice {
  attachments?: Array<ChatImageAttachment>
  error?: string
}

/** The line that names a turn's images in its prompt; empty without images. */
export declare function chatImageIdsBlock(images: Array<string>): string

/** The line of a job notice; `operation` is absent, `compact` or `auto`. */
export declare function chatJobNoticeLine(repo: string, title: string, operation: string | undefined | null, status: string): string

/** The `quota` reply. */
export declare function chatQuotaReply(providers: Array<NativeChatProviderQuota>): string

/** The `list remotes` reply. */
export declare function chatRemoteList(servers: Array<NativeChatRemoteServer>, repos: Array<NativeChatRemoteRepo>): NativeChatRemoteList

/** The `list repos` reply. */
export declare function chatRepoList(workspaces: Array<NativeChatWorkspace>): Array<NativeHelpSegment>

/**
 * What a chat a restart left `running` or `cancelling` becomes. Proved in
 * coc-api-core. Any other `status` is returned as is, without a resume.
 */
export declare function chatRestartRecovery(status: string, compacting: boolean, prior: string, followUpQueued: boolean): NativeChatRecovery

/** Runs one rule (`op` names it; see `processes::chat_rules::run`). */
export declare function chatRuleRun(opJson: string): string

/** Fields a chat title can come from, most explicit first. */
export interface ChatTitleSource {
  customTitle?: string | null
  title?: string | null
  promptPreview?: string | null
}

/** Runs one rule (`op` names it; see `chat_tools::run`). */
export declare function chatToolRun(opJson: string): string

/** What a `select topic` argument names: a 1-based position, or candidates. */
export declare function chatTopicTarget(arg: string, workspaceIds: Array<string>): number | Array<NativeChatTopicRef>

/** One chat's usage, priced on its model. */
export interface ChatUsage {
  id: string
  model: string
  usage: TokenUsage
}

/** A set of chats' usage. */
export interface ChatUsageTotals {
  total: TokenUsage
  /** First-seen order. */
  byModel: Array<ModelUsage>
  /** Most tokens first. */
  chats: Array<ChatUsage>
}

/** Refuses a name that is no provider's. */
export declare function checkAgentProvider(provider: string): void

/** The effort tiers to save; throws why they can't be. */
export declare function checkEffortTiersJson(tiersJson: string): string

/**
 * Throws when a checked tier names a model or effort the provider doesn't
 * offer. An empty catalog could not be read and refuses nothing.
 */
export declare function checkEffortTiersOffered(provider: string, tiersJson: string, catalog: Array<{ id: string }>): void

export interface Checklist {
  title?: string
  steps: Array<ChecklistStep>
}

export interface ChecklistStep {
  text: string
  status: 'done' | 'in_progress' | 'pending'
}

export interface ChecklistToolCall {
  id?: string
  toolName?: string
  name?: string
  args?: unknown
  result?: unknown
  status?: string
}

/**
 * Split into chunks of at most `limit` UTF-16 code units on natural
 * boundaries, keeping every character. Throws for a `limit` that is not an
 * integer of at least 2.
 */
export declare function chunkWhatsAppText(text: string, limit: number): Array<string>

/** Whether the job's first failed step ran before its code was checked out. */
export declare function ciFailedBeforeCheckout(steps?: Array<NativeCiJobStep> | undefined | null): boolean

export interface CiFixCheck {
  name: string
  detailsUrl?: string
}

export interface CiFixOtherChecks {
  cancelledChecks?: readonly CiFixCheck[]
  pendingChecks?: readonly CiFixCheck[]
}

/** Stable key of a workflow run across attempts. */
export declare function ciRunKey(run: NativeGithubActionsRun): string

/** The short CI infrastructure reason of a failed job, or undefined for a real failure. */
export declare function classifyCiInfraFailure(evidence: NativeCiJobFailureEvidence): string | null

/** The account info (JSON text) as a full, unused quota window. */
export declare function claudeAccountInfoQuota(infoJson: string): Array<ClaudeQuotaEntry>

/**
 * One thing the CLI did, in order. `kind` names it:
 * - `message`: `method` (the message `type`: `system`, `assistant`, `user`,
 *   `result`, `stream_event`, `control_cancel_request`, …), `params` (the
 *   whole line).
 * - `request`: a CLI `control_request`: `requestId` (the JSON text to answer
 *   with), `method` (its `subtype`: `can_use_tool`, `hook_callback`,
 *   `mcp_message`, …), `params` (the `request` object); answer with
 *   `respond` or `respondError`.
 * - `response`: `id` (from `request`), then `result` (the `response`
 *   object) or `errorMessage`.
 * - `closed`: `reason`; it comes last, once, and fails every request still
 *   waiting.
 */
export interface ClaudeCliEvent {
  kind: 'message' | 'request' | 'response' | 'closed'
  method?: string
  params?: string
  requestId?: string
  id?: number
  result?: string
  errorMessage?: string
  reason?: string
}

/**
 * How to start the CLI. `args` come before `--output-format stream-json
 * --verbose --input-format stream-json` (the CLI reads its flags in any
 * order); `env` is the whole environment (omitted: this process's).
 */
export interface ClaudeCliLaunch {
  command: string
  args: Array<string>
  cwd?: string
  env?: Record<string, string>
}

/**
 * The context fields of a `get_context_usage` reply (JSON text), or `null`
 * when it carries none.
 */
export declare function claudeContextSnapshot(contextJson: string): ClaudeContextSnapshot | null

/** The context fields of `TokenUsage` a `get_context_usage` reply carries. */
export interface ClaudeContextSnapshot {
  tokenLimit?: number
  currentTokens?: number
  systemTokens?: number
  toolDefinitionsTokens?: number
  conversationTokens?: number
}

/**
 * One file judged for a Claude base64 image block: `ok` with `mediaType`,
 * base64 `data` and `byteSize`, or a skip with `reason` (`too-large`,
 * `not-a-regular-file`, `read-error`, `unsupported-format`) and safe
 * metadata only.
 */
export interface ClaudeImageFileEvaluation {
  ok: boolean
  extension: string
  mediaType?: string
  data?: string
  byteSize?: number
  reason?: string
  detectedFormat?: string
}

/**
 * Resolved Claude Code store inputs; path joining and environment defaults
 * stay in Node.
 */
export interface ClaudeMcpOAuthStoreOptions {
  /** `<configDir>/.credentials.json`. */
  file: string
  /** The configured config dir, which suffixes the Keychain service. */
  customConfigDir?: string
  /** `process.platform`; the Keychain is read only on `darwin`. */
  platform: string
  /** Explicit Keychain account, used as given. */
  username?: string
  /** `$USER`, else the OS user; used when it is a plain name. */
  defaultUsername?: string
}

/**
 * A Claude tool name as CoC reports it (bridged tools bare, `Agent`/`Task`
 * as `task`, `TaskOutput` as `read_agent`).
 */
export declare function claudeNormalizeToolName(name: string): string

/**
 * The OAuth usage endpoint's reply (JSON text) as its `five_hour` and
 * `seven_day` windows.
 */
export declare function claudeOauthUsageQuota(usageJson: string): Array<ClaudeQuotaEntry>

/** A fork the CLI has not written yet. */
export interface ClaudePendingFork {
  sourceSessionId: string
  /**
   * Keep the source history up to and including this transcript entry;
   * absent: all of it.
   */
  resumeSessionAt?: string
  /** ISO time; absent when recording: now. */
  createdAt?: string
}

/**
 * Plans a Claude Code session's model, effort, permissions, folders,
 * write sandbox, blocked built-ins and system prompt.
 */
export declare function claudePlanSession(input: ClaudeSessionInput): ClaudeSessionPlan

/** A quota window and the key it goes under in `quotaSnapshots`. */
export interface ClaudeQuotaEntry {
  key: string
  snapshot: ClaudeQuotaSnapshot
}

/** One quota window (`IAccountQuotaSnapshot`). */
export interface ClaudeQuotaSnapshot {
  isUnlimitedEntitlement: boolean
  entitlementRequests: number
  usedRequests: number
  usageAllowedWithExhaustedQuota: boolean
  remainingPercentage: number
  overage: number
  resetDate?: string
}

/** A `rate_limit_event`'s `rate_limit_info` (JSON text) as one quota window. */
export declare function claudeRateLimitQuota(infoJson: string): Array<ClaudeQuotaEntry>

/**
 * How a run on a session id resumes it: `resume` alone, or the CLI's fork
 * flags (`forkSession`, `resumeSessionAt`, `sessionId`).
 */
export interface ClaudeResumeOptions {
  resume: string
  forkSession?: boolean
  resumeSessionAt?: string
  sessionId?: string
}

/** What a rewind will do: the fork to record and how many messages it drops. */
export interface ClaudeRewindPlan {
  fork: ClaudePendingFork
  eventsRemoved: number
}

/** What a message means for the query's caller. */
export interface ClaudeRunStep {
  /** Whether the caller gets the message. */
  deliver: boolean
  /** Start (over) or clear the busy-session timer; omitted: leave it. */
  ceiling?: 'arm' | 'clear'
}

/** The turn options a Claude session's settings come from. */
export interface ClaudeSessionInput {
  model?: string
  reasoningEffort?: string
  mode?: string
  workingDirectory?: string
  additionalDirectories?: Array<string>
  readOnlyDirectories?: Array<string>
  excludedTools?: Array<string>
  /** Names of the CoC tools offered this turn. */
  toolNames?: Array<string>
  systemMessage?: string
  /** `replace` replaces Claude Code's prompt; anything else appends. */
  systemMessageMode?: string
  dangerousCommandGuard?: boolean
  homeDir: string
  tempDir: string
  /** `process.platform`. */
  platform: string
}

/** A Claude Code session's fixed settings. */
export interface ClaudeSessionPlan {
  model?: string
  effort?: string
  /** `bypassPermissions` in autopilot, else `acceptEdits`. */
  permissionMode: string
  allowDangerouslySkipPermissions: boolean
  /** Ask mode's auto-approved tools (without `Bash` when the guard screens it). */
  askModeAllowedTools: Array<string>
  /** Ask mode with the guard on: shell calls go through the permission callback. */
  guardsAskModeShell: boolean
  additionalDirectories: Array<string>
  /** `Read(//<folder>/**)` per read-only folder (allowed tools). */
  readOnlyAllowRules: Array<string>
  /** `Edit(//<folder>/**)` per read-only folder (disallowed tools). */
  readOnlyDenyRules: Array<string>
  sandbox?: ClaudeWriteSandbox
  disallowedTools: Array<string>
  /** CoC's system text and whether it `replace`s or `append`s to Claude Code's. */
  systemPrompt?: string
  systemPromptMode?: string
}

/**
 * Whether the `PostToolUse` hook ends the turn: the main agent called
 * `suggest_follow_ups`.
 */
export declare function claudeStopsAfterTool(toolName: string | undefined | null, agentId: boolean): boolean

/**
 * One thing to do, in order. `kind` names it; the other fields are set as
 * each kind lists:
 * - `chunk`: `text` (reply text, already in the response).
 * - `sessionId`: `text` (the session id the CLI named).
 * - `inventory`: `json?` (the `init` frame; absent = inventory unavailable).
 * - `tool`: `json` (a `ToolEvent`), `args` (the call's recorded arguments).
 * - `backgroundTasks`: `json` (the `onBackgroundTasksChanged` summary).
 * - `retireLive`, `armDrainCap`, `armPostDrain`, `settle`.
 * - `fail`: `text` (the error).
 * - `compaction`: `json` (a `ProviderCompactionEvent`).
 * - `rateLimit`: `json` (the rate-limit info).
 * - `permissionDenied`: `json` (the frame).
 */
export interface ClaudeTurnOutput {
  kind: 'chunk' | 'sessionId' | 'inventory' | 'tool' | 'backgroundTasks' | 'retireLive' | 'armDrainCap' | 'armPostDrain' | 'settle' | 'fail' | 'compaction' | 'rateLimit' | 'permissionDenied'
  text?: string
  json?: string
  args?: string
}

/** The write sandbox of a chat with read-only folders. */
export interface ClaudeWriteSandbox {
  allowWrite: Array<string>
  denyWrite: Array<string>
}

/** The default efforts to save: those that name a model and an effort. */
export declare function cleanModelEffortsJson(effortsJson: string): string

/** Delete output files whose process is not in `process_ids`. */
export declare function cleanupOrphanOutputs(dataDir: string, processIds: Array<string>): Promise<number>

/** Drop `queue.json` entries whose process is not in `process_ids`. */
export declare function cleanupStaleQueueEntries(dataDir: string, processIds: Array<string>): Promise<number>

export declare function cleanWhisperOutput(stdout: string): string

/** Delete every metadata/token file pair for `serverUrl`; whether any went. */
export declare function clearCopilotMcpServerAuth(cacheDir: string, serverUrl: string): boolean

/** Forget every root's cached git reads (tests). */
export declare function clearRepoGitInfoCache(): void

/** `clearWorkspaceExecutionCaches`. */
export declare function clearWorkspaceExecutionCaches(): void

/**
 * How to launch `codex`: `command [...prefixArgs, 'app-server', '--listen',
 * 'stdio://']`. `env` is the whole environment; omitted, the server
 * inherits this process's.
 */
export interface CodexAppServerConnectionOptions {
  command: string
  prefixArgs: Array<string>
  env?: Record<string, string>
}

/**
 * `codex debug models` output as an `IModelInfo[]` JSON array. Throws when
 * the output is not JSON.
 */
export declare function codexCatalogModels(stdout: string): string

/** Thread options, in the SDK's `ThreadOptions` vocabulary. */
export interface CodexClientThreadOptions {
  model?: string
  workingDirectory?: string
  /** `sandbox` (default `danger-full-access`). */
  sandboxMode?: string
  /** `approvalPolicy` (default `never`). */
  approvalPolicy?: string
  /** `turn/start`'s `effort`. */
  modelReasoningEffort?: string
  /** A new thread's `baseInstructions`, in place of Codex's own. */
  baseInstructions?: string
  /** Start a new thread that Codex does not save (default false). */
  ephemeral?: boolean
}

/**
 * One thing a turn produced: `event` (`event` is exec-style event JSON),
 * `approval` (`event` is `{"approvalId","command","cwd"}` JSON; answer it
 * with `answerApproval`), then `done`, or `error` (`message`, what the turn throws). `done` or
 * `error` comes last, once.
 */
export interface CodexClientTurnOutput {
  kind: string
  event?: string
  message?: string
}

/**
 * A compaction's outcome: `unsupported` when the app-server has no
 * `thread/compact/start`, else the first (pre-compaction) and last token
 * totals seen.
 */
export interface CodexCompaction {
  unsupported: boolean
  firstTotal?: number
  latestTotal?: number
}

/**
 * Compact `threadId` on a fresh app-server (`thread/resume`, then
 * `thread/compact/start`). No deadline. Rejects with the error text.
 */
export declare function codexCompactThread(spawn: CodexAppServerConnectionOptions, threadId: string): Promise<CodexCompaction>

/**
 * One thing to do, in order. `kind` names it; `text` is set as each kind
 * lists:
 * - `sessionId`: the thread id.
 * - `inventory`: report the tool inventory as unavailable.
 * - `chunk`: reply text, already in the response.
 * - `tool`: a `ToolEvent` as JSON.
 * - `enrich`: a finished file change's `changes` (JSON array); pass the
 *   diff-enriched parameters to `enriched` before the next event.
 * - `fail`: the turn failed with this message.
 */
export interface CodexExecOutput {
  kind: 'sessionId' | 'inventory' | 'chunk' | 'tool' | 'enrich' | 'fail'
  text?: string
}

/** Resolved Codex store inputs. */
export interface CodexMcpOAuthStoreOptions {
  /** `$CODEX_HOME/.credentials.json`. */
  file: string
  /** `process.platform`; the keyring is read on `darwin` and `linux`. */
  platform: string
}

/**
 * The model id to send Codex; `null` for Codex's own default (no model,
 * `codex-default` / `provider-default`, Claude and Gemini ids).
 */
export declare function codexNormalizeModel(model?: string | undefined | null): string | null

/**
 * Plans a Codex thread's settings. Reads each skill folder for symlinked
 * skills (an unreadable folder has none).
 */
export declare function codexPlanThread(input: CodexThreadInput): CodexThreadPlan

/**
 * An `account/rateLimits/read` result (JSON text) as `IAccountQuotaResult`
 * JSON.
 */
export declare function codexRateLimitsQuota(resultJson: string): string

/**
 * `account/rateLimits/read` on a fresh app-server (10 s): the `result` as
 * JSON text, `null` when the answer had none. Rejects with the error text.
 */
export declare function codexReadRateLimits(spawn: CodexAppServerConnectionOptions): Promise<string | null>

/** One `compacted` record. */
export interface CodexRolloutCompaction {
  /** Byte offset of the `compacted` line: stable, so it doubles as an id. */
  offset: number
  tokensBefore?: number
  tokensAfter?: number
}

/** What one forward scan found. */
export interface CodexRolloutCompactionScan {
  compactions: Array<CodexRolloutCompaction>
  /** Byte offset just past the last whole line read. */
  endOffset: number
  /** Occupancy of the first `token_count` in the scanned range. */
  firstTokens?: number
  /** Occupancy of the last `token_count` in the scanned range. */
  lastTokens?: number
}

/** The newest `token_count` of a thread's rollout. */
export interface CodexRolloutContextUsage {
  /** `last_token_usage.total_tokens`: codex's canonical occupancy. */
  currentTokens: number
  /** `model_context_window`; absent when upstream reports null. */
  tokenLimit?: number
  /** The rollout file it was read from (for the caller's cache). */
  rolloutPath: string
}

/** A file's size in bytes, or `null` when it cannot be read. */
export declare function codexRolloutSize(rolloutPath: string): Promise<number | null>

/**
 * The thread config of a text-only request as JSON, with the MCP servers of
 * `<codexHome>/config.toml` turned off.
 */
export declare function codexTextOnlyConfig(codexHome: string): Promise<string>

/** The turn options a Codex thread's settings come from. */
export interface CodexThreadInput {
  model?: string
  reasoningEffort?: string
  workingDirectory?: string
  skillDirectories?: Array<string>
  additionalDirectories?: Array<string>
  homeDir: string
  /** `process.platform`. */
  platform: string
}

/**
 * A Codex thread's settings. `skipGitRepoCheck`, `approvalPolicy`,
 * `sandboxMode` and `networkAccessEnabled` are always the same.
 */
export interface CodexThreadPlan {
  model?: string
  workingDirectory?: string
  /**
   * Skill folders, the real folders behind their symlinked skills, the
   * caller's extra folders, then `~/.coc` unless one of them is it.
   */
  additionalDirectories: Array<string>
  modelReasoningEffort?: string
  approvalPolicy: 'never'
  sandboxMode: 'danger-full-access'
}

/** One Codex item as a CoC tool call. */
export interface CodexToolCall {
  id: string
  toolName: string
  /** Tool parameters as JSON text. */
  parameters: string
  /** Set when the call succeeded and produced output. */
  result?: string
  /** Set when the call failed. */
  error?: string
  /**
   * A completed, successful file change: replace `parameters` with the
   * diff-enriched `changes`.
   */
  enrichChanges: boolean
}

/** What a Codex `item/*` notification's item means to CoC. */
export interface CodexToolItemView {
  /** The item is Codex's `todo_list` (never a tool call). */
  todoList: boolean
  /**
   * A todo list's `[{ text, completed }]` entries as JSON text; absent
   * without an id or entries.
   */
  todoItems?: string
  /**
   * The phase after promotion: an `updated` item with a final status
   * counts as completed.
   */
  completed: boolean
  /** The tool call, absent for items that are not one. */
  tool?: CodexToolCall
}

/**
 * Codex has no system-prompt option, so the system message goes in front of
 * the prompt; file attachments that are not supported images are dropped.
 */
export declare function codexTurnInput(prompt: string, systemMessage: string | undefined | null, filePaths: Array<string>): CodexTurnInput

/**
 * A Codex turn's input: the prompt with the system message in front, and
 * the attached images Codex can read.
 */
export interface CodexTurnInput {
  text: string
  imagePaths: Array<string>
}

/** The de-duplicated workflow runs the failing checks' `detailsUrl`s name, in order. */
export declare function collectFailingCiRuns(detailsUrls: Array<string | undefined | null>): Array<NativeGithubActionsRun>

/** Index-based merge plan so host-specific fields and references stay in JS. */
export declare function collectToolCallMergePlan(turnsJson: string): Array<ToolCallMergePlan>

/**
 * The prompt of an Ask AI request about a comment on a document or, when
 * `diff`, on a diff.
 */
export declare function commentAskAiPromptJson(diff: boolean, commentJson: string, bodyJson: string): string

/**
 * The queue input of a resolve chat; attached files resolve with
 * `path.win32` when `win32`, else `path.posix`, against `cwd` for a
 * relative root.
 */
export declare function commentResolutionTaskInputJson(runJson: string, win32: boolean, cwd: string): string

export interface CommentsConfig {
  version: number
  comments: Array<MarkdownComment>
  settings?: CommentsSettings
}

export interface CommentSelection {
  startLine: number
  startColumn: number
  endLine: number
  endColumn: number
}

export interface CommentsSettings {
  showResolved: boolean
  highlightColor: string
  resolvedHighlightColor: string
  aiSuggestionHighlightColor: string
  aiClarificationHighlightColor: string
  aiCritiqueHighlightColor: string
  aiQuestionHighlightColor: string
}

export interface CommitChatContext {
  commitHash: string
  commitMessage?: string
}

/** The compact type label of one property schema given as JSON text. */
export declare function compactLlmToolParamTypeJson(propJson: string): string

export declare function comparePullRequestsByCreatedDesc(a: PullRequestSortFacts, b: PullRequestSortFacts): number

/** Count a finished tick: outcome `ignored`, `paused` or `reschedule`. */
export declare function completeCronTick(cron: NativeCronEntry, success: boolean, nowMs: number): NativeCronChange

export declare function composeGitWorkingTreePatch(outputs: Array<string>, maxLines?: number | undefined | null, headings?: boolean | undefined | null): Promise<PatchResult>

export declare function composeRefreshScope(originalScope?: string | undefined | null): string

/**
 * Each assistant turn priced at the model active for it (the last one a
 * user turn named, else `defaultModel`); undefined when no turn has usage.
 */
export declare function computeConversationCostEstimate(turns: Array<CostTurnInput>, defaultModel?: string | undefined | null): ConversationCostEstimate | null

/** Reconnect delay for attempt `index`, jittered ±20% by `random` in `[0, 1)`. */
export declare function computeDevTunnelBackoffMs(index: number, random: number): number

export declare function computeRemoteHash(raw: string): string

/**
 * `ws-v2-<hash>` for a repository root on the machine named `rawHostname`
 * (this platform's path rules).
 */
export declare function computeWorkspaceId(rawHostname: string | undefined | null, rootPath: string): string

/** Runs one operation (`op` names it; see `config_file::run`). */
export declare function configFileRun(opJson: string): string

/**
 * The next page token after a store page that started at `offset`, returned
 * `returned` rows and says whether more follow; empty when paging ends.
 */
export declare function continuePage(offset: number, returned: number, hasMore: boolean): string

/** A conversation's cost. */
export interface ConversationCostEstimate {
  actualUsdCost?: number
  estimatedUsdCost: number
  displayedUsdCost?: number
  displayedUsdCostSource?: AgentCostSource
  costBreakdown: TokenCostBreakdown
  pricingSource?: string
  unpricedTurnCount: number
  pricingUnavailable: boolean
}

/** `reply`, `tools-only` (success with an empty reply) or `no-response`. */
export declare function copilotAnswerOutcome(responseIsEmpty: boolean, turnCount: number): 'reply' | 'tools-only' | 'no-response'

/**
 * One thing the CLI did, in order. `kind` names it:
 * - `notification`: `method`, `params` (JSON text).
 * - `request`: `requestId` (the JSON text to answer with), `method`,
 *   `params`; answer with `respond` or `respondError`.
 * - `response`: `id` (from `request`), then `result` (JSON text) or
 *   `errorCode`, `errorMessage`, `errorData?` (JSON text).
 * - `closed`: `reason`; it comes last, once, and fails every request still
 *   waiting.
 */
export interface CopilotCliEvent {
  kind: 'notification' | 'request' | 'response' | 'closed'
  method?: string
  params?: string
  requestId?: string
  id?: number
  result?: string
  errorCode?: number
  errorMessage?: string
  errorData?: string
  reason?: string
}

/**
 * How to start the CLI. `args` come before `--headless --no-auto-update
 * --stdio`; `env` is the whole environment (omitted: this process's).
 */
export interface CopilotCliLaunch {
  command: string
  args: Array<string>
  cwd?: string
  env?: Record<string, string>
}

/** What the caller decides about an imported chat. */
export interface CopilotCliNewChat {
  id: string
  workspaceId: string
  workingDirectory?: string
  nowMs: number
}

/** One session the Copilot CLI started on this machine. */
export interface CopilotCliSession {
  id: string
  /** The CLI's summary or name, else the first user message, on one line. */
  title: string
  /** Folder the session started in (its git root when known). */
  folder: string
  branch?: string
  /** Milliseconds since the epoch. */
  createdAtMs?: number
  updatedAtMs: number
}

export interface CopilotCliSessionPage {
  sessions: Array<CopilotCliSession>
  total: number
}

/** Which of a repo's sessions to list. */
export interface CopilotCliSessionQuery {
  /** The repo's root folder. */
  root: string
  /** Sessions that already are chats of the repo. */
  hidden: Array<string>
  /** Only sessions started in the root or below it. */
  repoFolderOnly?: boolean
  /** Text the title or folder contains. */
  query?: string
  offset?: number
  /** 50 by default, at most 200. */
  limit?: number
}

/** What `ensureCopilotFolderTrusted` did. */
export interface CopilotFolderTrust {
  /** The folder as stored and compared. */
  folder: string
  /** `false`: it was already listed and the file was not touched. */
  added: boolean
}

/** The built-in model bindings, as JSON. */
export declare function copilotHttpDefaultBindings(): string

/** A configured MCP server, for the OAuth probe. */
export interface CopilotMcpServerFacts {
  name: string
  /** The config's `type`. */
  kind?: string
  /** The host's auth router owns it. */
  routed: boolean
}

/** `use` the effective servers, `disable` (send `{}`) or `omit` the field. */
export declare function copilotMcpServersChoice(effectiveCount: number, explicitEmpty: boolean): 'use' | 'disable' | 'omit'

/**
 * `account.getQuota`'s result (JSON text) with each `remainingPercentage`
 * as a clamped 0-1 fraction (`null` where `Number()` gives `NaN`).
 */
export declare function copilotNormalizeAccountQuota(rawJson: string): string

/** Remote servers to probe for OAuth, in order. */
export declare function copilotOauthProbeServers(servers: Array<CopilotMcpServerFacts>): Array<string>

/** Who answers a permission request. */
export declare function copilotPermissionRoute(isCocTool: boolean, hasReadOnlyDirectories: boolean, requestsSandboxBypass: boolean): 'approve-once' | 'reject' | 'handler'

export declare function copilotPlanSession(facts: CopilotRequestFacts): CopilotSessionPlan

/**
 * One request's choices. Extra roots are resolved here against the working
 * directory (Node's `path.resolve`).
 */
export interface CopilotRequestFacts {
  hasModel: boolean
  hasReasoningEffort: boolean
  streaming: boolean
  hasChunkCallback: boolean
  /**
   * The request's working directory; relative roots resolve against it,
   * else against this process's working directory.
   */
  workingDirectory?: string
  /** `additionalDirectories` as given; absent when not given. */
  additionalDirectories?: Array<string>
  /** `readOnlyDirectories` as given; absent when not given. */
  readOnlyDirectories?: Array<string>
  hasPluginDirectories: boolean
  /** `loadDefaultMcpConfig !== false`. */
  loadDefaultMcp: boolean
  /** `mcpServers` was given (even `{}`). */
  hasExplicitMcp: boolean
  /** CoC's data folder (`~/.coc`). */
  cocHome: string
  /** `os.tmpdir()`. */
  tempDir: string
  /** `process.platform`. */
  platform: string
}

/** The read-only sandbox (`options.update({ sandboxConfig })`). */
export interface CopilotSandboxPolicy {
  readwritePaths: Array<string>
  readonlyPaths: Array<string>
}

/** How the session is set up. */
export interface CopilotSessionPlan {
  /** Model and effort go through `setModel` after the session exists. */
  setModelAfterCreate: boolean
  streaming: boolean
  /** Absent: leave `instructionDirectories` out. */
  instructionDirectories?: Array<string>
  /** `permissions.paths.add`, in order. */
  allowPaths: Array<string>
  sandbox?: CopilotSandboxPolicy
  /** `options.update({ installedPlugins: [] })`. */
  isolatePlugins: boolean
  /** Read the effective MCP config. */
  loadMcp: boolean
}

/** `<copilot home>/session-state`; `copilot_home` is `COPILOT_HOME`. */
export declare function copilotSessionStateDir(home: string, copilotHome?: string | undefined | null): string

/**
 * The token the CLI stored for its selected account, or `null` without one.
 * Throws when the config cannot be read or its credentials are malformed.
 */
export declare function copilotStoredToken(configPath: string): string | null

/** What `usage` costs at a model's Copilot rates. */
export interface CopilotTokenCostBreakdown {
  inputUsd: number
  cachedInputUsd: number
  cacheWriteUsd: number
  outputUsd: number
  totalUsd: number
  pricingSource: string
}

/** The token counts a cost needs. */
export interface CopilotTokenCounts {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

/**
 * One thing to do, in order. `kind` names it; the other fields are set as
 * each kind lists:
 * - `chunk`: `text`.
 * - `activity`, `startGrace`, `cancelGrace`, `backgroundTasks`, `readTodos`.
 * - `toolStart`: `id?`, `name?` (bare for CoC's tools), `parentId?`,
 *   `json?` (`data.arguments` as JSON text).
 * - `toolComplete`: `id?`, `success`, `json?` (`data.result` as JSON text),
 *   `error?`, `parentId?`.
 * - `toolProgress`: `id`, `text?` (the progress message).
 * - `compaction`: `json` (a `ProviderCompactionEvent`).
 * - `contextUsage`: `json` (a `MidTurnTokenUsage`).
 * - `settle`: `text` (the response), `json?` (`TokenUsage`), `turnCount`,
 *   `id?` (the first `user.message` event id).
 * - `fail`: `error`.
 */
export interface CopilotTurnOutput {
  kind: 'chunk' | 'activity' | 'startGrace' | 'cancelGrace' | 'toolStart' | 'toolComplete' | 'toolProgress' | 'compaction' | 'contextUsage' | 'backgroundTasks' | 'readTodos' | 'settle' | 'fail'
  text?: string
  id?: string
  name?: string
  parentId?: string
  json?: string
  success?: boolean
  error?: string
  turnCount?: number
}

/** Whether the turn takes the streaming path. */
export declare function copilotUsesStreaming(streaming: boolean, hasChunkCallback: boolean, timeoutMs: number): boolean

/** One stored turn, as much as a cost needs. */
export interface CostTurnInput {
  role: string
  /** The model a user turn asked for (strings only). */
  model?: string
  tokenUsage?: PartialTokenUsage
}

export declare function countScheduleRuns(database: NativeDatabaseHandle): number

export declare function createAnchorData(content: string, startLine: number, endLine: number, startColumn: number, endColumn: number, options?: AnchorMatchConfig | undefined | null): BaseAnchorData

/** `createEmptyKustoState`: the blank state as JSON text. */
export declare function createEmptyKustoState(seedJson?: string | undefined | null): string

/**
 * Create a notebook, section, or page. `kind` is `notebook`, `section` or
 * `page`; a page gets `.md` appended when it is missing.
 */
export declare function createNotesEntry(root: string, path: string, kind: string, options: NotesEntryOptions): Promise<NotesCreatedEntry>

export interface CreatePrErrorInfo {
  isAuthRefusal: boolean
  errorText: string
  transientAutoMergeFailure: boolean
  /** The `autoMerge` result for this failure after `attempts` tries, as JSON. */
  autoMergeFailureJson: string
}

export declare function createTaskFile(repo: TaskRepoRequest, folder: string, name: string, docType?: string | undefined | null): Promise<TaskItemPath>

export declare function createTaskFolder(repo: TaskRepoRequest, parent: string, name: string): Promise<TaskItemPath>

/** What a tick of a cron in this state does. */
export declare function cronTickAction(input: NativeCronTickInput): NativeCronTickAction

/** The verdict on one shell command. */
export interface DangerousCommandVerdict {
  /**
   * True when a built-in rule matched. The other fields are present only
   * then.
   */
  matched: boolean
  /** Stable rule identifier — what an approve-for-session decision remembers. */
  ruleId?: string
  /** Human-readable reason, shown in the approval prompt. */
  description?: string
  /**
   * The `;`/`&&`/`||`/`|`/newline-separated segment that matched, or the
   * whole command for a rule defined by the pipe itself.
   */
  matchedSegment?: string
}

export interface DashboardChatReference {
  serverIdentity: string
  workspaceId: string
  processId: string
  artifactPath?: string
}

/** Runs one operation (`op` names it; see `decisions::run`). */
export declare function decisionRun(opJson: string): string

/** Decode a base64 data URL; only an image one with `images_only`. */
export declare function decodeDataUrl(dataUrl: string, imagesOnly: boolean): DecodedDataUrl | null

/** A decoded data URL. `extension` is set for images. */
export interface DecodedDataUrl {
  mimeType: string
  extension?: string
  buffer: Buffer
}

/**
 * `security -w` prints binary-safe values as bare hex; decode hex that
 * decodes to a JSON object, return anything else as is.
 */
export declare function decodeKeychainValue(value: string): string

export declare function defaultAnchorMatchConfig(): AnchorMatchConfig

/** `<computer-name>-<suffix>` (suffix default `coc`). */
export declare function defaultDevTunnelId(computerName: string, suffix?: string | undefined | null): string

/**
 * Runs one step (`op` names it; see `delegation::run`). Answers `{ value }`,
 * or `{ refused }` with the message or the issues to throw. Operations can
 * hold a request's private secret, so an error never quotes one.
 */
export declare function delegationRun(opJson: string): string

export declare function deleteAllScheduleRuns(database: NativeDatabaseHandle): void

/** Delete an entry, its comments sidecar, and its place in the parent's order. */
export declare function deleteNotesEntry(root: string, path: string, options: NotesEntryOptions): Promise<NotesDeleteResult>

/** Delete every `*.yaml` in `dir`, then `dir` unless other files remain. */
export declare function deleteRepoScheduleYamls(dir: string): Promise<void>

/** Delete `<dir>/<id>.yaml`; a missing file is fine. */
export declare function deleteScheduleYaml(dir: string, id: string): Promise<void>

/** Delete a downloaded model file. False while it is downloading. */
export declare function deleteWhisperModel(dataDir: string, model: string): boolean

/** Deletes the artifacts of a workspace that is being deleted. */
export declare function deleteWorkspaceArtifacts(dataDir: string, workspaceId: string): void

/** The cached URL with `port` swapped in (kept when absent). */
export declare function deriveDevTunnelPublicUrl(knownUrl?: string | undefined | null, port?: number | undefined | null): string | null

/** The prompt's `<attached_file>` blocks for these files. */
export declare function describeAttachments(texts: Array<AttachedTextFile>, binaries: Array<AttachedBinaryFile>): string

/**
 * A short English summary of `expr`, or `expr` unchanged when it has no
 * common shape. Never throws.
 */
export declare function describeCronExpression(expr: string): string

/** How a Teams desktop result part names its receipt. */
export declare function desktopResultLabel(receipt: string): string

export declare function desktopResultMarker(teams: boolean, text: string): NativeDesktopResultMarker | null

export declare function detectEmphasis(text: string): MarkdownEmphasis

export declare function detectHeadingLevel(line: string): number

/** Ids of the candidates the workspace appears to use, in candidate order. */
export declare function detectLanguageServerLanguages(workspaceRoot: string, candidates: Array<LanguageServerDetectionCandidate>, maxDepth?: number | undefined | null, maxEntries?: number | undefined | null): Array<string>

export declare function detectLineType(line: string, inCodeBlock: boolean): 'heading' | 'blockquote' | 'unordered-list' | 'ordered-list' | 'task-list' | 'horizontal-rule' | 'code-fence-start' | 'code-fence-end' | 'table-row' | 'paragraph' | 'empty'

/** Positive creation evidence only; at most one PR per tool call. */
export declare function detectPullRequestsInToolGroup(callsJson: string, options?: PullRequestDetectionOptions | undefined | null): Array<DetectedPullRequest>

/**
 * Every place the CLI is looked for, in order: each `PATH` directory, then
 * `~/.coc/bin`. `windows` selects `devtunnel.exe` and the `;` delimiter.
 */
export declare function devTunnelCliCandidates(pathValue: string, homeDir: string, windows: boolean): Array<string>

/** The captured result of one `devtunnel` invocation. */
export interface DevTunnelCliResult {
  /** Exit code; `-1` when the process produced none. */
  exitCode: number
  stdout: string
  stderr: string
  spawnError?: DevTunnelSpawnError
}

/**
 * The file's bytes for a valid config given as JSON text, or the
 * validation error.
 */
export interface DevTunnelConfigFormat {
  text?: string
  error?: string
}

/** A validated `desktop-devtunnel.json`, or the reason it is not one. */
export interface DevTunnelConfigParse {
  tunnelId?: string
  enabled?: boolean
  version?: number
  publicUrl?: string
  /** Set when the text is not a valid config; the other fields are absent. */
  error?: string
}

/**
 * The outcome of reconciling the HTTP binding: `ok` with `port`, or a
 * failure `category` with a concise `message` and bounded `detail`.
 */
export interface DevTunnelConfigureResult {
  ok: boolean
  port?: number
  category?: string
  message?: string
  detail?: string
}

/** The default user-facing message for a failure category. */
export declare function devTunnelErrorMessage(category: string): string

/**
 * One host event. `kind` is `"output"` (with `data`) or `"exit"` (with
 * `code`, or `signal` such as `"SIGKILL"` on Unix).
 */
export interface DevTunnelHostEvent {
  kind: string
  data?: string
  code?: number
  signal?: string
}

/** The canonical URL for `port` in `devtunnel port list` output. */
export declare function devTunnelPortListUrl(output: string, port: number): string | null

/** A public URL's parts. */
export interface DevTunnelPublicUrlParts {
  code: string
  port: number
  cluster: string
}

/**
 * Given the results of the commands run so far, the next reconcile command
 * or the outcome: create-or-reuse the tunnel, then keep exactly one HTTP
 * binding on `port`.
 */
export declare function devTunnelReconcileStep(tunnelId: string, port: number, results: Array<DevTunnelCliResult>): DevTunnelReconcileStep

/** The next reconcile step: `args` to run, or the final `result`. */
export interface DevTunnelReconcileStep {
  args?: Array<string>
  result?: DevTunnelConfigureResult
}

/** One reconnect delay and its one-based attempt number. */
export interface DevTunnelReconnectDelay {
  delayMs: number
  attempt: number
}

/**
 * The single HTTP port in a `port list` result; `null` when the call failed
 * or there is not exactly one.
 */
export declare function devTunnelSingleHttpPort(result: DevTunnelCliResult): number | null

/** Why a command produced no exit code (Node's `execFile` error). */
export interface DevTunnelSpawnError {
  /**
   * `ENOENT`, `EACCES`, `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`; absent for a
   * timeout or a signal.
   */
  code?: string
  message: string
}

export declare function devTunnelUrlMatchesPort(url: string, port: number): boolean

export interface DiffComment {
  id: string
  context: DiffCommentContext
  scope?: 'file'
  selection?: DiffCommentSelection
  selectedText: string
  comment: string
  status: 'open' | 'resolved' | 'pending'
  createdAt: string
  updatedAt: string
  author?: string
  tags?: Array<string>
  replies?: Array<DiffCommentReply>
  aiResponse?: string
  ephemeral?: boolean
}

export interface DiffCommentContext {
  repositoryId: string
  filePath: string
  oldRef: string
  newRef: string
  commitHash?: string
}

/** The target key of a diff's comments. */
export declare function diffCommentKey(repositoryId: string, oldRef: string, newRef: string, filePath: string): string

export interface DiffCommentReply {
  id: string
  author: string
  text: string
  createdAt: string
  isAI?: boolean
}

/** A diff comment as a resolve prompt item. */
export declare function diffCommentResolveItemJson(commentJson: string): ResolveCommentItem

export interface DiffCommentSelection {
  diffLineStart: number
  diffLineEnd: number
  side: 'added' | 'removed' | 'context'
  oldLineStart?: number
  oldLineEnd?: number
  newLineStart?: number
  newLineEnd?: number
  startColumn: number
  endColumn: number
}

/** Word runs the user changed between what was dictated and what was sent. */
export declare function diffDictationFixes(dictated: string, sent: string): Array<VoiceLearnedFix>

/**
 * `{ events, snapshot }` (JSON text) for one poll. `previousJson` is the
 * snapshot map and `pageJson` the items, as JSON text.
 */
export declare function diffRepoEventItems(kind: string, repo: string, previousJson: string, pageJson: string, newSince: string, nowMs: number): string

/** `DiscoveredCanvasExtension` as the folder scan finds it. */
export interface DiscoveredCanvasExtensionEntry {
  extensionKey: string
  name: string
  ownerWorkspaceId: string
  extensionPath: string
  cwd: string
  description?: string
  contentHash: string
}

/** The existing task folders of a workspace with their opaque ids. */
export declare function discoverTaskDerivedNotesRoots(dataDir: string, workspaceId: string, workspaceRoot?: string | undefined | null, win32?: boolean | undefined | null): Array<NativeTaskDerivedNotesRoot>

/** `buildDreamDedupFingerprint`. */
export declare function dreamsBuildDedupFingerprint(category: string, observedPattern: string, recommendation: string): string

/** The idle check's decision from what the caller read. */
export declare function dreamsCheckIdleReadiness(inputJson: string): string

/** `prefilterDreamCandidate` as JSON: `{ accepted, candidate | reasons }`. */
export declare function dreamsPrefilterCandidate(inputJson: string): string

/** The run and scheduler limits. */
export declare function dreamsResolveLimits(inputJson: string): string

/**
 * js-yaml's `dump(value, { lineWidth })` for a value given as JSON text;
 * `lineWidth` -1 never folds.
 */
export declare function dumpYaml(json: string, lineWidth: number): string

/** An earlier resume of the chat. */
export interface EarlierRestartResume {
  attempt: number
  fired: boolean
  /** Its wakeup was still waiting and is now cancelled. */
  wakeupCancelled: boolean
  /** The saved wakeup's status otherwise. */
  wakeupStatus?: string
}

/** `JSON.stringify` of the registry without the tools of features that are off. */
export declare function effectiveLlmToolRegistryJson(flagsIn?: LlmToolRegistryFlags | undefined | null): string

/** A staged "effective skills" folder (`core::skills::effective`). */
export interface EffectiveSkillsFolder {
  /** The staged folder: one subfolder per winning skill. */
  root: string
  /** Claude plugin folder holding the project and Global winners, when there are any. */
  claudePlugin?: string
  /** Skill folders of plugins that lost a name to a higher layer. */
  shadowedPluginSkills: Array<string>
}

/** The real path of an HTML file that may be shown in a sandboxed frame. */
export declare function embeddableHtmlFile(workspace: PreviewRequest, path: string, home: string): Promise<string>

/** `emptyReviewProgress` as JSON text. */
export declare function emptyReviewProgressJson(repoId: string, prId: string, headSha: string): string

/** A filesystem-safe directory name for a root path. */
export declare function encodeRootPath(rootPath: string): string

/**
 * Add `folder` to `trusted_folders` unless it is listed. Throws when the
 * file cannot be written.
 */
export declare function ensureCopilotFolderTrusted(configPath: string, folder: string): CopilotFolderTrust

/** Escape every HTML special character. */
export declare function escapeTeamsHtml(text: string): string

/** Escape Markdown punctuation in plain text sent as Markdown. */
export declare function escapeTeamsMarkdown(text: string): string

/**
 * Cost of `usage` on `modelId` at Copilot's published per-token rates, or
 * undefined for a model without a price.
 */
export declare function estimateCopilotTokenCost(modelId: string, usage: CopilotTokenCounts): CopilotTokenCostBreakdown | null

/**
 * Evaluate one tick of a `ci-failure` monitor: the decision, or the one
 * fact it needs first (see `core::triggers::evaluator`).
 */
export declare function evaluateCiFailure(input: NativeCiEvaluationInput): NativeCiEvaluationStep

/**
 * Whether a file can go to Claude as a base64 image block (content first,
 * extension as the fallback, 10 MB limit); `null` when it is not an image at
 * all.
 */
export declare function evaluateClaudeImageFile(filePath: string): ClaudeImageFileEvaluation | null

/** `normaliseExcalidrawScene`: the pretty-printed scene, or an error. */
export interface ExcalidrawSceneResult {
  ok: boolean
  content?: string
  error?: string
}

/**
 * Run `git -C <repoRoot> <args>` and resolve with its trimmed stdout.
 *
 * No shell is involved, so arguments containing spaces need no quoting. A
 * non-zero exit, a timeout, or output past the buffer cap all reject with
 * `git <args> failed: <stderr>`.
 */
export declare function execGit(args: Array<string>, repoRoot: string, options?: GitExecOptions | undefined | null): Promise<string>

/** `applyLlmToolPreferences` on tool names. */
export declare function executorApplyLlmToolPreferences(addons: Array<ExecutorToolAddon>, disabled?: Array<string> | undefined | null): ExecutorToolPreferences

/** The ask_user conflict error text, if any. */
export declare function executorAskUserConflict(toolNames: Array<string> | undefined | null, nativeCallback: boolean): string | null

/** The browser mode note. */
export declare function executorBrowserModePrompt(guidance?: string | undefined | null): string

/** Whether a prompt holds the `/browser` command. */
export declare function executorBrowserModeRequested(query: string): boolean

/**
 * `buildConversationHandoff` on `{ turns?, cutoffTurnIndex?, targetProvider,
 * contextWindow?, extendedBudget? }` (turns slimmed by the wrapper).
 */
export declare function executorBuildConversationHandoff(inputJson: string): string | null

/** One installed canvas extension. */
export interface ExecutorCanvasExtension {
  extensionKey: string
  description?: string
}

/** `CHAT_IMAGE_FAILURE_TEXT` as JSON. */
export declare function executorChatImageFailureText(): string

/** Indexes of the image file attachments. */
export declare function executorChatImageIndexes(attachments: Array<ExecutorImageAttachment>): Array<number>

/**
 * `shouldInjectChatStyle`, on the slimmed context and turns
 * (`chat_style::should_inject`).
 */
export declare function executorChatStyleShouldInject(selected: string, block: string | undefined | null, canResumeSession: boolean, contextJson: string, contextBlock: string | undefined | null, turnsJson: string, openings: Array<string>, compactionJson: string): boolean

/**
 * Cleans a turn's attachment temp folder, keeping its images. Synchronous
 * like the `fs.*Sync` code it replaced: callers rely on the folder being
 * clean when it returns. `true` when the folder could not be listed.
 */
export declare function executorCleanupChatAttachmentTempDir(cwd: string, tempDir: string, attachments: Array<ExecutorImageAttachment>, images: Array<string | undefined | null>): boolean

/**
 * The `CHAT_IMAGE_FAILURE_TEXT` key refusing images for a Copilot model, if
 * any. `model_json` is `{ id, vision }` of the catalog entry.
 */
export declare function executorCopilotImageModelFailure(modelId?: string | undefined | null, modelJson?: string | undefined | null): string | null

/** The handoff's constants and the web search guidance suffix, as JSON. */
export declare function executorDecisionConstants(): string

/**
 * The dream run ids a result's `processes` names (JSON), when the metadata
 * has a `dream` object (JSON) to put them on.
 */
export declare function executorDreamProcessIds(dreamJson?: string | undefined | null, processesJson?: string | undefined | null): ExecutorDreamProcessIds | null

/** The dream run ids a result names. */
export interface ExecutorDreamProcessIds {
  analyzerProcessId?: string
  criticProcessId?: string
}

/** `estimateHandoffTokens`. */
export declare function executorEstimateHandoffTokens(text: string): number

/** The error of a follow-up that ended `failed` or `cancelled`. */
export declare function executorFollowUpFailure(status?: string | undefined | null, errorJson?: string | undefined | null): string | null

/**
 * The `globalDisabledSkills` of a parsed `preferences.json` (JSON text), as
 * JSON; the strict check's failure throws its message.
 */
export declare function executorGlobalDisabledSkills(prefsJson: string, strict: boolean): string

/** `conversationHandoffOmittedHistory`. */
export declare function executorHandoffOmittedHistory(handoff?: string | undefined | null): boolean

/** `resolveHandoffTokenBudget`. */
export declare function executorHandoffTokenBudget(contextWindow: number | undefined | null, extended: boolean): number

/** One attachment: its `type` (when a string) and `String(path)`. */
export interface ExecutorImageAttachment {
  kind?: string
  path: string
}

/** Whether a string is shaped like an absolute plan file path. */
export declare function executorIsPlanFilePath(value: string): boolean

/** Whether a status is terminal. */
export declare function executorIsTerminalStatus(status: string): boolean

/** The token fields a finished turn writes, as JSON. */
export declare function executorLifecycleTokenUpdates(currentJson: string, usageJson?: string | undefined | null): string

/** The approval gate's fixed texts and limits, as JSON. */
export declare function executorLlmToolApprovalConstants(): string

/** The approval card's label for a tool. */
export declare function executorLlmToolApprovalLabel(toolName: string): string

/** The tools of a turn the approval gate holds. */
export declare function executorLlmToolGatedTools(approvalRequired: Array<string>, toolNames: Array<string>): Array<string>

/** `[...new Set([...(existing ?? []), ...extra])]` on JSON arrays. */
export declare function executorMergeSkillNames(existingJson: string | undefined | null, extraJson: string): string

/** `resolvePersistedReasoningEffort` on the config's `models` block. */
export declare function executorPersistedReasoningEffort(provider: string, modelId?: string | undefined | null, modelsJson?: string | undefined | null): string | null

/**
 * Whether an orchestrator's thread list goes out in full, on `{ state?,
 * sessionCarriesHistory, turns, compaction? }` (turns slimmed).
 */
export declare function executorProjectThreadsDigestFull(inputJson: string): boolean

/** `buildChatTurnSystemMessage(input)`: the chat-turn steps, built. */
export declare function executorPromptsBuildChatTurnSystemMessage(inputJson: string): Promise<string | null>

/** Builds a system message from recorded builder steps (`[{ op, … }]`). */
export declare function executorPromptsBuildSystemMessage(opsJson: string): Promise<string | null>

/** Runs one synchronous prompt operation (see `executors::call`). */
export declare function executorPromptsCall(op: string, argsJson: string): string | null

/** The text constants, as a JSON object keyed by their old names. */
export declare function executorPromptsConstants(): string

/**
 * The turn's reasoning effort and Copilot context tier. `input_json` is
 * `{ provider, modelId?, model?, requestedEffort?, lowestEffort, models? }`.
 */
export declare function executorResolveTurnReasoning(inputJson: string): string

/** The first `.plan.md` the `tool-complete` tool calls (JSON array) created. */
export declare function executorScanForPlanFile(toolCallsJson: string): string | null

/**
 * The status a finished (`success`) or failed (`failure`) turn settles in;
 * `null` when the process is already terminal.
 */
export declare function executorSettledStatus(outcome: string, currentStatus: string | undefined | null, cancelRequested: boolean): string | null

/**
 * `resolveEffectiveSkillPaths(args)` with `homedir` and `bundledDir` filled
 * in by the wrapper: the diagnostic entries as JSON.
 */
export declare function executorSkillEffectivePaths(inputJson: string): Promise<string>

/**
 * The `OneDrive*` roots in a CloudStorage folder: `{ names }`, or
 * `{ code, message }` with Node's error code and text when it cannot be
 * listed.
 */
export declare function executorSkillOnedriveRoots(cloudStorageDir: string): Promise<string>

/**
 * The unified skill resolution: `{ dataDir, projectDirs, pluginDirs,
 * globalDirs, disabledSkills }` in, `{ staged, shadowed }` out; rejects with
 * the staging failure.
 */
export declare function executorSkillUnified(inputJson: string): Promise<string>

/** A model's title answer, cleaned. */
export declare function executorTitleClean(text: string): string

/** `deriveScriptTitle(script)`. */
export declare function executorTitleDeriveScriptTitle(script: string): string

/** The title policy for a chat of `provider`; `null` for one with none. */
export declare function executorTitleGenerationPolicy(provider: string): ExecutorTitlePolicy | null

/** The error for a title made with another model than the one asked for. */
export declare function executorTitleModelMismatch(effectiveModel: string | undefined | null, expected: string): string | null

/** The provider that names a chat, with its title model (and effort). */
export interface ExecutorTitlePolicy {
  provider: string
  model: string
  reasoningEffort?: string
}

/** The prompt asking a model for a chat title. */
export declare function executorTitlePrompt(firstUser: string, firstAssistant: string): string

/** One addon of `applyLlmToolPreferences`. */
export interface ExecutorToolAddon {
  toolNames: Array<string>
  suffix: string
}

/**
 * The ledger entries (JSON array) of a live timeline and, for the `any`
 * scope, the stored turns' timelines.
 */
export declare function executorToolLedgerList(liveJson: string, storedJson?: string | undefined | null, excludeIdJson?: string | undefined | null): string

/** Which tools each addon keeps, and the tool guidance. */
export interface ExecutorToolPreferences {
  masks: Array<Array<boolean>>
  toolGuidance: string
}

/** The project thread guidance constants by their old names, as JSON. */
export declare function executorTurnGuidance(): string

/** The turn's tool guidance and prompt prefix. */
export declare function executorTurnText(input: ExecutorTurnTextInput): ExecutorTurnText

/** A turn's tool guidance and prompt prefix. */
export interface ExecutorTurnText {
  toolGuidance: string
  browserPrompt: string
}

/** What a turn's tool guidance and prompt prefix are made of. */
export interface ExecutorTurnTextInput {
  baseGuidance: string
  canvasExtensions?: Array<ExecutorCanvasExtension>
  orchestrator: boolean
  projectChat: boolean
  projectThread: boolean
  toolNames: Array<string>
  orchestratorGuidance: string
  threadResolveToolName: string
  threadResolveGuidance: string
  projectThreadsDigest: string
  browserPrompt: string
}

export declare function executorUnifiedSkillLayers(projectDirs: Array<string>, pluginDirs: Array<string>, globalDirs: Array<string>, globalEnabled: boolean): ExecutorUnifiedSkillLayers

/** The unified project > plugin > Global layers. */
export interface ExecutorUnifiedSkillLayers {
  pluginDirs: Array<string>
  globalDirs: Array<string>
  unifiedDirs: Array<string>
}

export declare function expireCronEntry(cron: NativeCronEntry): NativeCronChange

export declare function extractContext(content: string, start: number, end: number, options?: AnchorMatchConfig | undefined | null): AnchorContext

/** Names and code-like words in `context`, most frequent first (at most `max`, default 60). */
export declare function extractDictationTerms(context: string, max?: number | undefined | null): Array<string>

export declare function extractImages(text: string): Array<MarkdownImage>

export declare function extractInlineCode(text: string): Array<InlineCode>

export declare function extractLinks(text: string): Array<MarkdownLink>

/** Extract a 1-based selection. UTF-16, including lone surrogate units. */
export declare function extractTextFromSelection(content: string, startLine: number, endLine: number, startColumn: number, endColumn: number): string

/** The index in `jobs` of the failed job behind a failing check, if any. */
export declare function failedJobIndexForCheck(check: NativeCiCheck, jobs: Array<NativeCiFailedJob>): number | null

/**
 * Download the failed-job logs of each run, classify the jobs and cut the
 * excerpt. Never rejects: a failing run is skipped and named in `debug`.
 */
export declare function fetchCiFailureLogs(runs: NativeCiRunToken[], maxLines: number, maxJobLines: number, fetch?: ((request: string) => Promise<string>) | undefined | null): Promise<NativeCiLogsFetch>

/**
 * Whether a file is an image, text, or opaque bytes. Without a MIME type the
 * name decides.
 */
export declare function fileCategory(fileName: string, mimeType?: string | undefined | null): 'image' | 'text' | 'binary'

/** A scored path plus the positions the client highlights. */
export interface FileMatch {
  path: string
  score: number
  /**
   * Matched UTF-16 offsets within `path`, ascending — the same offsets a
   * JavaScript string index would use.
   */
  indices: Array<number>
}

/** Native ordering keys for merging matches from multiple repositories. */
export interface FileMatchRanking {
  /** 2 when the basename matched, 1 when only the full path matched. */
  tier: number
  /** UTF-16 length of the basename for tier 2, or the full path for tier 1. */
  targetLen: number
  /** UTF-16 length of the full path. */
  pathLen: number
  /** Position in the index snapshot, used for stable within-repo ties. */
  snapshotIndex: number
}

/** An approval-required list without non-gateable, removed or repeated names. */
export declare function filterApprovalRequiredLlmToolNames(toolNames: Array<string>): Array<string>

/** `toolNames` without removed tools. */
export declare function filterRemovedLlmToolNames(toolNames: Array<string>): Array<string>

export declare function findAllOccurrences(content: string, search: string): Array<number>

/** Index of the workspace a `select repo` argument names. */
export declare function findChatWorkspace(workspaces: Array<NativeChatWorkspace>, arg: string): number | null

/**
 * The first of `skillDirectories` holding a readable
 * `.coc-effective-skills.json` marker, read like `JSON.parse` would (a
 * marker that is `null` or does not parse does not count); `null` when none
 * does. Synchronous.
 */
export declare function findEffectiveSkillsFolder(skillDirectories?: Array<string> | undefined | null): EffectiveSkillsFolder | null

export declare function findFuzzyMatch(content: string, search: string, startLine: number, options?: AnchorMatchConfig | undefined | null): FuzzyMatch | null

/** The whisper-cli inside a CoC-managed install, for `platform` (default this host). */
export declare function findManagedWhisperBinary(dataDir: string, platform?: string | undefined | null): string | null

/** The whisper.cpp CLI: the configured path, else on PATH or in common dirs. */
export declare function findWhisperBinary(configuredPath?: string | undefined | null): string | null

/** `whisper-server` next to the whisper-cli binary, if it is there. */
export declare function findWhisperServerBinary(cliBinary?: string | undefined | null): string | null

/** The files under a folder. */
export interface FolderSize {
  count: number
  bytes: number
}

/** Makes a sandbox's workspace save its artifacts where its project does. */
export declare function followProjectArtifacts(dataDir: string, workspaceId: string, projectId: string): void

/** `cleanupAllStalePasteFiles`: stale paste files deleted across all workspaces. */
export declare function forgeCleanupStalePasteFiles(dataDir: string, maxAgeMs?: number | undefined | null): Promise<number>

/** -1, 0 or 1; null when either side is not a `major[.minor[.patch]]` version. */
export declare function forgeCompareVersions(a: string, b: string): number | null

/** Final text of the latest request; null when `turns` has no response to it. */
export declare function forgeFinalReplyText(turns: Array<any>): string | null

/**
 * Run one `BranchService` method for `repoRoot` (`op` is the method name,
 * `inputJson` its arguments by name) and resolve with
 * `{"result": ..., "logs": [{message, error?}]}` as JSON text. Host
 * repositories run git (and the `gix` reads) here; WSL ones go through
 * `wsl.exe`. `networkEnv` is layered onto push, pull and fetch.
 */
export declare function forgeGitBranchService(repoRoot: string, op: string, inputJson: string, networkEnv?: Record<string, string> | undefined | null): Promise<string>

/** `clearGitSafeDirectoryCache`. */
export declare function forgeGitClearSafeDirectoryCache(): void

/** `detectRemoteUrl`: `origin`, else the first remote; `null` for none. */
export declare function forgeGitDetectRemoteUrl(repoRoot: string): Promise<string | null>

/** `ensureGitSafeDirectoryAsync`: add the entry to the global list once per process. */
export declare function forgeGitEnsureSafeDirectory(repoRoot: string): Promise<void>

/**
 * Run `git <args>` for `repoRoot` (host or WSL) and resolve with stdout,
 * one trailing line ending removed; rejects `git <args> failed: <stderr>`.
 */
export declare function forgeGitExec(repoRoot: string, args: Array<string>, options: ForgeGitExecOptions, cancellation?: ForgeGitCancellation | undefined | null): Promise<string>

/** `execGitAsync`'s options, already defaulted by the wrapper. */
export interface ForgeGitExecOptions {
  timeout: number
  /** Bytes of output kept; absent means 50 MiB on the host, 1 MiB on WSL. */
  maxBuffer?: number
  cwd?: string
  /** `[key, value]` pairs in the caller's order. */
  env?: Array<Array<string>>
  /** Add the repository's `safe.directory` entry first. */
  safeDirectory: boolean
  /** Translate path-shaped arguments into a WSL distro's namespace. */
  translateArgs: boolean
}

/** A host path as git for `repoRoot` sees it (`worktreeExecutionPath`). */
export declare function forgeGitExecutionPath(repoRoot: string, path: string): string

/**
 * `loadGitHistory`: history with the shared format; a missing single
 * revision is an empty list.
 */
export declare function forgeGitHistory(repoRoot: string, options: GitLogOptions, rev?: string | undefined | null, fixedSearch?: boolean | undefined | null): Promise<Array<GitLogCommit>>

export declare function forgeGitIsAmConflict(message: string): boolean

export declare function forgeGitIsCherryPickConflict(message: string): boolean

export declare function forgeGitIsMergeTreeConflict(message: string): boolean

export declare function forgeGitIsPushUpToDate(text: string): boolean

export declare function forgeGitIsValidCommitHash(text: string): boolean

export declare function forgeGitParseBehindAhead(output: string): Array<number>

export declare function forgeGitParseConfigValues(output: string): Array<string>

export declare function forgeGitParseNameList(output: string): Array<string>

export declare function forgeGitParseSymrefDefaultBranch(output: string): string | null

export declare function forgeGitParseVersion(text: string): Array<number> | null

/**
 * Run one `pullRequestGit` method (`op`, arguments by name in `inputJson`)
 * and resolve with its value as JSON text. `networkEnv` pairs are layered
 * onto fetch, push and the remote branch probes.
 */
export declare function forgeGitPullRequest(repoRoot: string, op: string, inputJson: string, networkEnv?: Array<Array<string>> | undefined | null): Promise<string>

export declare function forgeGitPushFailureDetail(text: string): string

/** `readGitBlob`: the object's bytes, or `null` when it passes `maxBytes`. */
export declare function forgeGitReadBlob(repoRoot: string, sha: string, maxBytes: number, timeout: number): Promise<Buffer | null>

/** `getRemoteUrl`: `null` when the remote is missing or anything fails. */
export declare function forgeGitRemoteUrl(repoRoot: string, remote: string): Promise<string | null>

/** `resolveGitSafeDirectory`. */
export declare function forgeGitResolveSafeDirectory(repoRoot: string): Promise<string | null>

/**
 * Run one `wt.*`, `range.*` or `patch.*` operation for `repoRoot`, with
 * `inputJson` its arguments. Resolves with `{"result"|"error", "logs"}`
 * JSON; `cancellation` stops range and patch reads.
 */
export declare function forgeGitServices(repoRoot: string, op: string, inputJson: string, cancellation?: ForgeGitCancellation | undefined | null): Promise<string>

export declare function forgeGitSplitTokens(text: string): Array<string>

/**
 * `submodule update --init --recursive` when `checkoutPath` has a
 * `.gitmodules`; `null` otherwise.
 */
export declare function forgeGitSubmoduleUpdateArgs(checkoutPath: string): Array<string> | null

/** `git worktree add` arguments: a new `branch`, or detached when absent. */
export declare function forgeGitWorktreeAddArgs(target: string, base: string, branch?: string | undefined | null): Array<string>

export declare function forgeLatestNoteText(turns: Array<any>): string

export declare function forgeMessagePreview(content: string | undefined | null, maxLength: number): string | null

export declare function forgePasteThreshold(): number

export declare function forgeQueueEnsureProcessId(id: string): string

export declare function forgeQueueFailurePlan(retryOnFailure: boolean, retryCount?: number | undefined | null, retryAttempts?: number | undefined | null, retryDelayMs?: number | undefined | null): QueueExecutorFailurePlan

/**
 * `hours` is `undefined` for an indefinite freeze; the wrapper passes any
 * other value that is not a number as `NaN`.
 */
export declare function forgeQueueFreezeUntil(hours: number | undefined | null, now: number): QueueFreezeUntil

export declare function forgeQueueIsProcessId(id: string): boolean

export declare function forgeQueueIsValidPauseHours(value: number): boolean

export declare function forgeQueueIsValidTaskDelay(value: number): boolean

export declare function forgeQueueMarkerPauseUntil(durationHours: number | undefined | null, now: number): number | null

/** Sums per-repository counts in order, as `getStats().totals`. */
export declare function forgeQueueRegistryTotals(stats: Array<QueueRegistryTotals>): QueueRegistryTotals

/**
 * The `RangeError` message for a cooldown setting, if it is invalid;
 * `minutes` is `null` for off, `NaN` for any value that is not a number.
 */
export declare function forgeQueueTaskDelayError(minutes?: number | undefined | null): string | null

export declare function forgeQueueTaskTimeout(timeoutMs?: number | undefined | null): number | null

export declare function forgeQueueToProcessId(taskId: string): string

export declare function forgeQueueToTaskId(processId: string): string | null

/** Best-effort delete of a file written by `forgeRewriteLargePrompt`. */
export declare function forgeRemovePasteFile(filePath: string): void

export declare function forgeReplyPreview(content?: string | undefined | null): string | null

export declare function forgeReviewAssessment(errors: number, warnings: number): string

export declare function forgeReviewBuildPrompt(source: any, filePaths: Array<string>): string

/** JSON text parsed out of an AI reply; null when nothing in it parses. */
export declare function forgeReviewExtractJson(text: string): string | null

/** JSON array of comment inputs for the usable findings in an AI reply. */
export declare function forgeReviewParseFindings(response: string): string

/** `ReviewStats` as JSON text so key order survives the boundary. */
export declare function forgeReviewStats(comments: Array<any>): string

/**
 * `rewriteLargePrompt`: null when the prompt is under the threshold, else the
 * rewritten prompt and the file now holding the pasted part.
 */
export declare function forgeRewriteLargePrompt(prompt: string, dataDir: string, workspaceId: string): Promise<RewrittenPastePrompt | null>

/** `autoInstallDefaultSkills(installPath, names)` over `bundledRoot`. */
export declare function forgeSkillsAutoInstallDefaults(bundledRoot: string, installPath: string, names: Array<string>): Promise<string>

/** `autoInstallMyWorkSkills(installPath)` over `myWorkRoot`. */
export declare function forgeSkillsAutoInstallMyWork(myWorkRoot: string, installPath: string): Promise<string>

/** `autoUpdateBundledSkills(globalSkillsDir, { dryRun })` over `bundledRoot`. */
export declare function forgeSkillsAutoUpdate(bundledRoot: string, globalDir: string, dryRun: boolean): Promise<string>

/** `getBundledSkills(installPath)` over `bundledRoot`, as JSON text. Synchronous. */
export declare function forgeSkillsBundled(bundledRoot: string, installPath: string): string

/** The bundled skills registry as JSON text (`{ name, description, relativePath }[]`). */
export declare function forgeSkillsBundledRegistry(): string

/** `detectSource`'s `{ success, source | error }` as JSON text. Synchronous. */
export declare function forgeSkillsDetectSource(input: string, workspaceRoot: string | undefined | null, cwd: string, home: string): string

/** Trimmed body of a `## Section: <name>` block; `null` when absent. */
export declare function forgeSkillsExtractSection(content: string, sectionName: string): string | null

/** `findPromptFiles(rootDir, locations)` as JSON text (`PromptFileInfo[]`). */
export declare function forgeSkillsFindPromptFiles(cwd: string, rootDir: string, locations?: Array<string> | undefined | null): Promise<string>

/**
 * `installSkills(skills, source, installPath)`'s `InstallResult` as JSON text;
 * existing skills are replaced only when `replace`.
 */
export declare function forgeSkillsInstall(skillsJson: string, sourceJson: string, installPath: string, replace: boolean): Promise<string>

/** `installBundledSkills(skills, installPath, async () => replace)`. */
export declare function forgeSkillsInstallBundled(skillsJson: string, installPath: string, replace: boolean): Promise<string>

/** `loadInstructions(rootDir, mode, { scope })`. */
export declare function forgeSkillsLoadInstructions(rootDir: string, mode: string, scope?: string | undefined | null): Promise<string | null>

/**
 * `{ ok: SkillResolutionResult }` or `{ error: { message, skillName,
 * searchedPath? } }` as JSON text. Synchronous.
 */
export declare function forgeSkillsResolve(cwd: string, skillName: string, workspaceRoot: string, customPath?: string | undefined | null): string

/** [`forge_skills_resolve`] on a libuv worker. */
export declare function forgeSkillsResolveAsync(cwd: string, skillName: string, workspaceRoot: string, customPath?: string | undefined | null): Promise<string>

/** `resolveClawHubToGitHub(source)` (fetches the ClawHub page). */
export declare function forgeSkillsResolveClawhub(sourceJson: string): Promise<string>

/** `scanForSkills(source, installPath)`'s `ScanResult` as JSON text. */
export declare function forgeSkillsScan(sourceJson: string, installPath: string): Promise<string>

/** `parseSkillVersionFromFile(path)`. Synchronous. */
export declare function forgeSkillsVersionFromFile(skillMdPath: string): string | null

export declare function forgeTasksApplyDeepPrefix(prompt: string): string

export declare function forgeTasksBuildAutoFolderBlock(tasksRoot: string, existingFolders: Array<string>): string

export declare function forgeTasksBuildCreatePrompt(description: string, targetPath: string): string

export declare function forgeTasksBuildCreatePromptWithName(name: string | undefined | null, description: string, targetPath: string, autoTasksRoot?: string | undefined | null, autoExistingFolders?: Array<string> | undefined | null): string

export declare function forgeTasksBuildFromFeaturePrompt(description: string | undefined | null, planContent: string | undefined | null, specContent: string | undefined | null, relatedFiles: Array<string> | undefined | null, focus: string, name: string | undefined | null, targetPath: string): string

export declare function forgeTasksBuildSystemPrompt(targetPath: string, autoTasksRoot?: string | undefined | null, existingFolders?: Array<string> | undefined | null): string

/**
 * The feature folder files for a from-feature prompt. Rejects when a plan or
 * spec exists but does not read: the Node error code, a newline, the message.
 */
export declare function forgeTasksReadFeatureFolder(folder: string): Promise<FeatureFolderFiles>

export declare function formatDevTunnelConfig(json?: string | undefined | null): DevTunnelConfigFormat

/** The chat message for a batch of page comments. */
export declare function formatPageCommentsMessageJson(commentsJson: string): string

/**
 * An answer as ordered Teams HTML replies. Throws `RangeError` for a bad
 * limit and `TypeError` for a request label that is not an identifier.
 */
export declare function formatTeamsAnswerChunks(answer: string, labels: NativeTeamsAnswerLabels): Array<string>

/**
 * Safe Teams HTML for a Markdown (or, with `html`, ready HTML) message, with
 * the attribution in its first text block.
 */
export declare function formatTeamsOutbound(text: string, html: boolean): string

/** A relayed question as one Teams HTML post. */
export declare function formatTeamsQuestion(question: NativeTeamsQuestion): string

/** A relayed question as bounded Teams HTML posts, the hint in the last one. */
export declare function formatTeamsQuestionChunks(question: NativeTeamsQuestion): Array<string>

export declare function formatTeamsReactionReport(sourceText: string, kind: string, outcome: string): string

/** A Markdown answer for WhatsApp: tables become labeled lines. */
export declare function formatWhatsAppAnswer(text: string): string

/** Bold sender, agent/repo/title lines, then the message. */
export declare function formatWhatsAppOutbound(turn: NativeWhatsAppOutbound): string

/**
 * Bold question lines, one option per line, an optional quoted draft, then
 * the reply hint.
 */
export declare function formatWhatsAppQuestion(question: NativeWhatsAppQuestion): string

/** A desktop result split into WhatsApp messages, each headed by its receipt. */
export declare function formatWhatsAppResultChunks(text: string, receipt: string): Array<string>

/** One `compaction` / `compaction_failed` record. */
export interface FreehandJournalCompaction {
  /** UTF-8 byte offset of the record in the slice. */
  offset: number
  completed: boolean
  trigger: 'overflow' | 'threshold' | 'other'
  tokensBefore?: number
  tokensAfter?: number
  error?: string
}

/**
 * The journal of `sessionId` under Freehand's `home`, or `null` for an id
 * that cannot be a session folder name.
 */
export declare function freehandJournalPath(home: string, sessionId: string): string | null

/** The journal's size in bytes (0 when unreadable). */
export declare function freehandJournalSize(path: string): Promise<number>

/** The summed `model_call` records of one journal slice. */
export interface FreehandJournalUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  totalTokens: number
  turnCount: number
  /**
   * With `currentTokens`, only when the window was given and the latest
   * non-compaction call had input.
   */
  tokenLimit?: number
  currentTokens?: number
  /** Summed `cost_usd`; absent when no call was priced. */
  costUsd?: number
}

export interface FuzzyMatch {
  offset: number
  similarity: number
}

/** `generateCanvasId`: the title's slug plus a random suffix. */
export declare function generateCanvasId(title: string): string

export declare function getCharOffset(lines: Array<string>, line: number, column: number): number

/** `getDefaultWslDistro`: the cached default distro; never spawns. */
export declare function getDefaultWslDistro(): string | null

/**
 * `getDefaultWslDistroAsync`: spawns `wsl.exe -l -v` at most once per
 * definitive answer; concurrent callers share the spawn.
 */
export declare function getDefaultWslDistroAsync(): Promise<string | null>

export declare function getLanguageDisplayName(language: string): string

export declare function getSupportedReasoningEfforts(model?: ReasoningModelMetadata | undefined | null): Array<ReasoningEffort> | null

/** Locate `wsl.exe` using the host's `SystemRoot` environment variable. */
export declare function getWslExecutablePath(): string

export declare function getWslUncRoot(p: string): string | null

/** One branch as the branch list renders it. */
export interface GitBranchEntry {
  /** Short name — `main` locally, `origin/main` for a remote branch. */
  name: string
  isCurrent: boolean
  isRemote: boolean
  /** The part before the first `/` of a remote branch's name. */
  remoteName?: string
  lastCommitSubject: string
  /** `%(committerdate:relative)`, e.g. `3 days ago`. */
  lastCommitDate: string
}

/** Which slice of the branch list to read. */
export interface GitBranchListOptions {
  /** Remote branches instead of local ones. */
  remote: boolean
  /**
   * Branches to return. Zero returns the total with no rows, which is how
   * the count-only callers ask their question.
   */
  limit: number
  offset: number
  /** Case-insensitive substring the branch *name* must contain. */
  search?: string
}

/** One page of the branch list. */
export interface GitBranchPage {
  branches: Array<GitBranchEntry>
  /** Matching branches in the whole repository, not just on this page. */
  totalCount: number
  hasMore: boolean
}

/**
 * Read the checked-out branch, its upstream, and the drift between them.
 *
 * One opened repository in place of the four `rev-parse` / `symbolic-ref` /
 * `rev-list` children the Git tab used to spawn for this. Resolves with `null`
 * when HEAD names nothing — an unborn branch — which the caller has always
 * treated as an absent status rather than a failure.
 */
export declare function gitBranchStatus(repoRoot: string): Promise<GitBranchStatus | null>

/**
 * The checked-out branch and its drift from upstream.
 *
 * `hasUncommittedChanges` is missing on purpose: the caller already has that
 * answer and merges it in, rather than paying for a second status read here.
 */
export interface GitBranchStatus {
  /** Empty when HEAD is detached. */
  name: string
  isDetached: boolean
  /** The commit HEAD points at; only present when detached. */
  detachedHash?: string
  ahead: number
  behind: number
  /** Remote tracking branch, e.g. `origin/main`; absent when unconfigured. */
  trackingBranch?: string
}

/** Both sides read through a provider API (`null`: the side is absent). */
export declare function gitBuildProviderFileContent(requestPath: string, baseSha: string, headSha: string, base?: Buffer | undefined | null, head?: Buffer | undefined | null): string

/**
 * Read a commit's diff against its parent.
 *
 * Git renders the shared first-parent/root patch plan on a worker.
 */
export declare function gitCommitDiff(repoRoot: string, commit: string, options?: GitExecOptions | undefined | null): Promise<string>

/**
 * Read the files a commit touched, with their line counts and its parent.
 *
 * Three children share one crossing: Git supplies the parent list and the
 * two NUL-delimited `diff-tree` runs are joined in Rust. Root commits compare
 * against the empty tree; merges compare against the first parent.
 */
export declare function gitCommitFiles(repoRoot: string, commit: string, options?: GitExecOptions | undefined | null): Promise<GitCommitFiles>

/**
 * The checked-out branch's short name — `rev-parse --abbrev-ref HEAD` without
 * the child process.
 *
 * Not {@link git_branch_status} with the extra fields discarded: that resolves
 * the upstream and walks the history twice to count the drift, and this
 * question needs neither.
 *
 * Resolves with `null` for the three cases the caller has always read alike: a
 * detached HEAD, a repository with no commits yet, and a branch literally
 * named `HEAD`. The CLI reported all three as `HEAD` or as a non-zero exit,
 * and both became `null`.
 */
export declare function gitCurrentBranchName(repoRoot: string): Promise<string | null>

/**
 * The repository's primary remote URL: `origin`, or the first remote by name
 * when `origin` is not configured.
 *
 * One call over one opened repository, where the TypeScript spawned between
 * one and three children to ask the same question. Resolves with `null` for a
 * repository with no remotes; rejects only when the path is not a repository,
 * which the caller reads as `undefined` too.
 */
export declare function gitDetectRemoteUrl(repoRoot: string): Promise<string | null>

/**
 * Render a unified diff of two contents that are already in memory.
 *
 * No repository is involved: the contents are written to a private temp
 * directory, compared with `git diff --no-index`, and the directory is removed
 * before this resolves — one crossing where the TypeScript spent an
 * `fs.mkdtemp`, two writes, a `spawn` and an `fs.rm`.
 *
 * Resolves with an empty string when the two contents are identical. Exit code
 * 1 means "they differ", which is the answer rather than a failure, so only a
 * genuine error rejects — with the usual `git <args> failed: <stderr>` text.
 */
export declare function gitDiffNoIndex(input: GitNoIndexDiffInput, options?: GitExecOptions | undefined | null): Promise<string>

/**
 * The working-tree root containing `path` — `git rev-parse --show-toplevel`
 * without the child process.
 *
 * Resolves with `null` for every case the caller reads as "not a repository":
 * a path that does not exist, a path outside any repository, and a bare
 * repository, where `--show-toplevel` fails because there is no work tree.
 * `path` is expected absolute; the caller resolves relative paths with Node's
 * `path.resolve` so the process's own working directory keeps deciding what a
 * relative path means.
 */
export declare function gitDiscoverRepoRoot(path: string): Promise<string | null>

/**
 * Per-call overrides for one git invocation. Every field is optional;
 * omitting all of them uses a 30 s timeout and a 50 MiB output cap.
 */
export interface GitExecOptions {
  /**
   * Bytes of stdout (and of stderr) kept before the call fails.
   * Defaults to 50 MiB.
   */
  maxBuffer?: number
  /** Milliseconds before the child is killed. Defaults to 30 000. */
  timeout?: number
  /**
   * Working directory for the child. `-C` already points git at the repo, so
   * this is rarely needed.
   */
  cwd?: string
  /**
   * Environment overrides layered on top of the environment Node already
   * has. `GIT_TERMINAL_PROMPT`, `GIT_EDITOR` and `GIT_SEQUENCE_EDITOR` are
   * what callers set; `PATH`, `HOME` and `SSH_AUTH_SOCK` are inherited, so
   * `push` and `pull` still reach the user's credential helper and agent.
   */
  env?: Record<string, string>
}

/**
 * Read a file's stored bytes as they stood at a commit.
 *
 * The byte-exact twin of {@link git_file_content_at_commit}, for a caller that
 * writes the result back to disk instead of showing it. Decoding to a string
 * first would rewrite every byte sequence that is not valid UTF-8 into U+FFFD,
 * so an image in the notes sync mirror would come back corrupted.
 *
 * Resolves with `null` for a missing path, a revision that names nothing, and
 * a path that names a directory. Only a path that is not a repository rejects.
 */
export declare function gitFileBytesAtCommit(repoRoot: string, rev: string, path: string): Promise<Buffer | null>

/**
 * Read a file's content as it stood at a commit.
 *
 * The blob comes out of the object database rather than off `git show`'s
 * stdout, which is what keeps the trailing newline: every command that crosses
 * this boundary loses one, and a file's bytes cannot afford to.
 *
 * Resolves with `null` for a missing path, a revision that names nothing, and
 * a path that names a directory. Only a path that is not a repository rejects.
 */
export declare function gitFileContentAtCommit(repoRoot: string, rev: string, path: string): Promise<string | null>

/**
 * Whether `<rev>:<path>` names anything at a commit.
 *
 * True for a directory as well as a file, because the `git cat-file -e` this
 * replaces asks whether the object exists and a tree is an object.
 */
export declare function gitFileExistsAtCommit(repoRoot: string, rev: string, path: string): Promise<boolean>

/**
 * Append a value to a multi-valued key in the global config file.
 *
 * `--add`, not a set: `safe.directory` is a list of every repository the user
 * has approved, and replacing it would revoke the rest.
 */
export declare function gitGlobalConfigAdd(key: string, value: string, options?: GitExecOptions | undefined | null): Promise<void>

/**
 * Every value `git config --global --get-all <key>` prints, one per element.
 *
 * No repository is involved, so there is no `repoRoot` parameter: this reads
 * the user's own config file, which is exactly what the `safe.directory` check
 * needs — a repository-local entry is not what Git for Windows consults before
 * agreeing to open a repo on the WSL share.
 *
 * Rejects with `git config --global --get-all <key> failed:` when the key is
 * unset or the global config file does not exist; the caller reads both as
 * "not configured".
 */
export declare function gitGlobalConfigGetAll(key: string, options?: GitExecOptions | undefined | null): Promise<string[]>

export declare function gitHistory(repoRoot: string, args: Array<string>): Promise<GitLogCommit[]>

/** `GraphqlResponseError`: the server answered with an `errors` member. */
export interface GitHubGraphqlResponseError {
  /** `Request failed due to following response errors:\n - <message>...` */
  message: string
  /**
   * The request options `graphql()` passed on (`query`, `variables`, ...),
   * as JSON text.
   */
  request: string
  /** The response headers, lowercase names. */
  headers: Record<string, string>
  /** The whole response body (`{ data, errors }`), as JSON text. */
  response: string
}

/** One `octokit.graphql` call: its `data`, an HTTP failure, or GraphQL errors. */
export interface GitHubGraphqlResult {
  ok: boolean
  /**
   * The body's `data` member as JSON text; absent where JavaScript would
   * read `undefined` (no such member, or a body that is not JSON).
   */
  data?: string
  /** The failed HTTP request (`ok: false`), as `request` reports it. */
  httpError?: GitHubRestResult
  /** The response carried `errors`. */
  graphqlError?: GitHubGraphqlResponseError
}

/** How a `GitHubRestClient` talks to GitHub. */
export interface GitHubRestClientOptions {
  /**
   * The access token, from the caller's account resolution. Omit for
   * unauthenticated requests.
   */
  token?: string
  /**
   * Defaults to `https://api.github.com`; `https://<host>/api/v3` for
   * GitHub Enterprise Server.
   */
  baseUrl?: string
  /** Defaults to `coc-native/<version>`. */
  userAgent?: string
  /** Whole-request deadline in milliseconds. Default: none, as Octokit. */
  timeoutMs?: number
}

/** Why a request failed, alongside Octokit's `status` and `message`. */
export interface GitHubRestError {
  /** Octokit's `RequestError.message`. */
  message: string
  /**
   * `unauthorized`, `forbidden`, `not-found`, `rate-limited`,
   * `not-modified`, `http` or `network` (no response; status 500).
   */
  kind: string
  /** The request with its token redacted. */
  request: GitHubRestRequest
  rateLimit?: GitHubRestRateLimit
}

/** GitHub's rate-limit headers on a failed response. */
export interface GitHubRestRateLimit {
  limit?: number
  remaining?: number
  /** Epoch seconds when the window resets. */
  reset?: number
  used?: number
  resource?: string
  retryAfterSeconds?: number
}

/**
 * The request as sent (`prepare`), or as a failed request carries it, with
 * the token redacted.
 */
export interface GitHubRestRequest {
  method: string
  url: string
  /** Lowercase header names. */
  headers: Record<string, string>
  body?: string
}

/** One response, or one failure. */
export interface GitHubRestResult {
  /**
   * `false` for every status Octokit throws on (304, 400 and up) and for
   * network failures.
   */
  ok: boolean
  /** HTTP status; 500 for a network failure, as Octokit reports it. */
  status: number
  /** Whether a response arrived (`false` only for network failures). */
  hasResponse: boolean
  /** The final URL after redirects. */
  url: string
  /** Lowercase names; repeated headers joined with `", "`. */
  headers: Record<string, string>
  /**
   * `empty`, `json` (in `text`, valid JSON), `text`, or `binary` (in
   * `bytes`).
   */
  dataKind: string
  text?: string
  bytes?: Buffer
  error?: GitHubRestError
}

/**
 * Read a page of the branch list, in git's own `refname` order.
 *
 * Backed by `gix`, so a page costs no child processes — and no shell either:
 * the TypeScript built a `git branch | grep | tail | head` pipeline whose
 * Windows half had to be spelled with `findstr` instead.
 */
export declare function gitListBranches(repoRoot: string, options: GitBranchListOptions): Promise<GitBranchPage>

/**
 * One changed file's content between two refs; `source` is `commit`,
 * `branch-range` or `pull-request` (whose missing objects answer `null`).
 */
export declare function gitLoadChangedFileContent(repoRoot: string, requestPath: string, filePath: string, baseRef: string, headRef: string, source: string): Promise<string>

/**
 * Read every local branch's short name, in git's `refname` order.
 *
 * `git branch --format="%(refname:short)"` without the per-branch commit
 * lookup {@link git_list_branches} pays for its subject and date columns. The
 * caller's own filtering and its ten-name cap stay in TypeScript: they are
 * what one list chose to show, not what the repository holds.
 */
export declare function gitLocalBranchNames(repoRoot: string): Promise<string[]>

/**
 * Read one commit by any revision spec git would accept.
 *
 * Resolves with `null` for a spec that names nothing, because the caller has
 * always treated "no such commit" as an absent value rather than a failure.
 */
export declare function gitLogCommit(repoRoot: string, rev: string): Promise<GitLogCommit | null>

/**
 * One commit, field-for-field the `GitCommit` the Git tab renders — minus
 * `repositoryRoot` and `repositoryName`, which the TypeScript caller fills in
 * because building paths is `path.join`'s job and stays in Node.
 */
export interface GitLogCommit {
  hash: string
  shortHash: string
  subject: string
  /** The message after the title (`%b`), trimmed; empty when there is none. */
  body: string
  authorName: string
  authorEmail: string
  /** ISO 8601 strict, in the author's own timezone offset (`%aI`). */
  date: string
  /** "3 days ago" (`%ar`). */
  relativeDate: string
  /** Space-separated parent hashes (`%P`); empty for a root commit. */
  parentHashes: string
  /** Decoration names (`%D`), already split and trimmed. */
  refs: Array<string>
  /**
   * Whether the commit is on `HEAD` but not on its upstream. Absent when
   * nobody asked — reading a single commit never computed it.
   */
  isAheadOfRemote?: boolean
}

/**
 * Read a page of commit history, newest first.
 *
 * Backed by `gix`, so a page costs no child processes: the walk, the ref
 * decoration and the unpushed-commit set all come out of one open repository.
 * An unborn branch resolves to an empty page rather than rejecting, matching
 * what the Git tab showed for a repository with no commits.
 */
export declare function gitLogCommits(repoRoot: string, options: GitLogOptions): Promise<GitLogPage>

/** Which slice of history to read — the `CommitLoadOptions` the service takes. */
export interface GitLogOptions {
  /** Commits per page. */
  maxCount: number
  /** Commits to skip before the page starts. */
  skip: number
  /** Case-insensitive substring the commit message must contain. */
  search?: string
  /** Include relative dates and ref decoration in CLI history reads. */
  includeDetails?: boolean
}

/** One page of history, plus whether asking for the next one is worthwhile. */
export interface GitLogPage {
  commits: Array<GitLogCommit>
  hasMore: boolean
}

/**
 * The two contents to compare, and what the rendered headers should call them.
 *
 * An object rather than four positional strings, because the two contents and
 * the two labels are the same type and swapping a pair silently inverts the
 * diff.
 */
export interface GitNoIndexDiffInput {
  /** The content on the left of the diff. */
  before: string
  /** The content on the right of the diff. */
  after: string
  /**
   * What the `diff --git` and `---` headers should name — `a/<path>` for a
   * file that existed, `/dev/null` for one that did not. Built by the
   * caller, like every other path this capability handles.
   */
  beforeLabel: string
  /** What the `diff --git` and `+++` headers should name. */
  afterLabel: string
  /** Lines of context around each change (git's `-U<n>`); git's three when absent. */
  contextLines?: number
}

/** Which ref a range is measured against, and whether that was the ref asked for. */
export interface GitRangeBaseRef {
  /** Absent when the repository has no default branch to fall back to. */
  baseRef?: string
  /** The `GitRangeBaseMode` actually used — not always the one requested. */
  baseMode: string
  /** True when `upstream` was asked for but the branch has no upstream. */
  baseModeFallback: boolean
}

/**
 * How many commits `headRef` has that `baseRef` does not.
 *
 * `git rev-list --count <base>..<head>` as a `gix` walk. A revision that names
 * nothing counts zero, which is what the TypeScript's `parseInt(...) || 0`
 * produced from the failed command.
 */
export declare function gitRangeCountAhead(repoRoot: string, baseRef: string, headRef: string): Promise<number>

/**
 * Find the repository's default branch: `origin/main`, `origin/master`,
 * whatever `origin/HEAD` points at, then local `main` or `master`.
 *
 * Five ref lookups through `gix` where the TypeScript spawned up to five
 * `rev-parse --verify` children. Resolves with `null` when none of them exist.
 */
export declare function gitRangeDefaultBranch(repoRoot: string): Promise<GitRangeDefaultBranch | null>

/**
 * The repository's default branch, and whether it came from a remote ref.
 *
 * `fromRemote` is what lets the caller keep memoising exactly the answers it
 * always memoised: the TypeScript cached `origin/main`, `origin/master` and
 * `origin/HEAD` for a minute and deliberately left the local `main`/`master`
 * fallbacks uncached.
 */
export interface GitRangeDefaultBranch {
  name: string
  fromRemote: boolean
}

/**
 * The best merge base between two revisions.
 *
 * Resolves with `null` for unrelated histories and for a revision that names
 * nothing — both of which `git merge-base` reported by exiting non-zero, and
 * the caller turned into a null.
 */
export declare function gitRangeMergeBase(repoRoot: string, one: string, two: string): Promise<string | null>

/**
 * Resolve the ref a range should be measured against.
 *
 * `baseMode` is a `GitRangeBaseMode` member; anything else reads as
 * `default-branch`, matching what the route does with a misspelled `?base=`.
 * Asking for `upstream` on a branch with no upstream resolves to the default
 * branch with `baseModeFallback` set, rather than to nothing.
 */
export declare function gitRangeResolveBaseRef(repoRoot: string, baseMode: string): Promise<GitRangeBaseRef>

/**
 * The current branch's upstream, e.g. `origin/my-feature`.
 *
 * Resolves with `null` for a branch with no upstream and for a detached HEAD,
 * both of which the caller already read as "no tracking branch".
 */
export declare function gitRangeUpstreamBranch(repoRoot: string): Promise<string | null>

/** Read raw blob bytes by object ID, including blobs reachable only from the index. */
export declare function gitReadBlob(repoRoot: string, sha: string, options: GitReadBlobOptions): Promise<Buffer>

/** Options for a byte-exact, bounded blob read. Zero timeout disables the deadline. */
export interface GitReadBlobOptions {
  maxBytes: number
  timeout?: number
}

/**
 * Read `git remote get-url <remote>` from configuration, with no child
 * process at all.
 *
 * Resolves with `null` when the remote is not configured or carries no URL —
 * the two cases `get-url` reported as one non-zero exit, and the caller as one
 * absent value. Only a path that is not a repository rejects.
 *
 * The bytes come back as configured: `gix` lowercases a host when it renders a
 * parsed URL, and this string is what the sidebar's grouping key is built
 * from, so the raw value wins wherever it and the resolved URL agree.
 */
export declare function gitRemoteUrl(repoRoot: string, remote: string): Promise<string | null>

/**
 * Read branch, tracking and working-tree metadata with one git command.
 *
 * Still the CLI rather than `gix`: the answer includes whether the tree is
 * dirty, and deciding that means the index refresh and `.gitignore` walk git
 * already does.
 */
export declare function gitRepositoryStatus(repoRoot: string): Promise<GitRepositoryStatus>

/** Repository metadata from one `git status --porcelain=v2 --branch` call. */
export interface GitRepositoryStatus {
  /** Current branch name, or `HEAD` when detached. */
  branch: string
  isDetached: boolean
  /** Whether the index or working tree holds any change at all. */
  dirty: boolean
  ahead: number
  behind: number
  /** Configured upstream branch; absent when there is none. */
  trackingBranch?: string
  /** Whether the repository has no commits yet. */
  unborn: boolean
}

/**
 * The repository's git directory for `path` — `git rev-parse --git-dir`
 * without the child process, and already absolute.
 *
 * The caller used to wrap the CLI's answer in `path.isAbsolute`/`path.join`,
 * because git prints a bare `.git` from the work tree root; that resolution
 * happens here instead.
 *
 * In a linked worktree this is `.git/worktrees/<name>`, not the main
 * repository's `.git` — the worktree-specific directory, which is where an
 * in-progress rebase, merge or cherry-pick leaves the sentinel files the
 * caller opens this directory to look for.
 *
 * Resolves with `null` when `path` does not exist or is outside any
 * repository.
 */
export declare function gitResolvedGitDir(path: string): Promise<string | null>

/** `resolveWorkingTreePath`: the absolute path, or `null` outside the root. */
export declare function gitResolveWorkingTreePath(repoRoot: string, filePath: string, win32?: boolean | undefined | null): string | null

/** Runs one rule (`op` names it; see `server_git::git_rules::run`). */
export declare function gitRuleRun(opJson: string): string

/**
 * Read the full working-tree change list for a repository.
 *
 * Runs `git status --porcelain -z --untracked-files=all` and parses it, so the
 * output never crosses the boundary as text. Defaults to the 15 s timeout the
 * working-tree read path has always used, rather than the 30 s command default.
 */
export declare function gitStatusEntries(repoRoot: string, options?: GitExecOptions | undefined | null): Promise<GitStatusEntry[]>

/**
 * One working-tree change, with the path spelled exactly as git printed it.
 *
 * `status` and `stage` are the `GitChangeStatus` and `GitChangeStage` string
 * unions verbatim, so the TypeScript side casts rather than translates. The
 * path stays repository-relative: `path.join` and `path.basename` decide what
 * the UI shows, and their separator handling belongs in Node.
 */
export interface GitStatusEntry {
  path: string
  /** Source path of a rename or copy; absent otherwise. */
  originalPath?: string
  status: string
  stage: string
}

/** `toRepoRelative`: the repository-relative, forward-slash path. */
export declare function gitToRepoRelative(repoRoot: string, absPath: string, win32?: boolean | undefined | null): string

/**
 * HEAD's raw `branch.<name>.remote` and `branch.<name>.merge` entries.
 *
 * Three of the four child processes this replaces — `symbolic-ref` and two
 * `config --get-all`s — ran immediately before every `fetch` and `pull`.
 *
 * Deliberately reads config and nothing else. The tracking branch reported by
 * {@link git_branch_status} requires the upstream ref to *exist*, which is
 * right for a status view and wrong here: a branch tracking a ref nobody has
 * fetched yet is exactly what the caller is about to fetch.
 *
 * Resolves with `null` only for a detached HEAD. Whether the values add up to
 * a usable upstream — and which of the caller's four messages the user sees
 * when they do not — stays in TypeScript.
 */
export declare function gitUpstreamConfig(repoRoot: string): Promise<GitUpstreamConfig | null>

/** HEAD's raw upstream configuration — facts, not a verdict. */
export interface GitUpstreamConfig {
  /** The short name of the branch HEAD points at, born or not. */
  branchName: string
  /** Every `branch.<name>.remote` value, in git's order. */
  remotes: Array<string>
  /** Every `branch.<name>.merge` value, in git's order. */
  remoteRefs: Array<string>
}

/**
 * Resolve a ref and report its hash when it names a commit.
 *
 * `rev-parse --verify` followed by `cat-file -t` in one crossing and no
 * children. Resolves with `null` for a ref that names nothing *and* for one
 * that names a non-commit — an annotated tag among them, because neither
 * command peeled and neither does this.
 */
export declare function gitValidateRef(repoRoot: string, rev: string): Promise<string | null>

/** `hasEncodedPathEscape`. */
export declare function hasEncodedPathEscape(rawPath: string): boolean

export declare function hashText(text: string): string

export declare function hasMermaidBlocks(content: string): boolean

/** Whether the bytes start with the signature of the declared raster type. */
export declare function hasRasterImageSignature(mimeType: string, data: Buffer): boolean

/** The user-safe text of an image download error code, or `null`. */
export declare function imageDownloadErrorMessage(code: string): string | null

/**
 * `data:<mime>;base64,...` for a regular image file (by extension) of at
 * most 10 MB; `null` for anything else or any error.
 */
export declare function imageFileDataUrl(filePath: string): string | null

/**
 * Where a response's result block is: `failure` when there is no JSON
 * text, else `raw` for the caller to `JSON.parse`.
 */
export interface ImplementPlanPrSubmitExtract {
  raw?: string
  failure?: ImplementPlanPrSubmitResultEntry
}

/** `BuildImplementPlanPrSubmitPromptInput`. */
export interface ImplementPlanPrSubmitPromptInput {
  baselineSha: string
  endSha: string
  commitShas: Array<string>
  planReference: string
}

/** `ImplementPlanPrSubmitResult`. */
export interface ImplementPlanPrSubmitResultEntry {
  status: string
  prUrl?: string
  prNumber?: number
  commitShas?: Array<string>
  error?: string
}

/**
 * Restore a snapshot's runs (JSON text) for a repository, replacing rows
 * with the same id.
 */
export declare function importSnapshotScheduleRuns(database: NativeDatabaseHandle, repoId: string, runsJson: string): void

/**
 * Apply the process database schema and migrations, then stamp the current
 * `user_version`. A database below the supported floor is refused, before
 * anything is written, with a `[sqlite-schema:too-old:<version>]` error.
 * When coc-server owns the database it has done this: Node then only joins,
 * and never migrates or checkpoints.
 */
export declare function initializeProcessDatabase(database: NativeDatabaseHandle): void

export declare function inspectCronExpression(expr: string, afterMs: number, timeZone: string): NativeCronReport

/**
 * Installs a definition's server into CoC's data folder. Resolves with null,
 * or the message to show when it failed.
 */
export declare function installLanguageServer(dataDir: string, definitionId: string, facts: LanguageServerHostFacts): Promise<string | null>

/** Whether an error message says the agent's JSON-RPC connection was disposed. */
export declare function isAgentConnectionDisposed(message: string): boolean

/**
 * Whether an error message says the agent's JSON-RPC stream is gone
 * (broken pipe, reset, destroyed stream).
 */
export declare function isAgentStreamDestroyed(message: string): boolean

export declare function isBlockquote(line: string): boolean

/** Whether a browser action only looks at the page. */
export declare function isBrowserReadAction(action: string): boolean

/** Whether JSON text names the chat a job came from. */
export declare function isChatJobOrigin(originJson: string): boolean

export declare function isCodeFenceEnd(line: string): boolean

export declare function isCodeFenceStart(line: string): CodeFenceStart

/** A word speech engines tend to get wrong (GitHub, coc-ios, gpt4). */
export declare function isCodeLikeTerm(word: string): boolean

/** Whether `folder` is in the config's `trusted_folders`. */
export declare function isCopilotFolderTrusted(configPath: string, folder: string): boolean

/** The CLI refused the turn because the account has no such model. */
export declare function isCopilotModelUnavailableError(message: string): boolean

export declare function isDataUrl(line: string): boolean

export declare function isExternalImageUrl(line: string): boolean

export declare function isHorizontalRule(line: string): boolean

/** An image by its extension (PNG, JPEG, GIF, WebP or SVG). */
export declare function isImageFilePath(filePath: string): boolean

export declare function isLinuxAbsolutePath(p: string): boolean

/** Whether a repo may mark the tool "require approval". */
export declare function isLlmToolApprovalGateable(toolName: string): boolean

/** Whether a remote reference is an `n.m` number. */
export declare function isNumberedChatRemote(reference: string): boolean

export declare function isOrderedListItem(line: string): boolean

/** Whether the MIME type names a PNG, JPEG, GIF or WebP image (lowercase). */
export declare function isRasterImageMimeType(mimeType: string): boolean

/** Whether the tool no longer exists. */
export declare function isRemovedLlmToolName(toolName: string): boolean

/** `isSafeCanvasFilePath` for a string. */
export declare function isSafeCanvasFilePath(relativePath: string): boolean

/** A session id is one safe path segment. */
export declare function isSafeCopilotSessionId(id: string): boolean

export declare function isSameNormalizedOrigin(a?: string | undefined | null, b?: string | undefined | null): boolean

export declare function isSameRepoClone(source: RepoIdentity, target: RepoIdentity): boolean

export declare function isSameTeamsUser(a: string, b: string): boolean

/** Whether `run_tool_script` may call the tool. */
export declare function isScriptableLlmTool(toolName: string): boolean

/** Whether `folder` is `root` or inside it. */
export declare function isSessionFolderWithin(folder: string, root: string): boolean

export declare function isSshForwardBindError(text: string): boolean

/** A raster image Codex and Claude can take, by its extension (no SVG). */
export declare function isSupportedCodexImagePath(filePath: string): boolean

export declare function isTableRow(line: string): boolean

export declare function isTableSeparator(line: string): boolean

export declare function isTaskListItem(line: string): TaskListItem

/** Whether CoC reads commands and reactions in this conversation. */
export declare function isTeamsCommandChat(conversationId: string): boolean

/** Whether the id can name a message in a request path. */
export declare function isTeamsSourceMessageId(id: string): boolean

export declare function isUnorderedListItem(line: string): boolean

export declare function isUserComment(comment: MarkdownComment): boolean

/** `isValidCanvasId` for a string. */
export declare function isValidCanvasId(id: string): boolean

/** `/^[0-9a-f]{64}$/`: the target key of a diff's comments. */
export declare function isValidDiffCommentKey(key: string): boolean

/** `/^[A-Za-z0-9_-]{1,200}$/`: a chat's process id. */
export declare function isValidPageCommentProcessId(id: string): boolean

/** Whether a workspace id is letters, digits, `-` and `_` only. */
export declare function isValidWorkspaceId(id: string): boolean

export declare function isWav(bytes: Buffer): boolean

export declare function isWindowsDrivePath(p: string): boolean

/** `isWithinDirectory`. */
export declare function isWithinDirectory(target: string, base: string): boolean

export declare function isWslExecutionContext(context: NativeWorkspaceExecutionContext): context is WslExecutionContext

export declare function isWslPath(pathLike: string): boolean

export declare function isWslUncPath(p: string): boolean

export declare function jobFailureExcerpt(log: string, maxLines: number): string

/** Indexes of the ledger rows that stay when one is added at `now`. */
export declare function jobNoticesToKeep(created: Array<number>, now: number): Array<number>

export declare function knownReasoningEfforts(): Array<ReasoningEffort>

/** Built-in definitions as a JSON array, in preset order. */
export declare function languageServerBuiltInDefinitions(): string

/** `<dataDir>/repos/<workspaceId>/language-servers.json`. */
export declare function languageServerConfigPath(dataDir: string, workspaceId: string): string

/**
 * What settings render for a workspace, as JSON text. `runtimes` is what the
 * host's `states` call answered.
 */
export declare function languageServerConfigResponse(dataDir: string, workspaceId: string, runtimes: string, facts: LanguageServerHostFacts): string

/** The parts of a definition detection reads. */
export interface LanguageServerDetectionCandidate {
  id: string
  rootMarkers?: Array<string>
  filePatterns?: Array<string>
}

/** Detection's excluded directories and default limits. */
export declare function languageServerDetectionLimits(): LanguageServerDetectionLimits

/** Detection's fixed limits. */
export interface LanguageServerDetectionLimits {
  excludedDirectories: Array<string>
  maxDepth: number
  maxEntries: number
}

/** One inherited environment variable, in key order. */
export interface LanguageServerEnvEntry {
  key: string
  value?: string
}

/** Lowercase extension with its dot, or `""`. */
export declare function languageServerFileExtension(filePath: string): string

/**
 * One thing the host tells Node, in order:
 *
 * - `send`: `client`, `text`, a message for that socket.
 * - `warn`: `text`, a problem for the server log.
 * - `reply`: `call`, and `text` (JSON) or `error`, the answer to a call.
 */
export interface LanguageServerHostEvent {
  kind: string
  client?: string
  text?: string
  call?: number
  error?: string
}

/** What only Node knows about this machine. */
export interface LanguageServerHostFacts {
  /** `process.execPath`. */
  nodePath: string
  /** `os.homedir()`. */
  homeDir: string
  /** The bundled `coc-symbols-lsp`, when built for this platform. */
  symbolsBinary?: string
}

/** Timeouts are milliseconds; omitted ones take the host's defaults. */
export interface LanguageServerHostOptions {
  dataDir: string
  facts: LanguageServerHostFacts
  startTimeoutMs?: number
  requestTimeoutMs?: number
  idleTimeoutMs?: number
  killGraceMs?: number
}

/**
 * The `PATH` entry a server environment sets, or undefined when the
 * workspace adds no folders.
 */
export declare function languageServerPathEntry(searchPaths: Array<string>, win32: boolean, env: Array<LanguageServerEnvEntry>, homeDir: string): LanguageServerPathEntry | null

/** The `PATH` variable a server environment sets. */
export interface LanguageServerPathEntry {
  key: string
  value: string
}

/** Literal (non-wildcard) UTF-16 units in a pattern. */
export declare function languageServerPatternSpecificity(pattern: string): number

/** One existence check of the project-root walk. */
export interface LanguageServerRootProbe {
  /** The root when `candidate` exists. */
  dir: string
  candidate: string
}

/**
 * The resolved workspace root and the marker probes from the file's
 * directory up to it, for a caller that checks existence itself.
 */
export declare function languageServerRootProbes(rootMarkers: Array<string>, workspaceRoot: string, relativePath: string, cwd: string): LanguageServerRootWalk

/** The workspace root and the probes of the walk towards it. */
export interface LanguageServerRootWalk {
  root: string
  probes: Array<LanguageServerRootProbe>
}

/**
 * Answers one adapter question (`op`, e.g. `prepare`, `resolveRoot`,
 * `rust.resolve`, `installer.plan`) for a JSON request. Probes named in
 * `injected` call `host(JSON.stringify([probe, ...args]))`, which answers
 * `{"value": ..}` or `{"thrown": true}`. Returns `{"value": ..}`, or
 * `{"thrown": true}` when a probe threw.
 */
export declare function languageServerRuntime(op: string, request: string, injected: Array<string>, host: (arg: string) => string): string

/** The parts of a definition selection reads. */
export interface LanguageServerSelectionCandidate {
  id: string
  filePatterns: Array<string>
  priority?: number
}

/** Ids of the presets whose server is found on the host. */
export declare function languageServerToolchainPresetIds(): Array<string>

export declare function levenshteinDistance(a: string, b: string): number

export interface LineColumn {
  line: number
  column: number
}

/**
 * `<dataDir>/skills` as `readSkillFolder` answers it, in the order of
 * `preferences.json`'s `globalSkillUsage`.
 */
export declare function listGlobalSkills(dataDir: string): Promise<string>

/**
 * The workspace's notes root list: default, task-derived, then the
 * configured roots that are not a task root.
 */
export declare function listNotesRoots(dataDir: string, workspaceId: string, workspaceRoot: string, additionalRoots: Array<string>, win32?: boolean | undefined | null): Array<NativeNotesRootEntry>

/**
 * The skills a workspace's chats can use (`core::skills::lists`), as the JSON
 * text of `readSkillFolder` entries with `source`, `folderPath`,
 * `sourceRepoId?` and `folderLabel?`. Rejects when an extra folder's path
 * can't be resolved on this machine.
 */
export declare function listWorkspaceSkills(request: WorkspaceSkillsRequest): Promise<string>

/**
 * `{ description?, parameters }` of a tool as JSON; undefined when the addon
 * has none. `optionsJson` fills in the parts that depend on the turn.
 */
export declare function llmToolDefinitionJson(tool: string, optionsJson: string): string | null

/**
 * For each tool name, whether it stays enabled under `disabled` (the default
 * list when absent).
 */
export declare function llmToolEnabledMask(toolNames: Array<string>, disabled?: Array<string> | undefined | null): Array<boolean>

/** The tool-name groups. */
export declare function llmToolGroups(): LlmToolGroups

/** The tool-name groups of the registry. */
export interface LlmToolGroups {
  canvas: Array<string>
  canvasExtension: Array<string>
  kusto: Array<string>
  systemOne: Array<string>
  toolScripting: Array<string>
  queryPullRequest: Array<string>
  chatPad: Array<string>
  nonGateable: Array<string>
  defaultApprovalRequired: Array<string>
  defaultDisabled: Array<string>
  removed: Array<string>
}

/** `JSON.stringify` of the parameter-schema mirror. */
export declare function llmToolParameterSchemasJson(): string

/** Feature flags that hide tools; absent or false hides the feature's tools. */
export interface LlmToolRegistryFlags {
  cronEnabled?: boolean
  canvasExtensionsEnabled?: boolean
  kustoEnabled?: boolean
  browserControlEnabled?: boolean
  llmToolSystemOneEnabled?: boolean
  chatPadEnabled?: boolean
}

/** `JSON.stringify` of the full tool table, in display order. */
export declare function llmToolRegistryJson(): string

/**
 * `JSON.stringify` of the settings page's tool list: the effective registry
 * with parameter summaries and `approvalGateable`.
 */
export declare function llmToolSettingsListJson(flagsIn?: LlmToolRegistryFlags | undefined | null): string

/**
 * The overrides file's value as JSON text; `{}` when it is missing or
 * unreadable.
 */
export declare function loadRepoScheduleOverrides(path: string): string

/**
 * js-yaml's `load(text)`: `undefined` for an empty text, and its error text
 * (reason, line, column and snippet) when the text is not one document.
 */
export declare function loadYaml(text: string): unknown

/** The local `list topics` reply. */
export declare function localChatTopicList(topics: Array<NativeChatTopic>, verbose: boolean, prefix: string, now: number): Array<NativeHelpSegment>

/**
 * Find `rollout-*-<threadId>.jsonl` under `sessionsRoot` (`YYYY/MM/DD`,
 * newest first). `cachedPath` is used as is while it still exists.
 */
export declare function locateCodexRollout(threadId: string, sessionsRoot: string, cachedPath?: string | undefined | null): Promise<string | null>

export interface MaintenanceDedupResult {
  groups: number
  duplicatesRemoved: number
}

export interface MaintenancePassResult {
  dedup: MaintenanceDedupResult
  refresh: MaintenanceRefreshResult
}

export interface MaintenanceRefreshResult {
  attempted: number
  succeeded: number
  invalidated: number
  transientFailures: number
}

export declare function mapSystemErrorCode(nodeCode: string): ErrorCode

export interface MarkdownComment {
  id: string
  filePath: string
  selection: CommentSelection
  selectedText: string
  comment: string
  status: 'open' | 'resolved' | 'pending'
  type?: 'user' | 'ai-suggestion' | 'ai-clarification' | 'ai-critique' | 'ai-question'
  createdAt: string
  updatedAt: string
  author?: string
  tags?: Array<string>
  mermaidContext?: MermaidContext
  anchor?: BaseAnchorData
}

export interface MarkdownHighlightResult {
  html: string
  inCodeBlock: boolean
  codeBlockLang: string | null
  isCodeFenceStart?: boolean
  isCodeFenceEnd?: boolean
}

/** The reason of the first known infrastructure signature in `text`. */
export declare function matchCiInfraSignature(text?: string | undefined | null): string | null

/**
 * Screen one shell command against the built-in disallow list.
 *
 * A disallow list only: an unmatched command is reported as `matched: false`
 * and is not thereby asserted to be safe. Quoting is not parsed — see the
 * core module for what that costs and why it is the trade taken.
 */
export declare function matchDangerousCommand(command: string): DangerousCommandVerdict

/** True when the workspace-relative path matches the glob pattern. */
export declare function matchesLanguageServerPattern(pattern: string, filePath: string): boolean

/** Maximum number of additional notes roots per workspace. */
export declare function maxAdditionalNotesRoots(): number

/** One file's servers (`MCPConfigLoadResult`, servers as JSON text). */
export interface McpConfigFileLoad {
  success: boolean
  /** `{ name: config }` as JSON text. */
  serversJson: string
  configPath: string
  fileExists: boolean
  error?: string
  skipped: Array<McpSkippedServer>
  /** Answered from the cache, not read now. */
  fromCache: boolean
}

/** `McpServerAuthInfo`. */
export interface McpOAuthAuthInfo {
  /** `authenticated`, `expired`, `not-required` or `unknown`. */
  status: string
  /** Wall-clock seconds at which the access token expires, when known. */
  expiresAt?: number
  /** Whether a refresh token is stored alongside the access token. */
  hasRefreshToken?: boolean
}

/** Status plus the access token when it is still valid. */
export interface McpOAuthCachedAuth {
  info: McpOAuthAuthInfo
  accessToken?: string
}

/** One configured header, in `Object.entries` order. */
export interface McpServerHeader {
  name: string
  value: string
}

/**
 * `<name>|<first 16 hex of sha256(JSON {type, url, headers})>`, the entry
 * key Claude Code and Codex share.
 */
export declare function mcpServerStoreKey(name: string, kind: string, url: string, headers?: Array<McpServerHeader> | undefined | null): string

/** A workspace entry that was left out. */
export interface McpSkippedServer {
  name: string
  /** `not-an-object`, or `unsupported` (no `command`, no `http`/`sse` `url`). */
  reason: 'not-an-object' | 'unsupported'
}

/** Built-ins layered with a JSON array of workspace definitions; JSON array. */
export declare function mergeLanguageServerDefinitions(configuredJson: string): string

/**
 * Merge `{ name: config }` JSON objects, later ones winning; `explicitJson`
 * `{}` turns every server off. Returns JSON text.
 */
export declare function mergeMcpServers(layersJson: Array<string>, explicitJson?: string | undefined | null): string

export interface MermaidContext {
  diagramId: string
  nodeId?: string
  nodeLabel?: string
  edgeId?: string
  edgeLabel?: string
  edgeSourceNode?: string
  edgeTargetNode?: string
  diagramType?: string
  elementType?: 'node' | 'edge'
}

/** Everything a message's files and images come to. */
export interface MessageAttachments {
  files: Array<SavedAttachmentFile>
  /** The prompt's description of the files. */
  context: string
  /**
   * The images the history keeps: places in the attachments, or in the
   * message's `images` when `fromImages`.
   */
  imageIndexes: Array<number>
  fromImages: boolean
  accepted?: Array<AcceptedAttachment>
}

/** Every control command, in parse and help order. */
export declare function messagingCommandSpecs(): Array<NativeMessagingCommandSpec>

/** The grouped command layout for `specs`, as styled segments. */
export declare function messagingHelpCommandSegments(specs: Array<NativeHelpCommandSpec>): Array<NativeHelpSegment>

/** The connectors' help as styled segments. */
export declare function messagingHelpSegments(platformName?: string | undefined | null, fixedTeamsChannel?: boolean | undefined | null): Array<NativeHelpSegment>

/** The chat mode prefixes, in help order. */
export declare function messagingModeSpecs(): Array<NativeMessagingModeSpec>

/**
 * Copy the bundled skills in `skillsDir` into a provider's folder
 * (`core::skills::mirror`): as `<name>.md` files for `commands`, as whole
 * folders for `folders`. Up-to-date copies and the user's own files are left
 * alone and not reported.
 */
export declare function mirrorBundledSkills(layout: 'commands' | 'folders', skillsDir: string, targetDir: string): Promise<Array<MirroredSkill>>

/** A bundled skill that was copied, updated or could not be. */
export interface MirroredSkill {
  skillName: string
  status: 'copied' | 'updated' | 'failed'
  error?: string
}

/** The text to show for a provider's failed answer. */
export declare function modelQueryError(error?: string | undefined | null): string

/** How long a one-off model query may take, in milliseconds. */
export declare function modelQueryTimeout(requested?: number | undefined | null): number

/** Usage filed under one model. */
export interface ModelUsage {
  model: string
  usage: TokenUsage
}

/** Starts the move and answers the settings; an empty `folder` is the default. */
export declare function moveArtifactsFolder(dataDir: string, projectId: string, sandboxes: Array<string>, folder: string, leaveMissing: boolean): Promise<string>

/**
 * Move `id` to the front of the full project order (a newly pinned project
 * lands on top of Pinned); added when absent. Proved in coc-api-core.
 */
export declare function moveProjectToFront(current: Array<string>, id: string): Array<string>

/**
 * Move `id` to `place` (from 0) in the full project order; the ids between
 * shift by one. A place past the end moves it last, a negative one first; an
 * id not in the order leaves the order as it is. Proved in coc-api-core.
 */
export declare function moveProjectToPlace(current: Array<string>, id: string, place: number): Array<string>

/**
 * Move an item into a folder of the repo's own task folder, or of
 * `destination`'s, another repo.
 */
export declare function moveTaskItem(repo: TaskRepoRequest, sourcePath: string, destinationFolder: string, destination?: TaskRepoRequest | undefined | null): Promise<TaskItemPath>

/**
 * Apply one edit to a target's comment list. `mutation_json` is
 * `{ op: 'update', updates } | { op: 'delete' } | { op: 'addReply', replyId, body }
 * | { op: 'updateReply', replyId, text } | { op: 'deleteReply', replyId } | { op: 'aiReply', replyId, text }`.
 * Returns `{ comments, index?, comment?, reply? }` or `{ error, status }`.
 */
export declare function mutateCommentsJson(commentsJson: string, commentId: string, mutationJson: string, now: string): string

/**
 * Apply one edit to one comment of a note, in one step. `mutationJson` is
 * what `mutateCommentsJson` takes; `commentsJson` is `{ comment?, reply? }`
 * or `{ error, status }`.
 */
export declare function mutateNoteCommentJson(request: NoteRootRequest, home: string, notePath: string, commentId: string, mutationJson: string, now: string): Promise<NoteCommentsRead>

/**
 * Runs one operation on the My Work notes in `notes_dir` (see
 * `my_work::run_on_disk`).
 */
export declare function myWorkNotesRun(notesDir: string, opJson: string): Promise<string>

/** Runs one operation on My Work note text (see `my_work::run`). */
export declare function myWorkTextRun(opJson: string): string

/** The repo a `name@server` reference names, or the reply. */
export declare function namedChatRemote(reference: string, servers: Array<NativeChatRemoteServer>, repos: Array<NativeChatRemoteRepo>): string | NativeChatRemoteRepo

/** A named task folder's path: empty for the repo's own, else a configured one. */
export declare function namedTaskFolder(repo: TaskRepoRequest, root: string): Promise<string>

/** What the post-response check knows. */
export interface NativeAutoCompactCheckInput {
  metadataJson?: string
  provider: string
  codexBackgroundCompaction: boolean
  currentTokensJson?: string
  turns: Array<NativeAutoCompactTurn>
  /** The bridge can look tasks up. */
  bridgeHasGetTask: boolean
  /** The recorded automatic task's status on the bridge. */
  bridgeTaskStatus?: string
  bridgeHasCompactionTask: boolean
  now: string
}

/**
 * The check's plan: an optional `reconciled` metadata write, then `action`
 * `skip` (`reason`, optional `write`), `failed` (`error`) or `claim`
 * (`write` is the claim).
 */
export interface NativeAutoCompactCheckPlan {
  reconciled?: string
  action: string
  reason?: string
  error?: string
  write?: string
}

/**
 * A resume plan: `error` for an unsupported stored state, else the write
 * (none when there is nothing to resume).
 */
export interface NativeAutoCompactResume {
  error?: string
  write?: NativeAutoCompactWrite
}

/** Validated settings, or the validation error. */
export interface NativeAutoCompactSettingsResult {
  error?: string
  enabled?: boolean
  thresholdTokens?: number
}

/** How an automatic compaction ended. */
export interface NativeAutoCompactSettleInput {
  metadataJson?: string
  taskId?: string
  unsupported: boolean
  error?: string
  tokensBefore?: number
  currentTokensJson?: string
  tokenLimitJson?: string
  now: string
}

/** One conversation turn as the check reads it. */
export interface NativeAutoCompactTurn {
  role: string
  displayOnly: boolean
  streaming: boolean
  turnIndex: number
}

/** A planned write: the next state and the metadata to store (JSON). */
export interface NativeAutoCompactWrite {
  state: string
  metadata: string
}

export interface NativeAutocompleteOptions {
  workspaceId?: string
  processId?: string
  limit?: number
  includeGlobalHistory?: boolean
}

/** Saved control metadata; values that are not strings are absent. */
export interface NativeBotControlClaim {
  keys: Array<string>
  state?: string
  source?: string
  controllerKey?: string
  controllerLabel?: string
  hasThreadUrl: boolean
  threadUrl?: string
}

/** A bridge's fixed identity in `metadata.botControl`. */
export interface NativeBotController {
  source: string
  key: string
  label: string
}

export interface NativeBranchMergedTarget {
  pr: PrIdentity
  /** The repository the merged-PR list call takes. */
  repo: string
}

/**
 * The workspaces and items one topic changed in since the subscription last
 * sent it. Empty when a change named none (meaning any).
 */
export interface NativeChangeScope {
  workspaceIds: Array<string>
  ids: Array<string>
}

export interface NativeChatAutoCompaction {
  status: string
  started: boolean
  messagesRemoved?: number
  tokensRemoved?: number
  outcome?: string
  paused: boolean
}

/** A chat bound to a commit or a pull request. */
export interface NativeChatBinding {
  key: string
  taskId: string
  createdAt: string
}

export interface NativeChatGitChanges {
  /** Porcelain v1 lines for `parseGitStatusPorcelain`. */
  ordinary: string
  conflicts: number
  tracking: boolean
}

export interface NativeChatGitCounts {
  staged: number
  unstaged: number
  untracked: number
  conflicts: number
  ahead?: number
}

export interface NativeChatProviderQuota {
  id: string
  failed: boolean
  windows: Array<NativeChatQuotaWindow>
}

export interface NativeChatQuotaWindow {
  type: string
  unlimited: boolean
  remaining?: number
  resetDate?: string
}

export interface NativeChatRecovery {
  /** The status to store: queued, completed, failed or cancelled. */
  status: string
  /** Schedule the restart "continue" resume for the chat. */
  resume: boolean
}

export interface NativeChatRemoteList {
  reply: Array<NativeHelpSegment>
  /** The numbered repos, for later `list topics <n.m>` commands. */
  repos: Array<NativeChatRemoteRepo>
}

/** A remote repo, with the reference and server name it is listed under. */
export interface NativeChatRemoteRepo {
  ref?: string
  serverId: string
  server?: string
  workspaceId: string
  name: string
  online?: boolean
}

export interface NativeChatRemoteServer {
  id: string
  name: string
  kind: string
  online: boolean
}

/** One chat of a topic list; times are epoch milliseconds. */
export interface NativeChatTopic {
  id: string
  status?: string
  title?: string
  customTitle?: string
  promptPreview?: string
  activity?: number
  created?: number
  pinned?: boolean
  workspaceId?: string
  repo?: string
  current?: boolean
}

/** A chat named by a `select topic` argument. */
export interface NativeChatTopicRef {
  workspaceId: string
  processId: string
}

export interface NativeChatWorkspace {
  id: string
  name?: string
  rootPath?: string
}

export interface NativeCiCheck {
  id: string
  name: string
  status: string
  detailsUrl?: string
}

export interface NativeCiCountEntry {
  key: string
  value: number
}

export interface NativeCiEvaluationInput {
  state: NativeCiMonitorState
  snapshot: NativeCiSnapshot
  inFlight: boolean
  manualCi: boolean
  now: number
  hasLogFetcher: boolean
  hasRerunner: boolean
  /** The log fetcher answered (`logs` is what it found, if anything). */
  logsFetched: boolean
  logs?: NativeCiFailureLogs
  /** Whether each requested run was re-run, in request order. */
  reruns?: Array<boolean>
}

export interface NativeCiEvaluationOutcome {
  fire: boolean
  next?: NativeCiNextState
  changed?: boolean
  /** `merged` or `closed`: disarm. */
  settled?: string
  actionPrompt?: string
  repairKind?: string
  prAutoFix?: NativeCiPrAutoFix
  retryLimitReached: boolean
  notice?: NativeCiKeyedText
  headsUp?: NativeCiKeyedText
}

/**
 * `outcome`, or a request: `fetchLogs` (indexes of the failing checks) or
 * `rerun` (the runs to re-run, in order).
 */
export interface NativeCiEvaluationStep {
  kind: string
  outcome?: NativeCiEvaluationOutcome
  failingChecks?: Array<number>
  runs?: Array<NativeCiRunRef>
}

export interface NativeCiFailedJob {
  name: string
  jobId?: string
  run: NativeCiRunRef
  infraReason?: string
}

export interface NativeCiFailureLogs {
  excerpt?: string
  jobs: Array<NativeCiFailedJob>
}

export interface NativeCiInfraFailedJob {
  name: string
  reason: string
}

export interface NativeCiInfraReruns {
  sha: string
  runs: Array<NativeCiCountEntry>
  note?: string
}

/** What the classifier looks at for one failed job. */
export interface NativeCiJobFailureEvidence {
  steps?: Array<NativeCiJobStep>
  log?: string
  annotations?: Array<string>
}

/** One step of a GitHub Actions job. */
export interface NativeCiJobStep {
  name?: string
  conclusion?: string
  number?: number
}

export interface NativeCiKeyedText {
  key: string
  text: string
}

/** The failed jobs found (undefined when none) and the lines for the debug log. */
export interface NativeCiLogsFetch {
  logs?: NativeCiFailureLogs
  debug: Array<string>
}

export interface NativeCiMergeability {
  state: string
  blockedReason?: string
}

/** The monitor fields the evaluator reads and writes; records are entry lists. */
export interface NativeCiMonitorState {
  lastSeenChecks: Array<NativeCiStatusEntry>
  repairScope?: string
  prKey?: string
  repairStatus?: string
  conflictAttempts?: Array<NativeCiCountEntry>
  conflictAttemptKey?: string
  conflictAwaitingHead?: string
  conflictBlocked?: string
  conflictNoticeKey?: string
  conflictSteerKey?: string
  attemptSha?: string
  attemptCount?: number
  attemptNotified?: boolean
  ciFailureWaitSince?: number
  infraReruns?: NativeCiInfraReruns
}

export interface NativeCiNextState {
  /** The event keys assigned, in first-assignment order. */
  assigned: Array<string>
  state: NativeCiMonitorState
}

export interface NativeCiPrAutoFix {
  kind: string
  prNumber: string
  prUrl?: string
  failingChecks?: number
}

export interface NativeCiRunRef {
  host: string
  owner: string
  repo: string
  runId: string
  attempt?: number
  completed?: boolean
}

/** A failing workflow run and the token to read it with. */
export interface NativeCiRunToken {
  run: NativeGithubActionsRun
  token: string
}

export interface NativeCiSnapshot {
  prStatus: string
  prNumber: string
  prUrl?: string
  headRef?: string
  headSha?: string
  baseSha?: string
  baseRef?: string
  prKey?: string
  checksHeadSha?: string
  mergeability?: NativeCiMergeability
  checks: Array<NativeCiCheck>
}

export interface NativeCiStatusEntry {
  key: string
  value: string
}

/**
 * A registration: send `token` as a bearer header to `mcpUrl` (HTTP MCP) or
 * give `endpoint` and `token` to the stdio bridge child.
 */
export interface NativeCocToolBridgeRegistration {
  token: string
  endpoint: string
  mcpUrl: string
}

/** One compaction batch. Bytes are UTF-16 code units of the rewritten columns. */
export interface NativeCompactionBatch {
  scanned: number
  rewritten: number
  bytesBefore: number
  bytesAfter: number
  /** The cursor for the next batch. */
  lastId: number
}

export interface NativeConflictGaveUpArgs {
  prNumber: string
  reason: string
  headRef?: string
  baseRef?: string
}

export interface NativeConflictHeadsUpArgs {
  prNumber: string
  headRef?: string
  baseRef?: string
  headSha?: string
  baseSha?: string
}

export interface NativeConversationSearchFilter {
  workspaceId?: string
  statuses?: Array<string>
  processType?: string
  since?: string
  until?: string
  limit?: number
  offset?: number
  includeArchived?: boolean
  earlierIn?: string
}

export interface NativeConversationSearchHit {
  processId: string
  turnIndex: number
  role: string
  snippet: string
  rank: number
  processTitle?: string
  promptPreview?: string
  processStatus: string
  processType: string
  workspaceId: string
  startTime: string
  timestamp: string
}

export interface NativeConversationSearchPage {
  results: Array<NativeConversationSearchHit>
  total: number
}

/** A cron after a change, what the change did, and the error to report. */
export interface NativeCronChange {
  cron: NativeCronEntry
  outcome: string
  error?: string
}

/** A `crons` row. Absent optional fields are `null` in the database. */
export interface NativeCronEntry {
  id: string
  processId: string
  description: string
  intervalMs: number
  status: string
  createdAt: string
  lastTickAt?: string
  nextTickAt?: string
  tickCount: number
  consecutiveFailures: number
  expiresAt: string
  pausedReason?: string
  prompt: string
  model?: string
  workspaceId?: string
}

/**
 * What the dashboard shows about `expr`: `error` is why it never runs, when it
 * is refused (`stillRuns`: it runs anyway, as saved); `description` the expression in words; `nextMs` the first run
 * after `afterMs` in `timeZone`. Never throws, so a schedule saved before the
 * check existed still reads.
 */
export interface NativeCronReport {
  error?: string
  stillRuns: boolean
  description: string
  nextMs?: number
}

/**
 * `skip-inactive`, `expire`, `pause` (with `reason`), `skip-inflight`,
 * `skip-running` or `enqueue`.
 */
export interface NativeCronTickAction {
  action: string
  reason?: string
}

export interface NativeCronTickInput {
  status: string
  /** `Date.parse(expiresAt)`; `NaN` never expires. */
  expiresAtMs: number
  nowMs: number
  wakeupCount: number
  inflight: boolean
  processStatus?: string
}

export interface NativeDatabaseOptions {
  readonly?: boolean
}

export interface NativeDeadPeerEvent {
  peer: string
  id: string
  type: string
  createdAt: string
  reason: string
}

/** The receipt a desktop result part names. */
export interface NativeDesktopResultMarker {
  receipt: string
  part: number
  total: number
}

export interface NativeExistingTaskRoot {
  absolutePath: string
  label: string
  /** `primary`, `legacy` or `configured`. */
  source: string
}

/** A preview; `type` says which of the optional fields are there. */
export interface NativeFilePreview {
  /** `directory`, `image`, `image-too-large` or `file`. */
  type: string
  path: string
  resolvedWorkspaceId: string
  name: string
  entries?: Array<PreviewDirectoryEntry>
  totalEntries?: number
  mimeType?: string
  data?: Buffer
  size?: number
  lines?: Array<string>
  totalLines?: number
  truncated?: boolean
  language?: string
  mtime?: number
  content?: string
}

/**
 * What the server knows when a follow-up message arrives for a chat; see
 * `FollowUpFacts` in coc-api-core for each field.
 */
export interface NativeFollowUpFacts {
  hasQueue: boolean
  compactionPending: boolean
  taskExists: boolean
  taskRunning: boolean
  taskQueued: boolean
  processLive: boolean
  changesMode: boolean
  browserDemo: boolean
  canSteer: boolean
  immediate: boolean
  plainWhileIdle: boolean
  review: boolean
  waitingInput: boolean
}

export interface NativeForkOptions {
  workspaceId?: string
  workingDirectory?: string
  keepTitle?: boolean
}

/** A GitHub Actions workflow run named by a check URL. */
export interface NativeGithubActionsRun {
  host: string
  owner: string
  repo: string
  runId: string
}

/** A help entry supplied by a consumer with its own grammar. */
export interface NativeHelpCommandSpec {
  group: string
  usage: string
  summary: string
  example?: string
}

/** One run of help text. */
export interface NativeHelpSegment {
  /** `text` (literal), `escape`, `strong` or `code`. */
  style: string
  text: string
  /**
   * For `strong`/`code` without that formatter: apply `escape` rather than
   * leaving the text as is.
   */
  escapeFallback: boolean
}

export interface NativeLabeledTaskRoot {
  absolutePath: string
  label: string
}

export interface NativeLoadedTerminalSession {
  meta: NativeTerminalMeta
  /** Raw scrollback bytes; empty when the `.log` is missing. */
  scrollback: Buffer
}

export interface NativeMaskVerdict {
  /** The mask names at least one path and every path is updatable. */
  accepted: boolean
  /** The indices of the paths that are not updatable, in mask order. */
  unknown: Array<number>
}

/** One parsed message, flattened; the wrapper rebuilds the tagged union. */
export interface NativeMessagingCommand {
  /** `list-repos`, `select-repo`, …, `chat`, `chat-explicit` or `invalid`. */
  type: string
  args: string
  /** `chat-explicit` only. */
  chatId?: string
  /** `chat`/`chat-explicit` with a mode prefix only. */
  mode?: string
  /** `list-topics` only. */
  verbose?: boolean
}

/** One control command's help entry. */
export interface NativeMessagingCommandSpec {
  type: string
  group: string
  usage: string
  summary: string
  example?: string
  /** Only these connectors parse and advertise the command; all when unset. */
  platforms?: Array<string>
}

/** A chat mode prefix and its help summary. */
export interface NativeMessagingModeSpec {
  mode: string
  summary: string
}

/** One `note_chat_bindings` row. */
export interface NativeNoteChatBinding {
  notePath: string
  taskId: string
  createdAt: string
}

/**
 * The normalized root path to write (`rootPath`), or a refusal
 * (`errorKind`: `not-found` | `invalid` | `exists`, and `errorMessage`).
 */
export interface NativeNotesRootChange {
  rootPath?: string
  errorKind?: string
  errorMessage?: string
}

export interface NativeNotesRootEntry {
  rootId: string
  label: string
  isDefault: boolean
  isProtected?: boolean
}

export interface NativePageWindow {
  start: number
  end: number
  /** The token of the next page; empty on the last page. */
  nextPageToken: string
}

export interface NativePeer {
  identity: string
  url: string
}

export interface NativePeerEvent {
  id: string
  type: string
  payloadJson: string
  from: string
  createdAt: string
  /** The sender's queue order; 0 for a request. */
  seq: number
  /** The sending database's epoch; empty for a request. */
  epoch: string
}

/** A received event for JS to handle; answer with `complete(token, ...)`. */
export interface NativePeerInbound {
  token: number
  /** The peer it came from (the link's identity). */
  sender: string
  event: NativePeerEvent
}

export interface NativePeerLink {
  peer: string
  url: string
  connected: boolean
  supported: boolean
  /** This server delivers its events to the peer itself. */
  delivering: boolean
  lastError?: string
}

/** Where this server's copy of shared data stands after a `Put`. */
export interface NativePeerPut {
  next: number
  done: boolean
  known: boolean
}

export interface NativePendingAskUserCount {
  processId: string
  count: number
}

/** Whose images they are. */
export interface NativePendingImageContext {
  platform: string
  conversationId: string
  threadId?: string
  senderId: string
}

/**
 * What an operation did. `refusal` is the code of a refused one; `ended`
 * lists the batches whose images are no longer needed, refused or not.
 */
export interface NativePendingImageOutcome {
  refusal?: string
  batch?: number
  count: number
  ended: Array<number>
}

export interface NativePendingImageRefusal {
  code: string
  message: string
}

/** The limits and texts of waiting images. */
export interface NativePendingImageRules {
  maxImages: number
  ttlMs: number
  maxContexts: number
  refusals: Array<NativePendingImageRefusal>
}

/** The repo and chat the images are for. */
export interface NativePendingImageTarget {
  workspaceId: string
  chatId?: string
}

export interface NativePinOrderEntry {
  id: string
  pinnedAt: string
}

export interface NativePluginHttpAnswer {
  status: number
  body: Buffer
  /** The number of the error the host function threw, with its message. */
  error?: number
  message?: string
}

/** The preparation semaphore's counts. */
export interface NativePrepareSlots {
  running: number
  waiting: number
}

/**
 * The semaphore after a step, and whether the caller runs (take) or wakes
 * the oldest waiter (release).
 */
export interface NativePrepareSlotStep {
  slots: NativePrepareSlots
  granted: boolean
}

export interface NativeProcessHistoryPage {
  process: Record<string, number | string | Buffer | null>
  /** Oldest first. */
  turns: Array<Record<string, number | string | Buffer | null>>
  totalTurns: number
  hasMore: boolean
}

export interface NativeProcessReadFilter {
  workspaceId?: string
  parentProcessId?: string
  statuses?: Array<string>
  processType?: string
  ids?: Array<string>
  since?: string
  until?: string
  limit?: number
  offset?: number
  excludeConversation?: boolean
  archived?: boolean
}

export interface NativeProcessRecord {
  process: Record<string, number | string | Buffer | null>
  turns: Array<Record<string, number | string | Buffer | null>>
}

export interface NativeProcessSchemaInfo {
  version: number
  minSupportedVersion: number
}

export interface NativeProcessWithTurns {
  process: Record<string, number | string | Buffer | null>
  turns?: Array<Record<string, number | string | Buffer | null>>
}

export interface NativePromptAutocompleteQuery {
  /** Escaped with `\`. */
  likePattern: string
  workspaceId?: string
  processId?: string
  limit: number
  includeGlobalHistory: boolean
}

/** Rows of `text`, `source`, `workspaceId`, `processId` and `timestamp`. */
export interface NativePromptAutocompleteRows {
  exactPrefixMatches: Array<Record<string, number | string | Buffer | null>>
  recentWorkspacePrompts: Array<Record<string, number | string | Buffer | null>>
  recentProcessTurns: Array<Record<string, number | string | Buffer | null>>
}

export interface NativePromptCompletion {
  text: string
  /** `initial` or `follow-up`. */
  source: string
}

/** A PR read, reduced to what its snapshot reads. `raw` fields cross as JSON text. */
export interface NativePrReadResult {
  status: string
  title?: string
  /** `{ mergeCommitSha, lastMergeCommitId, additions, deletions, changedFiles }`. */
  rawJson: string
  /** `mergedAt.getTime()` when it is a `Date`. */
  mergedAtMs?: number
}

/** The service that reads a PR and the remote URL its credentials are for. */
export interface NativePrServicePlan {
  remoteUrl: string
  provider: 'github' | 'ado'
  /** GitHub: the owner. */
  owner?: string
  /** Azure DevOps: the organization URL (always the PR's own organization). */
  orgUrl?: string
  project?: string
  repo?: string
}

export interface NativePrStatusSnapshot {
  status: string
  title: string
  url: string
  mergeCommit?: string
  additions?: number
  deletions?: number
  changedFiles?: number
  mergedAt?: string
}

/** `{ storageOriginId }` of a `PullRequestStorageScopeInput`. */
export interface NativePrStorageScope {
  storageOriginId?: string
}

/**
 * One PTY event. `kind` is `"data"` (with `data`) or `"exit"` (with
 * `exitCode`, and `signal` on Unix, `0` for a normal exit).
 */
export interface NativePtyEvent {
  kind: string
  data?: string
  exitCode?: number
  signal?: number
}

export interface NativePtySpawnOptions {
  file: string
  args: Array<string>
  /** Working directory; the current directory when absent. */
  cwd?: string
  /** The child's whole environment; this process's when absent. */
  env?: Record<string, string>
  cols: number
  rows: number
}

/**
 * One event type and the manager state it persists:
 * `items | control | gate | repo | none`.
 */
export interface NativeQueueChangeKind {
  eventType: string
  kind: string
}

/** The queue manager's state a change event needs (see `queueChangeKinds`). */
export interface NativeQueueChangeSnapshot {
  hasManager: boolean
  itemsJson?: string
  control?: NativeQueueControlState
  gateJson?: string
  repoPaused?: boolean
  pauseReasonJson?: string
}

export interface NativeQueueControlState {
  queuePaused: boolean
  queuePausedUntil?: number
  autopilotPaused: boolean
  autopilotPausedUntil?: number
  taskDelayMinutes?: number
  autopilotTaskDelayMinutes?: number
}

/** One repo's stored pause state to put back on its queue manager. */
export interface NativeQueueRepoControlRestore {
  repoId: string
  rootPath: string
  apply: boolean
  pauseRepo: boolean
  pauseReasonJson?: string
  queuePauseActive: boolean
  queuePausedUntil?: number
  autopilotPauseActive: boolean
  autopilotPausedUntil?: number
  taskDelayMinutes?: number
  autopilotTaskDelayMinutes?: number
  prGateJson?: string
  /** The control state to store once an expired pause was dropped. */
  expiredFix?: NativeQueueControlState
}

export interface NativeQueueRepoPath {
  repoId: string
  rootPath: string
}

/** Restored rows of one repo; `rootPath` absent means skipped. */
export interface NativeQueueRestoreGroup {
  repoId: string
  rootPath?: string
  count: number
  itemsJson: string
}

/** The task ids a remote request still needs, per workspace. */
export interface NativeQueueRetainedTasks {
  workspaceId: string
  taskIds: Array<string>
}

/**
 * What restart does with one interrupted running task: `action` is
 * `compaction-failed | need-retention | settled | requeue`.
 */
export interface NativeQueueRunningRestore {
  action: string
  chat?: boolean
  processId?: string
  historyCutoffTurnIndex?: number
}

/** A "Recently opened" entry to record. */
export interface NativeRecentOpenedWrite {
  number: number
  title: string
  webUrl?: string
}

export interface NativeRecentProcessFilter {
  workspaceId?: string
  since?: string
  until?: string
  excludeProcessId?: string
  limit?: number
  offset?: number
  includeArchived?: boolean
}

/** Failure evidence of one relayed request. */
export interface NativeRelayedRequestFailure {
  interruptionReason?: string
  content?: string
  processError?: string
  closed: boolean
}

export interface NativeRelayFailure {
  interrupted: boolean
  interruptionReason?: string
  content: string
}

export interface NativeRelayProjection {
  found: boolean
  pending: boolean
  closed: boolean
  answer?: string
  failure?: NativeRelayFailure
}

/** The parts of an `ask_user` question a chat reply is read against. */
export interface NativeRelayQuestion {
  type: string
  options?: Array<NativeRelayQuestionOption>
  /** A textarea question's draft. */
  defaultText?: string
  recommended?: number
}

export interface NativeRelayQuestionOption {
  value: string
  label: string
  description?: string
}

/** A read reply. An `answer` sets exactly one of `flag`, `text` and `list`. */
export interface NativeRelayQuestionReply {
  /** `answer`, `skip` or `invalid`. */
  kind: string
  flag?: boolean
  text?: string
  list?: Array<string>
  /** Textarea answers only: whether the draft was changed. */
  edited?: boolean
  /** `invalid` only. */
  error?: string
}

export interface NativeRepoEventSnapshotLimits {
  retentionMs: number
  maxItems: number
}

/**
 * The REST `RepoInfo` (`remoteUrl` absent when neither the workspace nor
 * git's origin has one).
 */
export interface NativeRepoInfo {
  id: string
  name?: string
  localPath: string
  headSha: string
  clonedAt: string
  remoteUrl?: string
}

/**
 * `kind` is `entry` (with `entryJson`), `ignored`, `top-level-triggers` or
 * `invalid-on` (with `error`).
 */
export interface NativeRepoScheduleFile {
  kind: string
  entryJson?: string
  error?: string
}

/** The workspace fields `toRepoInfo` reads. */
export interface NativeRepoWorkspace {
  id: string
  /** Carried through as given (older registries may lack it). */
  name?: string
  rootPath: string
  remoteUrl?: string
}

export interface NativeResetStart {
  provider: string
  model?: string
  reasoningEffort?: string
}

/** A resolved root (`rootId` set) or a refusal (`error` and `statusCode` set). */
export interface NativeResolvedNotesRoot {
  absolutePath?: string
  isDefault?: boolean
  isTaskDerived?: boolean
  rootId?: string
  error?: string
  statusCode?: number
}

/** A process's `endTime`: a `Date`'s time, or a stored string. */
export interface NativeRestartEndTime {
  ms?: number
  text?: string
}

/** What classification reads off a stored process. */
export interface NativeRestartProcess {
  archived: boolean
  workspaceId?: string
  status: string
  end?: NativeRestartEndTime
  error?: string
}

/**
 * One classification step: `skip` (with `reason`), `check-workspace`
 * (with `workspaceId`) or `interrupted` (with the `error` to record, if any).
 */
export interface NativeRestartVerdict {
  kind: string
  reason?: string
  workspaceId?: string
  error?: string
}

/** A review progress write (`lastSelectedFile: null` clears it). */
export interface NativeReviewProgressWrite {
  headSha: string
  reviewedFiles: Array<string>
  visitedFiles: Array<string>
  lastSelectedFile?: string
}

export interface NativeRunResult {
  changes: number
  lastInsertRowid: number
}

/** Whether one more sandbox may start; see `admit` in coc-api-core. */
export interface NativeSandboxAdmission {
  /** `admit`, `server-full` or `repo-full`. */
  kind: string
  /** For `repo-full`: the index in `requested` of the first full repository. */
  index?: number
}

export interface NativeSandboxCache {
  repos: Array<NativeSandboxCachedRepo>
  cacheBytes: number
}

export interface NativeSandboxCachedRepo {
  repo: string
  lastFetchAt?: string
}

export interface NativeSandboxHostLimits {
  maxBusy: number
  minAvailableMemBytes: number
}

export interface NativeSandboxKeyLimit {
  repo: string
  limit: number
}

export interface NativeSandboxParsedRepoUrl {
  url: string
  host: string
  segments: Array<string>
  name: string
}

export interface NativeSandboxPlan {
  ok: boolean
  repos: Array<NativeSandboxPlannedRepo>
  available: Array<NativeSandboxPlannedRepo>
  error?: string
}

export interface NativeSandboxPlannedRepo {
  parsed: NativeSandboxParsedRepoUrl
  name: string
  baseRef?: string
  readOnly: boolean
  setupCommand?: string
}

export interface NativeSandboxPlannedRepoRef {
  url: string
  name: string
}

export interface NativeSandboxPrewarmPlan {
  drop: Array<NativeSandboxSpareFile>
  warm: Array<NativeSandboxWarmTarget>
}

export interface NativeSandboxRepoLimit {
  target: string
  limit: number
}

export interface NativeSandboxRepoUrlParse {
  ok: boolean
  value?: NativeSandboxParsedRepoUrl
  error?: string
}

export interface NativeSandboxRepoUsage {
  repo: string
  active: number
  limit: number
}

export interface NativeSandboxRequestId {
  ok: boolean
  value?: string
  error?: string
}

export interface NativeSandboxSetup {
  command: string
  ok: boolean
  output?: string
}

export interface NativeSandboxSetupRun {
  ok: boolean
  output: string
}

export interface NativeSandboxSpare {
  id: string
  url: string
  name: string
  path: string
  state: string
  environmentId?: string
  createdAt: string
  baseSha?: string
  setup?: NativeSandboxSetup
}

export interface NativeSandboxSpareCandidate {
  index: number
  file: string
  spare: NativeSandboxSpare
}

export interface NativeSandboxSpareFile {
  file: string
  spare: NativeSandboxSpare
}

export interface NativeSandboxStatusInput {
  enabled: boolean
  freeBytes?: number
  minFreeBytes: number
  maxSandboxes: number
  maxPerRepo: number
  repoLimits: string
  records: Array<NativeSandboxStatusRecord>
  cached: Array<NativeSandboxCachedRepo>
  authHosts: Array<string>
}

export interface NativeSandboxStatusRecord {
  status: string
  urls: Array<string>
}

export interface NativeSandboxStatusSummary {
  state: string
  active: number
  preparing: number
  parked: number
  usage: Array<NativeSandboxRepoUsage>
  cached: Array<NativeSandboxCachedRepo>
  hosts: Array<string>
}

export interface NativeSandboxTrashEntry {
  id: string
  path: string
}

export interface NativeSandboxUpkeepRecord {
  rootPath: string
  status: string
  urls: Array<string>
  updatedAt: string
}

export interface NativeSandboxWarmTarget {
  record: number
  repo: number
}

export interface NativeSandboxWorktree {
  dir: string
  branch?: string
}

export interface NativeSandboxWorktreeEntry {
  dir: string
  branch?: string
  real: string
}

export interface NativeSandboxWorktrees {
  entries: Array<NativeSandboxWorktreeEntry>
  mine: string
}

export interface NativeScheduleRun {
  id: string
  scheduleId: string
  repoId: string
  startedAt: string
  completedAt?: string
  status: string
  trigger: string
  summary?: string
  error?: string
  durationMs?: number
  processId?: string
  taskId?: string
}

/** One schedule's runs, newest first. */
export interface NativeScheduleRunGroup {
  repoId: string
  scheduleId: string
  runs: Array<NativeScheduleRun>
}

export interface NativeSeenEntry {
  processId: string
  /** `null` marks the process unseen. */
  seenAt?: string
}

export interface NativeSettledWake {
  id: string
  note: string
}

export interface NativeSqliteReadStats {
  rows: Array<Record<string, number | string | Buffer | null>>
  vmSteps: number
  fullScanSteps: number
}

/** A running task's start and configured timeout. */
export interface NativeStaleTaskInput {
  startedAt?: number
  timeoutMs?: number
}

/** `ok`, `past-timeout` (mark stale) or `stale` (force-fail with `error`). */
export interface NativeStaleTaskVerdict {
  kind: string
  error?: string
  elapsed?: string
}

export interface NativeStorageCounts {
  processes: number
  workspaces: number
}

export interface NativeTaskDerivedNotesRoot {
  rootId: string
  absolutePath: string
  label: string
}

export interface NativeTaskGroupChildLink {
  role: string
  taskId?: string
  processId?: string
  itemKey?: string
  memberIndex?: number
  /** Defaults to now. */
  linkedAt?: string
}

export interface NativeTaskGroupFilter {
  type?: string
  statuses?: Array<string>
  includeHidden?: boolean
}

export interface NativeTaskGroupMembership {
  processId: string
  groupId: string
}

export interface NativeTaskRootInfo {
  absolutePath: string
  repoId: string
  relativeFolderPath: string
}

/** `{ dataDir, rootPath, workspaceId }`. */
export interface NativeTaskRootOptions {
  dataDir: string
  rootPath: string
  workspaceId: string
}

/** A request to take on. */
export interface NativeTeamsAdmission {
  workspaceId: string
  teamId: string
  channelId: string
  messageId: string
  rootId: string
  taskId: string
  processId: string
  requestId?: string
  admissionOnly: boolean
  pending: boolean
}

/**
 * Exactly one field is set: the new receipt's `file`, or the task the
 * message was taken on as before.
 */
export interface NativeTeamsAdmitted {
  file?: string
  duplicateOf?: string
}

/** How an answer's parts are labeled and bounded. */
export interface NativeTeamsAnswerLabels {
  request: string
  context?: string
  reservedContext?: string
  legacyAttribution: boolean
  maxBytes: number
}

/** What to do next with an answer: `source`, `send`, `done` or `stopped`. */
export interface NativeTeamsAnswerStep {
  kind: string
  /** What to send, or why the answer stopped. */
  text?: string
}

/** The chat a channel is bound to. */
export interface NativeTeamsChannelChat {
  workspaceId: string
  processId: string
}

/** A Teams channel as one account sees it. */
export interface NativeTeamsChannelIdentity {
  accountKey: string
  teamId: string
  channelId: string
}

/**
 * A channel's binding, or `unavailable` when the saved bindings can't be
 * relied on.
 */
export interface NativeTeamsChannelLookup {
  unavailable: boolean
  chat?: NativeTeamsChannelChat
}

/** The signed-in account, and the chat a message was read from. */
export interface NativeTeamsChatReader {
  tenantId: string
  userId: string
  chatId: string
  chatKind: string
}

export interface NativeTeamsChatSettings {
  /** `all`, `mentionsAndReplies` or `off`. */
  groups: string
  doNotDisturb: boolean
  muted: Array<string>
  storeAccount?: NativeTeamsStoreAccount
}

/** A receipt that is due, and the position to go on from. */
export interface NativeTeamsDueReceipt {
  cursor: number
  receipt: NativeTeamsReceipt
}

/** A queue task that ended. */
export interface NativeTeamsEndedTask {
  id: string
  workspaceId?: string
  processId?: string
  requestId?: string
  status: string
}

/** A message or thread in a channel. */
export interface NativeTeamsMessageRef {
  teamId: string
  channelId: string
  id: string
}

/** A relayed question's parts. */
export interface NativeTeamsQuestion {
  progress?: string
  question: string
  options: Array<string>
  draft?: string
  hint: string
}

/** The context of a reaction request, as the agent reads it. */
export interface NativeTeamsReactionContext {
  messageContext: string
  sourceText: string
  sourceHtml?: string
}

/** Exactly one field is set. */
export interface NativeTeamsReactionDecision {
  requestId?: string
  refused?: string
}

/** How a delegated request ended. */
export interface NativeTeamsReactionReport {
  /** `task` or `approval`. */
  kind: string
  /** `done` or `rejected`. */
  outcome: string
}

/** One receipt: its file, and its fields as JSON text. */
export interface NativeTeamsReceipt {
  file: string
  value: string
}

/** What giving up a binding takes: `done`, `shared` or `last`. */
export interface NativeTeamsRelease {
  kind: string
  /** The task that started the chat. */
  origin?: string
}

/** The message a reply answers. */
export interface NativeTeamsReplyTarget {
  quote: boolean
  messageId: string
  rootMessageId?: string
  text: string
}

/** What is known about a request and its chat. */
export interface NativeTeamsRequestState {
  followUp: boolean
  taskStatus?: string
  receiptStatus?: string
  chatStatus?: string
  turnFound: boolean
  answered: boolean
  closed: boolean
}

/** Either `ignored` is set, or `event_at` and `users` are. */
export interface NativeTeamsRobotReaction {
  ignored?: string
  eventAt: number
  users: Array<NativeTeamsRobotUser>
}

export interface NativeTeamsRobotUser {
  mri: string
  addedAt: number
}

export interface NativeTeamsStoreAccount {
  provider: string
  userId: string
}

/** What a thread's replies continue. */
export interface NativeTeamsThreadChat {
  /** The chat was selected in the thread, not started by its first message. */
  selected: boolean
  workspaceId: string
  processId?: string
  taskId?: string
  /** The thread's own binding was given up. */
  released: boolean
  /** Every request to the chat was given up. */
  chatReleased: boolean
}

/** One field of a user's state to set; without `value` it is cleared. */
export interface NativeTeamsUserChange {
  field: string
  value?: string
}

/** What a Teams user has selected; `null` is nothing. */
export interface NativeTeamsUserState {
  selectedRepo: string | null
  selectedTopic: string | null
  lastActiveTopic: string | null
}

/** A session's `.json` record. */
export interface NativeTerminalMeta {
  id: string
  workspaceId: string
  shell: string
  cwd: string
  title: string
  createdAt: number
  lastActivity: number
  /** `"running"` or `"exited"`. */
  status: string
  exitedAt?: number
  exitCode?: number
  truncated: boolean
}

/**
 * `kind` is `"ok"` (with `workspaceId`, `cwd`, `cwdFallback`),
 * `"not-found"` or `"running"`.
 */
export interface NativeTerminalRestartPlan {
  kind: string
  workspaceId?: string
  cwd?: string
  cwdFallback?: boolean
}

export interface NativeTerminalScrollback {
  data: string
  truncated: boolean
}

/** One session's state, without its scrollback. */
export interface NativeTerminalSession {
  id: string
  workspaceId: string
  cols: number
  rows: number
  shell: string
  cwd: string
  title: string
  createdAt: number
  lastActivity: number
  status: string
  exitedAt?: number
  exitCode?: number
  bufferBytes: number
  truncated: boolean
}

export interface NativeToolInventory {
  /** `unavailable`, `pending` or `captured`. */
  state: string
  turn?: NativeToolInventoryTurn
  /** The captured inventory, as JSON text. */
  snapshot?: string
}

export interface NativeToolInventoryTurn {
  workspaceId: string
  processId: string
  turnId: string
  turnIndex: number
  provider: string
  startedAt: string
}

export interface NativeTriggerActionRoute {
  ownerCheck: boolean
  error?: string
  durable: boolean
}

/** What the tick expected the stored trigger to still be. */
export interface NativeTriggerClaimExpectation {
  status: string
  revision: number
  lastTickAt?: string
}

export interface NativeTriggerDeliveryAdmitted {
  patch: Array<NativeTriggerPatchOp>
  /** Cancel the timer (a paused watch ends with this repair). */
  disarm: boolean
}

/** Before one delivery attempt: `skip`, `exhausted` or `attempt`, with its patch. */
export interface NativeTriggerDeliveryStart {
  kind: string
  patch: Array<NativeTriggerPatchOp>
}

export interface NativeTriggerMonitorReuse {
  index: number
  error?: string
  update?: Array<NativeTriggerPatchOp>
  upgrade: boolean
}

/**
 * One ordered assignment: `target[path...] = JSON.parse(value)`, or
 * `undefined` when `value` is absent.
 */
export interface NativeTriggerPatchOp {
  path: Array<string>
  value?: string
}

/** A PR's state and head as the provider reports them now. */
export interface NativeTriggerPrHead {
  prStatus: string
  headSha?: string
}

export interface NativeTriggerRecheck {
  id: string
  nextTickAt: string
}

/** One `triggers` row; `event`, `action`, `binding` and `delivery` are JSON text. */
export interface NativeTriggerRecord {
  id: string
  workspaceId: string
  processId: string
  status: string
  event: string
  action: string
  inFlight: boolean
  createdAt: string
  /** `null` never expires. */
  expiresAt?: string
  lastTickAt?: string
  nextTickAt?: string
  revision: number
  binding?: string
  outcome?: string
  outcomeReason?: string
  delivery?: string
}

export interface NativeTriggerRemoval {
  patch: Array<NativeTriggerPatchOp>
  /** Keep the row (a fix is in flight). */
  keep: boolean
}

/** `current`, `stale` (with the reason) or `readPr`. */
export interface NativeTriggerStaleCheck {
  kind: string
  reason?: string
}

export interface NativeTriggerStatusChange {
  patch: Array<NativeTriggerPatchOp>
  arm: boolean
  emit: string
  error?: string
}

export interface NativeTriggerTermination {
  patch: Array<NativeTriggerPatchOp>
  /** `trigger-expired` or `trigger-disarmed`. */
  emit: string
}

/** What a tick does with the evaluator's outcome. */
export interface NativeTriggerTickRoute {
  /** `deliverPending`, `releaseStale`, `wait`, `fire`, `suppress` or `observe`. */
  route: string
  deliveryId?: string
  reason?: string
  /** Thrown by a manual repair. */
  error?: string
}

/** Which turns to read; an absent field does not restrict. */
export interface NativeTurnPerformanceQuery {
  days?: number
  processId?: string
  firstTurnOnly: boolean
  statuses: Array<string>
  /** The reference time of `days`, epoch milliseconds. */
  nowMs: number
}

/** A `turn_performance` row. Absent optional fields are `null` in the database. */
export interface NativeTurnPerformanceRow {
  id: string
  processId: string
  turnIndex: number
  workspaceId?: string
  provider?: string
  model?: string
  effortTier?: string
  mode?: string
  kind?: string
  enqueuedAt?: string
  startedAt: string
  firstOutputAt?: string
  endedAt: string
  ttftMs?: number
  queueWaitMs?: number
  generationMs?: number
  wallMs: number
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  tpsGeneration?: number
  tpsWall?: number
  status: string
}

/** An agent wake-up of the owner thread; `firesAtMs` is `Date.parse(firesAt)`. */
export interface NativeWakeCandidate {
  id: string
  status: string
  firesAt: string
  firesAtMs: number
}

export interface NativeWakeupEntry {
  id: string
  processId: string
  prompt: string
  model?: string
  status: string
  createdAt: string
  firesAt: string
  firedAt?: string
  failureReason?: string
  workspaceId?: string
}

export interface NativeWakeupTimes {
  createdAt: string
  firesAt: string
}

/** What a feed-driven Watch stream does next. */
export interface NativeWatchStep {
  /**
   * `delay` (sleep `ms`, then ask again), `read`, or `wait` (wait for the
   * topic at most `ms`, then ask again).
   */
  kind: string
  ms: number
}

export interface NativeWatchSubscriptionOptions {
  workspaceId: string
  root: string
  recursive: boolean
  ignoreDirs: Array<string>
  extensions: Array<string>
  respectGitignore: boolean
  debounceMs: number
}

/** A container turn relayed to WhatsApp. */
export interface NativeWhatsAppOutbound {
  role: string
  agent: string
  repo: string
  title: string
  content: string
  userName?: string
}

/** A question asked over WhatsApp. */
export interface NativeWhatsAppQuestion {
  progress?: string
  question: string
  options: Array<string>
  draft?: string
  hint: string
}

/**
 * An execution context. `kind` is `windows` or `wsl`; the other fields are
 * set only for the kind they belong to.
 */
export interface NativeWorkspaceExecutionContext {
  kind: 'windows' | 'wsl'
  workingDirectory?: string
  linuxWorkingDirectory?: string
  distro?: string
  originalWorkingDirectory?: string
}

export declare function needsRelocationCheck(content: string, anchor: BaseAnchorData, startLine: number, endLine: number, startColumn: number, endColumn: number): boolean

/** A new comment from a request body, or `{ error }`. */
export declare function newNoteCommentJson(bodyJson: string, id: string, now: string): string

/**
 * The first minute after `afterMs` that `expr` matches in the IANA zone
 * `timeZone` (UTC when unknown), as epoch milliseconds, or `null` when
 * nothing matches within 366 days. Throws as `validateCronExpression` does.
 */
export declare function nextCronTimeMs(expr: string, afterMs: number, timeZone: string): number | null

/**
 * The index of the buffered message a finished turn starts (the first one
 * not obsolete; the obsolete ones before it are dropped), or `null` when
 * none remains or the chat was cancelled. Proved in coc-api-core.
 */
export declare function nextPendingToDrain(obsolete: Array<boolean>, cancelled: boolean): number | null

/**
 * `normaliseExcalidrawScene` of JSON text (`isText`: the raw string the
 * tool received) or of a parsed value serialized to JSON.
 */
export declare function normaliseExcalidrawScene(raw: string, isText: boolean): ExcalidrawSceneResult

/** `normalizeCanvasLanguage`. */
export declare function normalizeCanvasLanguage(raw: string): string | null

/** The price-table id for a model name. */
export declare function normalizeCopilotModelId(modelId: string): string

/** A folder as the trusted list stores and compares it. */
export declare function normalizeCopilotTrustedFolder(folder: string): string

/** `normalizeExecutionPath`. */
export declare function normalizeExecutionPath(pathLike: string): string

/** `normalizeExecutionPathAsync`. */
export declare function normalizeExecutionPathAsync(pathLike: string): Promise<string>

export declare function normalizeGlobalPreferencesForReadJson(globalJson: string): string

/** The POSIX workspace-relative form used for matching. */
export declare function normalizeLanguageServerPath(filePath: string): string

/**
 * A root-relative note path with forward slashes only; `null` when it is
 * empty, absolute, or has `.` or `..` segments.
 */
export declare function normalizeNotePath(path: string): string | null

/** Normalize a Git URL for grouping, preserving casing and Azure DevOps aliases. */
export declare function normalizeRemoteUrl(raw: string): string

/** Protocol-sensitive normalization used by historical remote hashes. */
export declare function normalizeRemoteUrlForHash(raw: string): string

/** `normalizeScheduleMode` for a string mode (`ask` or `autopilot`). */
export declare function normalizeScheduleModeText(mode: string): string | null

/** `normalizeScheduleProvider` for a string provider. */
export declare function normalizeScheduleProviderText(provider: string): string | null

export declare function normalizeText(text: string): string

/** `normalizeWslExecutionPath`. */
export declare function normalizeWslExecutionPath(linuxPath: string, distro?: string | undefined | null): string

/**
 * The file behind an attachment path, which must be in the root's
 * attachment folder. The file itself may be missing.
 */
export declare function noteAttachmentFile(request: NoteRootRequest, path: string): Promise<NoteAttachmentResult>

/**
 * A stored attachment (`path` as notes reference it, `rootId`), the file
 * behind one (`path` absolute), or a refusal.
 */
export interface NoteAttachmentResult {
  path?: string
  rootId?: string
  error?: string
  statusCode?: number
}

/** A note comment as a resolve prompt item. */
export declare function noteCommentResolveItemJson(commentJson: string): ResolveCommentItem

/**
 * A note's comments (`commentsJson`), the text of a file that is not JSON
 * (`invalidText`), or a refusal.
 */
export interface NoteCommentsRead {
  commentsJson?: string
  invalidText?: string
  error?: string
  statusCode?: number
}

/** Mark every cached `documents` listing stale, after a write with raw SQL. */
export declare function noteDocumentsWritten(): void

/** The folder of a normalized note path; `null` at the notes root. */
export declare function notePathSection(path: string): string | null

/** The notes root a request names, before it is resolved. */
export interface NoteRootRequest {
  dataDir: string
  workspaceId: string
  workspaceRoot?: string
  /** The `root` parameter; absent, empty or `default` is the managed root. */
  root?: string
  /** The workspace's `additionalNotesRoots` preference. */
  additionalRoots?: Array<string>
}

/** Which regime a content read or write runs under. */
export interface NotesContentOptions {
  /** The managed default root, with the absolute-path escape hatch. */
  isDefaultRoot: boolean
  /**
   * Directories an absolute path may live under when `isDefaultRoot`.
   * Computed in Node, which knows the workspace data dir, the home
   * directory and the workspace root. Ignored for a selected root.
   */
  allowedPrefixes?: Array<string>
}

/** The path a create actually used — for a page, with `.md` appended. */
export interface NotesCreatedEntry {
  path: string
  /** `notebook`, `section` or `page`. */
  kind: string
}

/** Everything the delete route needs for the chat-binding cascade. */
export interface NotesDeleteResult {
  /** `file` or `dir`. */
  kind: string
  rel: string
}

/**
 * The scope a search uses. When `created`, subscribe to `absolutePath` and
 * `close` the scope if that fails; `closed` is the scope it replaces.
 */
export interface NoteSearchOpened {
  scope: number
  created: boolean
  absolutePath: string
  closed?: number
}

/** An index refresh to run: these files, or the whole index without `files`. */
export interface NoteSearchRefresh {
  files?: Array<string>
}

/** One notes root to search, already authorized. */
export interface NoteSearchScope {
  workspaceId: string
  rootId: string
  absolutePath: string
  isDefault: boolean
  isTaskDerived?: boolean
}

/** Which regime a create, rename, delete or order write runs under. */
export interface NotesEntryOptions {
  /**
   * Only the managed default root protects system folders and resolves with
   * plain containment instead of the strict resolver.
   */
  isDefaultRoot: boolean
  /**
   * Folder names the default root refuses to rename or delete. Passed in so
   * `SYSTEM_FOLDER_NAMES` stays a single list in TypeScript.
   */
  systemFolderNames?: Array<string>
}

/** A note's text and the mtime the client sends back as its optimistic lock. */
export interface NotesFileContent {
  content: string
  mtimeMs: number
}

/** Commit everything, or only `paths` as a named checkpoint. */
export declare function notesGitCommit(notesDir: string, message?: string | undefined | null, paths?: Array<string> | undefined | null): Promise<NotesGitCommitOutcome>

/** What a commit did; `hash` and `message` only when it committed. */
export interface NotesGitCommitOutcome {
  committed: boolean
  hash?: string
  message?: string
}

/** Remove the repo's `.git`; the notes stay. */
export declare function notesGitDeinit(notesDir: string): Promise<void>

/** The working tree's changes, or one commit's. */
export declare function notesGitDiff(notesDir: string, hash?: string | undefined | null): Promise<Array<NotesGitDiffEntry>>

/** `NotesGitDiffFile`. */
export interface NotesGitDiffEntry {
  path: string
  status: string
  diff: string
}

/** Commits that touched one file (`limit` 1–200). */
export declare function notesGitFileLog(notesDir: string, relPath: string, limit: number): Promise<Array<NotesGitFileVersion>>

/** `NoteFileVersion`. */
export interface NotesGitFileVersion {
  hash: string
  shortHash: string
  message: string
  date: string
  isNamedCheckpoint: boolean
}

/** Create the folder and initialize the repo (idempotent). */
export declare function notesGitInit(notesDir: string): Promise<void>

/** One page of history (`limit` 1–100, 0 or NaN: 20); failures are `[]`. */
export declare function notesGitLog(notesDir: string, limit: number, offset: number): Promise<Array<NotesGitLogItem>>

/** `NotesGitLogEntry`. */
export interface NotesGitLogItem {
  hash: string
  shortHash: string
  message: string
  date: string
  filesChanged: number
}

/** A file's text at a revision. */
export declare function notesGitReadRevision(notesDir: string, hash: string, relPath: string): Promise<string>

/** Wipe the notes folder and clone the origin into it; answers the branch. */
export declare function notesGitResetFromOrigin(notesDir: string, remoteUrl: string, branch?: string | undefined | null): Promise<string>

/** Overwrite a file with its text at a revision; answers its `mtimeMs`. */
export declare function notesGitRestoreFile(notesDir: string, relPath: string, hash: string): Promise<number>

/** Working-tree status; a missing folder or repo is `initialized: false`. */
export declare function notesGitStatus(notesDir: string): Promise<NotesGitStatusResult>

/** `NotesGitStatus`. */
export interface NotesGitStatusResult {
  initialized: boolean
  branch: string
  clean: boolean
  staged: Array<string>
  unstaged: Array<string>
  untracked: Array<string>
  totalChanges: number
  hasUpstream: boolean
  ahead?: number
  behind?: number
}

/** Commit, rebase onto `origin/<branch>` and push. */
export declare function notesGitSync(notesDir: string, remoteUrl: string, branch?: string | undefined | null): Promise<NotesGitSyncOutcome>

/** `NotesGitSyncResult`. */
export interface NotesGitSyncOutcome {
  branch: string
  committed: boolean
  pulled: boolean
  pushed: boolean
}

/** Filesystem policy for one resolved Notes root. */
export interface NotesIndexBuildOptions {
  /**
   * Skip every symbolic-link entry. External and task-derived Notes roots
   * enable this to prevent reads outside the resolved root.
   */
  skipSymlinks?: boolean
}

/** One filename or content-line match. */
export interface NotesMatch {
  /** Zero for a filename match, otherwise the one-based content line. */
  line: number
  /** The original basename or line text, without lowercase normalization. */
  text: string
}

/** Everything the rename route needs for the chat-binding cascade. */
export interface NotesRenameResult {
  /**
   * `file` or `dir`, absent when the renamed entry could not be stat'd
   * afterwards. The route then skips the cascade, as it always has.
   */
  kind?: string
  oldRel: string
  newRel: string
  /** The destination with `.md` appended when the source was a file. */
  effectiveNewPath: string
}

/** The second argument of the TypeScript `resolveSafeNotesPath` helper. */
export interface NotesSafePathOptions {
  /** Permit the empty path, meaning the root directory itself. */
  allowRoot?: boolean
  /** Reject a path with any symlink between the root and the target. */
  rejectSymlinks?: boolean
}

/**
 * Success fields or `{ error, statusCode }` — the union the TypeScript helper
 * returned, kept intact because every caller branches rather than catches.
 */
export interface NotesSafePathResult {
  /** Lexical path to use for the filesystem operation, on success. */
  absolutePath?: string
  /** Forward-slash path relative to the root, on success. */
  relativePath?: string
  /** The 403 body, on refusal. */
  error?: string
  /** Always 403 when `error` is set. */
  statusCode?: number
}

/** The bounded response from one Notes index search. */
export interface NotesSearchResponse {
  results: Array<NotesSearchResult>
  truncated: boolean
}

/** All matches for one root-relative Markdown path. */
export interface NotesSearchResult {
  /** Root-relative path with `/` separators on every platform. */
  path: string
  /** Filename match first, followed by content matches in line order. */
  matches: Array<NotesMatch>
}

/**
 * Scan a Notes root recursively: folders before pages, each by name, with
 * the names in a folder's `.order.json` first.
 */
export declare function notesTree(root: string, options: NotesTreeOptions): Promise<Array<NotesTreeNode>>

/** One notebook, section or page of the Notes tree, siblings in display order. */
export interface NotesTreeNode {
  name: string
  /** Root-relative path with `/` separators on every platform. */
  path: string
  type: 'notebook' | 'section' | 'page'
  /** Present, possibly empty, exactly for a folder. */
  children?: Array<NotesTreeNode>
  /** ISO-8601 mtime, present only for a page. */
  lastModifiedAt?: string
}

/** Which regime a tree scan runs under. */
export interface NotesTreeOptions {
  /**
   * The managed default root trusts its own contents. Any other root skips
   * symlinks and routes even the `.order.json` read through containment.
   */
  isDefaultRoot: boolean
}

/** The two ways an autosave can end, as one object. */
export interface NotesWriteResult {
  /** `written` or `conflict`. */
  status: string
  /** The new mtime, on `written`. */
  mtimeMs?: number
  /** The mtime on disk, on `conflict`. */
  currentMtime?: number
  /** The content on disk, on `conflict`, so the SPA can offer a merge. */
  currentContent?: string
}

/** The repo an `n.m` number names, or the reply. */
export declare function numberedChatRemote(reference: string, listed?: Array<NativeChatRemoteRepo> | undefined | null): string | NativeChatRemoteRepo

export declare function offsetToLineColumn(content: string, offset: number): LineColumn

/**
 * Open a patch store. A WSL scope requires its distro and absolute Linux root;
 * only host scopes execute Git inside Rust.
 */
export declare function openGitPatchStore(workspaceId: string, root: string, distro?: string | undefined | null): GitPatchStore

/**
 * Open an authenticated-transport patch scope. Source metadata contains no
 * credentials; beginTransport fingerprints supplied bytes, never mutable refs.
 */
export declare function openRemoteGitPatchStore(workspaceId: string, root: string, source: RemotePatchSource, distro?: string | undefined | null): GitPatchStore

/**
 * Open the backend for an already-resolved repository root. Indexes older
 * than `ttlMs` (default 10 s) are re-walked in the background on next use.
 */
export declare function openRepoFiles(root: string, ttlMs?: number | undefined | null): RepoFiles

/** `null` for a command outside a thread, which needs no history. */
export declare function openTeamsCommandHistory(command: string): NativeTeamsCommandHistory | null

/**
 * Run one operation of the page comment store (`comments::page_service`) in
 * this process. Throws when the store belongs to coc-server.
 */
export declare function pageCommentsCallJson(dataDir: string, op: string, argsJson: string): string

/**
 * The offset a list RPC's `page_token` names: 0 for the empty token, the
 * number for 1 to 15 ASCII digits, `None` (a bad token) for anything else.
 * Proved in coc-api-core.
 */
export declare function pageOffset(token: string): number | null

/**
 * The page size to serve: `requested`, or `fallback` when it is 0 or not a
 * whole number, never above `max`. `max` counts as at least 1 and `fallback`
 * is kept between 1 and `max`.
 */
export declare function pageSize(requested: number, fallback: number, max: number): number

/**
 * The window of a `total`-item list starting at `offset` with at most `size`
 * items (at least 1). Proved to stay in the list, end the paging and meet
 * the next window.
 */
export declare function pageWindow(total: number, offset: number, size: number): NativePageWindow

export declare function parseCodeBlocks(content: string): Array<CodeBlock>

/** Parse and validate the file's text (`invalid JSON` is an error too). */
export declare function parseDevTunnelConfigText(text: string): DevTunnelConfigParse

/**
 * Validate a value given as JSON text (`JSON.stringify(value)`); `null` or
 * absent text is "not a JSON object".
 */
export declare function parseDevTunnelConfigValue(json?: string | undefined | null): DevTunnelConfigParse

/** Connected hosts reported by `devtunnel show <id>`. */
export declare function parseDevTunnelHostConnections(output: string): number | null

/** The unique HTTP ports in `devtunnel port list` output (JSON or table). */
export declare function parseDevTunnelHttpPorts(output: string): Array<number>

export declare function parseDevTunnelPublicUrl(url: string): DevTunnelPublicUrlParts | null

/** The edits in the model's reply; none when it is not the JSON asked for. */
export declare function parseDictationEdits(reply: string): Array<VoiceDictationEdit>

export declare function parseFoundryEndpoint(output: string): string | null

/** Compactions in a journal slice (text). */
export declare function parseFreehandJournalCompactions(text: string): Array<FreehandJournalCompaction>

/** Usage in a journal slice (text); `null` without a model call. */
export declare function parseFreehandJournalUsage(text: string, tokenLimit?: number | undefined | null): FreehandJournalUsage | null

/**
 * Parse `--porcelain=v2 --branch` text produced somewhere else.
 *
 * The WSL twin of {@link git_repository_status}: those repositories run git
 * through `wsl.exe` in TypeScript, and this keeps the parser a single
 * implementation rather than two that drift.
 */
export declare function parseGitBranchStatus(output: string): Promise<GitRepositoryStatus>

export declare function parseGithubActionsRun(detailsUrl?: string | undefined | null): NativeGithubActionsRun | null

/**
 * Parse supplied host, WSL or remote unified-patch text on a libuv worker.
 * No Git execution, repository lookup, authentication or cached state is involved.
 */
export declare function parseGitPatch(raw: string): Promise<PatchFile[]>

/**
 * Parse porcelain text that was produced somewhere else.
 *
 * This exists for repositories inside a WSL distro: those run git through
 * `wsl.exe` in TypeScript and never reach {@link git_status_entries}, but the
 * parser must still be the single one in the codebase. The work stays on a
 * worker thread because a large repository's status output runs to megabytes.
 */
export declare function parseGitStatusPorcelain(output: string): Promise<GitStatusEntry[]>

/** `parseKustoState`: the validated state as JSON text. */
export declare function parseKustoState(content?: string | undefined | null): string

export declare function parseMermaidBlocks(content: string): Array<CodeBlock>

/**
 * Parse one inbound message with the shared grammar. `platform` (`teams` or
 * `whatsapp`) enables that connector's platform-limited commands;
 * `fixedTeamsChannel` applies with `teams` only.
 */
export declare function parseMessagingCommand(text: string, platformName?: string | undefined | null, fixedTeamsChannel?: boolean | undefined | null): NativeMessagingCommand

/** The fields a page comment update may change, or `{ error }`. */
export declare function parsePageCommentUpdateJson(bodyJson: string): string

/** Parse a supported PR web URL. Invalid identities return null. */
export declare function parsePullRequestUrl(input: string): PrIdentity | null

/** Read a chat reply as the answer to `question`. */
export declare function parseRelayQuestionReply(question: NativeRelayQuestion, text: string): NativeRelayQuestionReply

/**
 * Parse an `on:` block given as JSON text: `{ ok: true, value: { cron?,
 * events } }` or `{ ok: false, error }`, as JSON text.
 */
export declare function parseRepoScheduleOnBlock(rawJson: string): string

/**
 * `SKILL.md` text parsed as the JSON text of `{ description?, version?,
 * variables?, output?, promptBody? }`.
 */
export declare function parseSkillMd(content: string): string

export declare function parseSseBlock(block: string): SseFrame | null

export declare function parseSseBuffer(buffer: string): SseBuffer

export declare function parseTable(lines: Array<string>, startIndex: number): ParsedTableAt | null

export declare function parseTableAlignments(line: string): Array<'left' | 'center' | 'right'>

export declare function parseTableRow(line: string): Array<string>

export declare function parseTables(content: string): Array<ParsedTable>

export declare function parseWslUncPath(p: string): WslUncPath | null

/**
 * Pause a cron (outcome `paused`). With `requireActive`, a cron that is not
 * active is left as is (outcome `refused`, with the error).
 */
export declare function pauseCronEntry(cron: NativeCronEntry, reason: string, requireActive: boolean): NativeCronChange

/** Runs one operation (`op` names it; see `peer_channel::routing::run`). */
export declare function peerChannelRun(opJson: string): string

export declare function pendingImageRules(): NativePendingImageRules

export interface PendingMcpOAuth {
  id: string
  serverName: string
  serverUrl: string
  authorizationUrl?: string
  processId?: string
  workspaceId?: string
  status: string
  createdAt: number
  updatedAt: number
  error?: string
  originalMessage?: string
  originalTurnIndex?: number
}

export declare function perJobLineBudget(jobCount: number, maxLines: number, maxJobLines: number): number

/** A rough sound-alike key: "get hub" and "GitHub" both give "gtb". */
export declare function phoneticKey(text: string): string

export declare function pickFoundryWhisperModel(ids: Array<string>, preferred: string): string | null

/** Indexes of the topics the local list shows, in order. */
export declare function pickLocalChatTopics(topics: Array<NativeChatTopic>, workspaceIds: Array<string>, now: number): Array<number>

/** A chat and its new pin time. */
export interface PinnedChat {
  id: string
  pinnedAt: string
}

/** One item of a pin order: a chat id, or a group's type and id. */
export interface PinOrderItem {
  type?: string
  id: string
}

/** The chats a pin order moved, and every pinned group. */
export interface PinOrderResult {
  chats: Array<PinnedChat>
  groups: Array<ChatGroupState>
}

/**
 * Where each item of a reply's timeline goes once mid-text steering markers
 * move to the end of the text they interrupted.
 */
export declare function planSteeringCuts(items: Array<SteeringCutInput>): Array<SteeringCutOutput>

/**
 * Plan a mirror copy of one tree over another: the old `copyDirContents`
 * decisions, in the order it made them.
 */
export declare function planSyncMirror(input: SyncMirrorPlanInput): Array<SyncMirrorOp>

/** Decide the reconcile's union merge of two trees. Paths are unique per side. */
export declare function planSyncUnionMerge(local: Array<SyncTreeFile>, remote: Array<SyncTreeFile>): SyncMergePlan

/** The chat's live CI monitor for the candidate's PR, and what reusing it changes. */
export declare function planTriggerMonitorReuse(candidateJson: string, existingJson: Array<string>, now: number, watch: boolean): NativeTriggerMonitorReuse | null

export declare function pluginsDataDir(root: string, id: string): string

export declare function pluginsDataKey(id: string): string

/** `{ ok: { files, skipped } } | { error }` as JSON text. */
export declare function pluginsExtractTarball(gz: Buffer, destDir: string, subdir: string | undefined | null, cwd: string): Promise<string>

export declare function pluginsIsEnabled(enablementJson: string, id: string, projectId?: string | undefined | null, chatId?: string | undefined | null): boolean

export declare function pluginsIsValidName(name: string): boolean

export declare function pluginsNormalizeRepoPath(path: string): string

/** `{ owner, repo }` as JSON text, or null. */
export declare function pluginsParseGithubRepo(value: string): string | null

/** `{ host, owner, repo, ref?, path? }` as JSON text, or null. */
export declare function pluginsParseGithubSpec(spec: string): string | null

/**
 * A catalog entry's normalized source as JSON text. `source_json` is the
 * raw `source` value (`null` when absent).
 */
export declare function pluginsParseSource(sourceJson: string, pluginRoot: string): string

export declare function pluginsReadManifest(dir: string, fallbackName?: string | undefined | null): Promise<string>

export declare function pluginsReadMarketplace(root: string): Promise<string>

/** The normalized state as JSON text. */
export declare function pluginsReadState(root: string): Promise<string>

/** Skill folders of `[{ dir, hasSkills }]` (JSON text). */
export declare function pluginsSkillDirectories(pluginsJson: string): Promise<string[]>

export declare function pluginsSourceUrl(sourceJson: string, marketplaceJson?: string | undefined | null): string | null

/** A merge result: the merged preferences and the validated patch, as JSON. */
export interface PreferencesPatchJson {
  preferencesJson: string
  patchJson: string
}

/** The LLM tool registry lists and notes-root limit validation filters with. */
export interface PreferencesToolPolicy {
  removedLlmTools: Array<string>
  nonGateableLlmTools: Array<string>
  defaultApprovalRequiredLlmTools: Array<string>
  maxAdditionalNotesRoots: number
}

/** Metadata batch for WSL, sharing the host plan. */
export declare function prepareGitCommitFiles(commit: string): Promise<string[][]>

export declare function prepareGitHistory(options: GitLogOptions, rev?: string | undefined | null, fixedSearch?: boolean | undefined | null): Array<string>

/** Shared host/WSL revision command plan, preserving each comparison mode. */
export declare function prepareGitRevisionPatch(mode: string, base: string, head?: string | undefined | null, path?: string | undefined | null, contextLines?: number | undefined | null): Promise<string[]>

export declare function prepareGitWorkingTreePatch(scope: string, path?: string | undefined | null, context?: number | undefined | null): Promise<string[][]>

/**
 * What "Resolve with AI" on a note with these comments sends:
 * `{ run, total }` or `{ error, status? }`.
 */
export declare function prepareNoteResolveJson(workspaceId: string, notePath: string, commentsJson: string, bodyJson: string): string

export interface PrErrorInfo {
  /** The HTTP status, when the error carries a numeric one. */
  status?: number
  rateLimited: boolean
}

export interface PreviewDirectoryEntry {
  name: string
  isDirectory: boolean
}

/** Resolve a path and check that it may be read. */
export declare function previewFileTarget(workspace: PreviewRequest, path: string): Promise<PreviewFileTarget>

/** A path that may be read, as asked for and as it is on disk. */
export interface PreviewFileTarget {
  /** The resolved path, links kept; what answers report. */
  resolvedPath: string
  /** Its real path, checked to stay inside an allowed root. */
  realPath: string
  /** The workspace the file belongs to (a member, for project paths). */
  resolvedWorkspaceId: string
}

/** A live member repo of a project. */
export interface PreviewMember {
  workspaceId: string
  rootPath: string
}

/** The workspace a preview is for, with what the caller looked up about it. */
export interface PreviewRequest {
  dataDir: string
  workspaceId: string
  rootPath: string
  isProject: boolean
  /** A project's live members, in order. */
  members: Array<PreviewMember>
  /** A sandbox's checkouts, in order. */
  checkouts: Array<string>
  /** Folders outside the workspace that may be read. */
  trustedDirs: Array<string>
}

/**
 * A file's first `lines` lines (20 when absent or invalid, 0 for all, at
 * most 500), an image, or a folder's first entries.
 */
export declare function previewWorkspaceFile(workspace: PreviewRequest, path: string, lines?: number | undefined | null): Promise<NativeFilePreview>

/** Whether a process has the process database at `path` open. */
export declare function processDatabaseInUse(path: string): boolean

/** Join transported NUL metadata and resolve its comparison parent on a worker. */
export declare function processGitCommitMetadata(nameStatus: string, numstat: string, parents: string): Promise<GitCommitFiles>

export declare function processGitHistory(output: string): Promise<GitLogCommit[]>

/** Shared supplied-patch processing, including summaries and truncation. */
export declare function processGitPatch(raw: string, maxLines?: number | undefined | null): Promise<PatchResult>

/**
 * Save and describe what a message carries. In `images`, `null` stands for an
 * entry that is not text.
 */
export declare function processMessageAttachments(uploads: Array<AttachmentUpload> | undefined | null, images: Array<string | undefined | null>, dir: string, tmpDir: string): MessageAttachments

/**
 * A chat result object's JSON (`JSON.stringify`) without `toolCalls`,
 * `timeline` and `pendingSuggestions`, which its final turn already stores.
 */
export declare function processResultText(json: string): string

/**
 * The schema version `initializeProcessDatabase` stamps and the oldest one
 * it upgrades.
 */
export declare function processSchemaInfo(): NativeProcessSchemaInfo

/**
 * When a running process started, as text to compare; null when it is gone or
 * does not let itself be read. A recycled PID has another start.
 */
export declare function processStartedAt(pid: number): Promise<string | null>

/** One process as listed. */
export interface ProcessTreeRow {
  pid: number
  ppid: number
  /** Process group id (POSIX only). */
  pgid?: number
  /** Executable name, used to detect a recycled PID. */
  name: string
}

/** A frozen set of processes that belonged to one root when captured. */
export interface ProcessTreeSnapshot {
  rootPid: number
  members: Array<ProcessTreeRow>
}

/** What `terminateProcessTree` did. */
export interface ProcessTreeTermination {
  /** PIDs that were signalled. */
  signalled: Array<number>
  /** PIDs still alive after the forced kill. */
  survivors: Array<number>
}

/**
 * Runs one stateless operation (`op` names it; see
 * `project_activity::run`). Answers `null` for no value.
 */
export declare function projectActivityRun(opJson: string): string

/** What changed in a chat that may notify. */
export interface ProjectChatChange {
  /** `ask`, `decision`, `failed` or `finished`. */
  change: string
  /** The decision card that opened (local chats). */
  decisionId?: string
}

/**
 * Packs a project's own skills and MCP servers for another server's sandbox,
 * or keeps what another server sent (see `repo_groups::extensions::run`).
 * Whole skill folders move, so it runs on the blocking pool.
 */
export declare function projectExtensionsRun(dataDir: string, opJson: string): Promise<string>

/** The Content-Type a project file is served with. */
export declare function projectFileContentType(file: string): string

/**
 * Runs one operation on a project's files folder (`op` names it; see
 * `project_files::run`).
 */
export declare function projectFilesRun(root: string, opJson: string): string

/** Writes a project file, creating its folders; answers its entry. */
export declare function projectFilesWrite(root: string, relative: string, data: Buffer): string

/**
 * Number and total size of the files under `dir` (0 when it is missing),
 * counted on the blocking pool.
 */
export declare function projectFolderSize(dir: string): Promise<FolderSize>

/**
 * `{ enabled, reasoningEfforts, effortTiers }` of a provider, from the config
 * file's `models`.
 */
export declare function providerModelSettingsJson(modelsJson: string, provider: string): string

/**
 * `pausedByQuota` is absent when the queue runs, else whether this rule
 * paused it.
 */
export declare function providerQuotaPause(quota: TightestProviderQuota | undefined | null, rule: ProviderQuotaPauseRule, pausedByQuota: boolean | undefined | null, now: number): ProviderQuotaPauseChange

/** What the quota rule does to the queue now; neither field when nothing. */
export interface ProviderQuotaPauseChange {
  pauseUntil?: number
  resume: boolean
}

/** When a low quota pauses the queue. */
export interface ProviderQuotaPauseRule {
  /** Pause at or below this fraction left. */
  threshold: number
  /** Don't pause when the plan allows use past the quota. */
  respectOverage: boolean
}

export interface ProviderQuotaResult {
  id: 'copilot' | 'codex' | 'claude' | 'freehand'
  quotaTypes: ProviderQuotaType[]
  error?: string
}

export interface ProviderQuotaType {
  type: string
  isUnlimitedEntitlement: boolean
  usedRequests: number
  entitlementRequests: number
  remainingPercentage: number
  usageAllowedWithExhaustedQuota: boolean
  overage: number
  resetDate?: string
}

/**
 * Stateless functions: account resolution, remote parsing, GitHub sign-in,
 * the Azure CLI account list. `fetch` (HTTP) and `az` (run `az`) are host
 * callbacks the functions that need them use.
 */
export declare function providersCall(name: string, argsJson: string, fetch?: ((request: string) => Promise<string>) | undefined | null, az?: ((request: string) => Promise<string>) | undefined | null): Promise<string>

/**
 * The pure functions of [`providers_call`] (remote parsing, account rules,
 * `githubApiBase`, ...), synchronously: they never wait on a host callback.
 */
export declare function providersCallSync(name: string, argsJson: string): string

/**
 * Register the Azure DevOps token callback (once per process). It receives
 * `{op:'get', namespace, account, resource, expiryMarginSeconds}` and answers
 * `{accessToken, expiresAt, accountId}`, or `{op:'dispose', namespace}`.
 */
export declare function providersConfigure(token: (request: string) => Promise<string>): void

/**
 * `ProviderFactory.createPullRequestsService`: the service for a remote, or
 * why there is none. `credentialsJson` is `{githubToken?, adoOrgUrl?}`,
 * `optionsJson` is `{dataDir?, githubToken?, adoAccount?}`.
 */
export declare function providersCreateService(remoteUrl: string, credentialsJson: string, optionsJson: string): Promise<ProviderServiceHandle>

/**
 * The Azure DevOps token resolver, the calls that wait: `resolve(options)` and
 * `resolveValue(options)`, and `adoUserId(orgUrl, bearer)`.
 */
export declare function providersTokenCall(op: string, argsJson: string): Promise<string>

/**
 * The token resolver calls that return at once: `warm(options)`,
 * `invalidate(dataDir?, account?)`, `dispose(dataDir?)`, `reset`.
 */
export declare function providersTokenSync(op: string, argsJson: string): string

/** `repoPath.split('/').pop()`. */
export declare function prRepoName(repoPath: string): string

export declare function prServicePlan(provider: string, host: string, repoPath: string): NativePrServicePlan

/** The earliest pending wake-up and the note it runs with. */
export declare function prSettledWake(candidates: Array<NativeWakeCandidate>, status: string, prNumber: string): NativeSettledWake | null

export declare function prStatusSnapshot(provider: string, url: string, result: NativePrReadResult): NativePrStatusSnapshot

export interface PullRequestChatContext {
  prId: string
  repoId?: string
  prNumber?: number
  prTitle?: string
  originId?: string
}

export interface PullRequestDetectionOptions {
  remoteUrl?: string | null
}

/**
 * Browser/server PR objects accepted by created-time ordering. JavaScript
 * Date/Number primitives project these into the native ordering facts.
 */
export interface PullRequestSortable {
  createdAt?: string | Date | null
  number?: number
  id?: number | string
}

export declare function queueBuildImplementPlanPrSubmitPrompt(input: ImplementPlanPrSubmitPromptInput): string

/** Every queue change event type with the manager state it persists. */
export declare function queueChangeKinds(): Array<NativeQueueChangeKind>

/** One chat job of a queue snapshot. */
export interface QueueChatJob {
  processId: string
  /** The workspace the job was queued for. */
  owner?: string
  /** Its payload is a Ralph task's. */
  ralph: boolean
  /** The payload's mode. */
  mode?: string
}

/** The mode of each job, in order; `null` when it is unknown. */
export declare function queueChatJobModes(database: NativeDatabaseHandle | undefined | null, jobs: Array<QueueChatJob>): Array<'ask' | 'autopilot' | 'ralph' | null>

/**
 * One concurrency option: `present` says whether the options object had
 * the key at all (`value` absent with `present` is `undefined`).
 */
export interface QueueExecutorConcurrencyOption {
  present: boolean
  value?: number
}

export interface QueueExecutorConcurrencyOptions {
  max: QueueExecutorConcurrencyOption
  shared: QueueExecutorConcurrencyOption
  exclusive: QueueExecutorConcurrencyOption
}

/** A failed task's fate: `retry` with the wait and the attempt it reports. */
export interface QueueExecutorFailurePlan {
  retry: boolean
  delayMs?: number
  attempt?: number
}

/** What the shared and exclusive slots hold. */
export interface QueueExecutorSlotCounts {
  sharedLimit: number
  sharedRunning: number
  exclusiveLimit: number
  exclusiveRunning: number
}

export declare function queueExtractImplementPlanPrSubmitResult(response: string): ImplementPlanPrSubmitExtract

/** A timed freeze's deadline, or the `RangeError` message for its hours. */
export interface QueueFreezeUntil {
  until?: number
  error?: string
}

/**
 * What adding a finished task did: its key, and the keys trimmed off the
 * oldest end (the new key among them when the cap keeps nothing).
 */
export interface QueueHistoryAdd {
  key: number
  trimmed: Array<number>
}

/** A history entry: its key, the task's id and its status. */
export interface QueueHistoryItem {
  key: number
  id: string
  status?: string
}

export interface QueueHistoryQuery {
  type?: string
  status?: Array<string>
  limit?: number
}

/** What the history merge reads of a row. */
export interface QueueHistoryRowKey {
  id?: string
  type?: string
  /** `String(row.status)`. */
  status: string
  /** `Number(row.completedAt)`; absent for null or undefined. */
  completedAt?: number
  createdAt?: number
}

/** A history task's status that can hold a successor back. */
export interface QueueHistoryStatus {
  id: string
  status: string
}

export declare function queueImplementPlanReference(context?: any | undefined | null, prompt?: any | undefined | null): string

/** `ImageBlobStore.loadImages` on a worker, as JSON text of the array. */
export declare function queueLoadImageBlobs(filePath: string): Promise<string>

/** The rows to answer, as indices into `memory` followed by `persisted`. */
export declare function queueMergeHistory(memory: Array<QueueHistoryRowKey>, persisted: Array<QueueHistoryRowKey>, query: QueueHistoryQuery): Array<number>

export declare function queueOpDurationHours(value: QueueOpInput): QueueOpNumberAnswer

export declare function queueOpFailReason(value: QueueOpInput): string

/** An unknown JavaScript value. */
export interface QueueOpInput {
  /** `typeof` (`null` for null). */
  kind: string
  number?: number
  /** `String(value)`. */
  text: string
}

/** A check's answer: `error`, or the number (absent for `undefined`). */
export interface QueueOpNumberAnswer {
  error?: QueueOpRejection
  value?: number
}

export declare function queueOpPauseMarker(afterIndex: QueueOpInput, durationHours: QueueOpInput, scope: QueueOpInput): QueueOpPauseMarkerAnswer

export interface QueueOpPauseMarkerAnswer {
  error?: QueueOpRejection
  afterIndex?: number
  durationHours?: number
  scope?: string
}

export declare function queueOpPauseScope(value: QueueOpInput): QueueOpTextAnswer

/** `until_parsed` is `Date.parse(String(until))` for a non-number `until`. */
export declare function queueOpPauseUntil(durationHours: QueueOpInput, until: QueueOpInput, untilParsed: number, now: number): QueueOpNumberAnswer

export declare function queueOpPosition(value: QueueOpInput): QueueOpNumberAnswer

export interface QueueOpRejection {
  status: number
  message: string
}

export declare function queueOpRequiredScope(value: QueueOpInput): QueueOpTextAnswer

export declare function queueOpTaskDelay(scope: QueueOpInput, delayMinutes: QueueOpInput): QueueOpTaskDelayAnswer

export interface QueueOpTaskDelayAnswer {
  error?: QueueOpRejection
  scope?: string
  /** Absent for `null`. */
  delayMinutes?: number
}

/** A check's answer: `error`, or the text value (absent for `undefined`). */
export interface QueueOpTextAnswer {
  error?: QueueOpRejection
  value?: string
}

export declare function queueOpTypeFilter(value: QueueOpInput): QueueOpTextAnswer

/** Which same-conversation task a newly admitted one waits for. */
export interface QueueOrderAdmission {
  /**
   * Whether `config.processPredecessorId` is written (to `predecessorId`,
   * `undefined` when absent).
   */
  setPredecessor: boolean
  predecessorId?: string
  /** Keys of queued tasks that now wait for the new task, in queue order. */
  heads: Array<number>
}

/**
 * A queued or running item as the order holds it. `key` is absent for a
 * running task (running tasks are named by id).
 */
export interface QueueOrderItem {
  key?: number
  status?: string
  entry: QueueSchedulerEntry
}

/** A queued task an edit by id found: its key and whether it moved. */
export interface QueueOrderMove {
  key: number
  moved: boolean
}

/** A queued item: its key and its index in the queue. */
export interface QueueOrderSlot {
  key: number
  index: number
}

/** What expired by `now`; nothing is applied. */
export interface QueueOrderSweep {
  resume: boolean
  resumeAutopilot: boolean
  /** Keys of queued tasks whose timed freeze ended, in queue order. */
  unfreeze: Array<number>
}

/**
 * A queued task moved to the top: its key and, when it moved, the key of
 * the item that headed the queue.
 */
export interface QueueOrderTopMove {
  key: number
  headKey?: number
}

/** Why a repository was paused: the caller's JSON. */
export interface QueuePauseReason {
  repoId: string
  reason: string
}

export interface QueueRegistryAdmission {
  path: string
  slot: number
  added: boolean
}

export interface QueueRegistryKey {
  path: string
  slot: number
}

export interface QueueRegistryRelocation {
  slot: number
  previous: string
  next: string
}

export interface QueueRegistryTotals {
  queued: number
  running: number
  completed: number
  failed: number
  cancelled: number
  total: number
}

export interface QueueRepoMove {
  previous: string
  next: string
}

/** `resolveTaskPrompt` as JSON text of the row. */
export declare function queueResolveTaskPrompt(taskId: string, taskType?: string | undefined | null, payload?: any | undefined | null): string

/** One queue item. A pause marker sets only `marker` and `id`. */
export interface QueueSchedulerEntry {
  marker?: boolean
  id: string
  /** `high`, `normal` or `low`; anything else, or none, ranks as `NaN`. */
  priority?: string
  /** Epoch ms; absent is `NaN`. */
  createdAt?: number
  /** `task.processId` when a non-empty string. */
  processId?: string
  /**
   * The conversation the task executes in (`processId ?? payload.processId
   * ?? 'queue_' + id` for chat), when a string.
   */
  ownerProcessId?: string
  /** `config.processPredecessorId`; the stored order derives its status. */
  predecessorId?: string
  frozen?: boolean
  frozenUntil?: number
  admitted?: boolean
  /** The manager's `isExclusive` answer; absent without a classifier. */
  exclusive?: boolean
  /** `getTaskRepoId(task) ?? task.repoId`, when non-empty. */
  repoId?: string
  /** `getTaskRepoId(task)`, when non-empty: what a repository pause matches. */
  pausedRepoId?: string
  /** `config.prGate.chainId`. */
  chainId?: string
  /** `continuationOfSessionId`, when non-empty. */
  continuationOf?: string
  /** `config.respectQueueBarriers`. */
  respectBarriers?: boolean
}

/** A conversation an execution owns until it settles. */
export interface QueueStateReservation {
  taskId: string
  processId: string
}

/** Everything the state holds. */
export interface QueueStateSnapshot {
  paused: boolean
  /** When the queue pause ends; absent for a manual pause. */
  pausedUntil?: number
  autopilotPaused: boolean
  autopilotPausedUntil?: number
  /** Configured cooldown minutes per scope; absent when off. */
  allDelayMinutes?: number
  autopilotDelayMinutes?: number
  /**
   * When the last task in scope ended; absent when none has, or the wait
   * was skipped.
   */
  allLastEndAt?: number
  autopilotLastEndAt?: number
  draining: boolean
  /** In pause order. */
  pausedRepos: Array<string>
  /** Conversations of running tasks, in start order. */
  runningProcessIds: Array<string>
  executionReservations: Array<QueueStateReservation>
}

/** `getStats()`: counts, pauses, cooldowns and the first pause reason. */
export interface QueueStateStats {
  queued: number
  running: number
  completed: number
  failed: number
  cancelled: number
  total: number
  isPaused: boolean
  pausedUntil?: number
  isDraining: boolean
  pausedRepos: Array<string>
  isAutopilotPaused: boolean
  autopilotPausedUntil?: number
  /** The `all` cooldown when one is set. */
  taskDelayMinutes?: number
  /** When it elapses, when it holds anything back. */
  taskDelayUntil?: number
  autopilotTaskDelayMinutes?: number
  autopilotTaskDelayUntil?: number
  /** The first pause reason, as the caller's JSON. */
  pauseReason?: string
}

/** The result for a block `JSON.parse` read. */
export declare function queueValidateImplementPlanPrSubmitResult(parsed?: any | undefined | null): ImplementPlanPrSubmitResultEntry

/** `buildFinalCheckPrompt`. */
export declare function ralphBuildFinalCheckPrompt(inputJson: string): string

/** `buildRalphIterationPrompt`. */
export declare function ralphBuildIterationPrompt(inputJson: string): string

/** `buildRalphIterationTask`, as JSON. */
export declare function ralphBuildIterationTask(inputJson: string): string

/** `buildRalphSubmitPrompt`. */
export declare function ralphBuildSubmitPrompt(inputJson: string): string

/** `buildRalphSubmitTask`, as JSON. */
export declare function ralphBuildSubmitTask(inputJson: string): string

/** `buildRalphSynthesisPrompt`. */
export declare function ralphBuildSynthesisPrompt(extraGuidance?: string | undefined | null, seedGoal?: string | undefined | null): string

export interface RalphContext {
  originalGoal: string
  maxIterations?: number
  currentIteration?: number
  sessionId?: string
  loopIndex?: number
  phase?: 'grilling' | 'executing' | 'complete'
  humanInput?: {iteration:number;answeredAt:string;answers:Array<{question:string;answer:string|string[]}>;note?:string}
  finalCheck?: {kind:'goal-gap-check';checkIndex:number;sourceIteration:number;loopIndex:number}
  submit?: {kind:'submit-pr';submitIndex:number}
}

/** `decideRalphFinalCheckActions` without `adapterContext`, as JSON; `nowIso` is required. */
export declare function ralphDecideFinalCheckActions(inputJson: string, jsonError: (arg: string) => string): string

/** `decideRalphIterationActions` without `adapterContext`, as JSON. */
export declare function ralphDecideIterationActions(inputJson: string, jsonError: (arg: string) => string): string

/** `formatHumanInputSection`; `request_context` is the asking request's `context`. */
export declare function ralphFormatHumanInputSection(inputJson: string, requestContext?: string | undefined | null): string

/** `formatProgressSection`. */
export declare function ralphFormatProgressSection(iteration: number, signal: string, timestamp: string, body?: string | undefined | null): string

/** `extractGoalSpecFromGrillingResponse`. */
export declare function ralphGrillingExtractGoalSpec(text?: string | undefined | null): string | null

/** `RalphGrillingStore.goalPath`. */
export declare function ralphGrillingGoalPath(dataDir: string, workspaceId: string, sessionId: string): string

/** `goalRevision`: sha256 (hex) of the trimmed text. */
export declare function ralphGrillingGoalRevision(text: string): string

/** `isValidRalphGoal`. */
export declare function ralphGrillingIsValidGoal(text: string): boolean

/** Runs one grilling operation (see `grilling::run`). */
export declare function ralphGrillingRun(dataDir: string, opJson: string): Promise<string>

/** `parseProgressSections`: JSON array of `{ iteration, signal, timestamp, body }`. */
export declare function ralphParseProgressSections(progressMd: string): string

/** `parseRalphSubmitResult`, as JSON. */
export declare function ralphParseSubmitResult(response: string, jsonError: (arg: string) => string): string

/** `planRalphSubmit` for a session record, as JSON. */
export declare function ralphPlanSubmit(recordJson: string): string

/** The answer to a step that asks. */
export interface RalphRunAnswer {
  /** The answer, as JSON. */
  value?: string
  /** The call threw, with this message. */
  error?: string
}

/** Start a run (see `ralph::run::run`) on a blocking worker. */
export declare function ralphRunStart(jobJson: string, nowIso: string): Promise<RalphRun>

/** Something a run tells or asks its caller. */
export interface RalphRunStep {
  /**
   * Told: `debug`, `info` or `warn` (a log line), `changed` (the saved
   * session record) and `done`. Asked, to be answered before the next
   * step: `enqueue`, `complete`, `awaitingInput`, `markAwaitingInput`,
   * `repair`, `headSha` and `jsonError`.
   */
  kind: string
  /** The step's value, as JSON. */
  value?: string
  /**
   * `done`: why the run failed, tagged as the session store tags it.
   * Absent with `failed` set when publishing threw.
   */
  error?: string
  failed: boolean
}

/** `getSessionDir` and the three file paths under it. */
export declare function ralphSessionPaths(dataDir: string, workspaceId: string, sessionId: string): RalphSessionPaths

/** The paths of one Ralph session, as `path.join` builds them on this host. */
export interface RalphSessionPaths {
  sessionDir: string
  progressPath: string
  contextPath: string
  recordPath: string
}

/**
 * Runs one store operation (`op` names the TypeScript method; see
 * `session_store::run`). `now_iso` stands in for arguments left out.
 */
export declare function ralphSessionStoreRun(dataDir: string, opJson: string, nowIso: string): Promise<string>

/** `RALPH_SYNTHESIS_HINT_MAX_LENGTH`. */
export declare function ralphSynthesisHintMaxLength(): number

/** A file match with the complete native ordering tuple. */
export interface RankedFileMatch {
  path: string
  score: number
  /** Matched UTF-16 offsets within `path`, ascending. */
  indices: Array<number>
  ranking: FileMatchRanking
}

/** `readVersionMeta`: a snapshot's metadata as JSON text. */
export declare function readCanvasVersionMeta(file: string): string

/** The latest context usage of `threadId`, with the rollout path it came from. */
export declare function readCodexRolloutContextUsage(threadId: string, sessionsRoot: string, cachedPath?: string | undefined | null): Promise<CodexRolloutContextUsage | null>

/** The model of the newest `turn_context` record (tail first, then head). */
export declare function readCodexRolloutModel(rolloutPath: string): Promise<string | null>

/** The newest `token_count` occupancy within the last 64 KB of a rollout. */
export declare function readCodexRolloutTailTokens(rolloutPath: string): Promise<number | null>

/**
 * Read one Codex item (JSON text) in `phase` (`started`, `updated` or
 * `completed`). Unparseable JSON reads as an item that is nothing.
 */
export declare function readCodexToolItem(item: string, phase: string): CodexToolItemView

/**
 * Status and still-valid access token for one server in the Copilot SDK's
 * `mcp-oauth-config` directory. `serverType` short-circuits stdio servers.
 */
export declare function readCopilotMcpServerAuth(cacheDir: string, nowMs: number, serverUrl?: string | undefined | null, serverType?: string | undefined | null): McpOAuthCachedAuth

/**
 * Reconstruct `<sessionStateDir>/<sessionId>/events.jsonl` from the GitHub
 * Copilot CLI as the JSON text of `ReconstructedConversationTurn[]`.
 * Resolves `null` for an unsafe id, a missing or unreadable log, or a log
 * without usable turns.
 */
export declare function readCopilotSessionState(sessionStateDir: string, sessionId: string): Promise<string | null>

/** Compactions in what the journal gained after byte `start`. */
export declare function readFreehandJournalCompactions(path: string, start: number): Promise<FreehandJournalCompaction[]>

/**
 * Usage in what the journal gained after byte `start`; `null` when nothing
 * new or no model call.
 */
export declare function readFreehandJournalUsage(path: string, start: number, tokenLimit?: number | undefined | null): Promise<FreehandJournalUsage | null>

/** The file's global preferences, normalized for read. */
export declare function readGlobalPreferencesFile(filePath: string): string

/**
 * A workspace's notice ledger as JSON text, checked; imports the Teams rows
 * of `archived_file` when there is no `file` yet.
 */
export declare function readJobNoticeLedger(file: string, archivedFile: string, workspaceId: string): string

/** The stored configuration as JSON text: `{ value, status, warnings }`. */
export declare function readLanguageServerConfig(dataDir: string, workspaceId: string): string

/** Read one note's text and mtime. Rejects with a 404 when it is missing. */
export declare function readNote(root: string, path: string, options: NotesContentOptions): Promise<NotesFileContent>

/**
 * Read a note's comments file, either version, as version 2 comments.
 * `notePath` is relative to the root, or absolute on the default root.
 */
export declare function readNoteCommentsJson(request: NoteRootRequest, home: string, notePath: string): Promise<NoteCommentsRead>

/**
 * One generic password from the OS credential store, or `null`: the macOS
 * Keychain through `/usr/bin/security`, the Linux Secret Service by
 * `service` and `username` attributes, nothing elsewhere. Never throws.
 */
export declare function readOsSecret(service: string, account: string): string | null

/** `{ global? }` from the global preferences file, `{}` when missing or bad. */
export declare function readPreferencesFile(filePath: string): string

/** A repo's validated preferences, `{}` when missing or bad. */
export declare function readRepoPreferencesFile(filePath: string, policyIn: PreferencesToolPolicy): string

/**
 * One skill directory, `skillDir` named `name`, as the JSON text of one
 * `readSkillFolder` entry; `null` when `<skillDir>/SKILL.md` does not exist.
 * Links are followed.
 */
export declare function readSkillDirectory(skillDir: string, name: string): Promise<string | null>

/**
 * Every skill directory directly under `installPath` (a directory, not a
 * link, holding a `SKILL.md`), in readdir order, as the JSON text of
 * `{ name, description?, version?, variables?, output?, promptBody?,
 * references, scripts }[]`. A missing or unreadable folder resolves `[]`; an
 * unreadable `SKILL.md` lists the skill without its fields.
 */
export declare function readSkillFolder(installPath: string): Promise<string>

export declare function readTaskFile(repo: TaskRepoRequest, path: string, root: string): Promise<TaskFileText>

export declare function readTeamsChatSettings(file: string): NativeTeamsChatSettings

/** The report an answer ends with. */
export declare function readTeamsReactionReport(answer: string, requestId: string): NativeTeamsReactionReport | null

/** Reads who has the Robot reaction from `{eventTime, emotions}`. */
export declare function readTeamsRobotReaction(conversationId: string, messageId: string, event: string): NativeTeamsRobotReaction

/** A workspace's WhatsApp request receipts as JSON text, checked. */
export declare function readWhatsAppReceipts(file: string, workspaceId: string): string

export declare function referenceArtifactPath(value: string, isString: boolean): boolean

export declare function referenceCanvasBuild(argsJson: string): string

export declare function referenceCanvasParse(href: string): CanvasReference | null

export declare function referenceChatLink(server: string, workspace: string, process: string, artifact?: string | undefined | null): string

export declare function referenceChatParse(hash: string): DashboardChatReference | null

export declare function referenceChatStyle(value: string, editable: boolean): boolean

export interface ReferenceGrillingContext {
  skills: Array<string>
  ralph: ReferenceGrillingPhase
}

export interface ReferenceGrillingPhase {
  phase: 'grilling'
  sessionId: string
}

export declare function referenceGrillingSubmission(prompt: string, sessionId: string, skills: Array<string>): ReferenceGrillingSubmission

export interface ReferenceGrillingSubmission {
  mode: 'ask'
  prompt: string
  context: ReferenceGrillingContext
}

export declare function referenceHelperConstants(): string

export declare function referencePullRequestSettled(value: string): boolean

export declare function referenceRalphContext(payload: boolean, metadata: boolean): number

export declare function referenceReceipt(value: string): boolean

export declare function referenceRemoteBase(base: string, pageOrigin?: string | undefined | null): string

export declare function referenceRemotePath(value: string): ReferenceRemoteProxyPath | null

export interface ReferenceRemoteProxyPath {
  endpoint: string
  path: string
}

export declare function referenceStyleOverrides(entries: Array<ReferenceStyleValue>): Array<ReferenceStyleValue>

export declare function referenceStylePrompt(style: string, entries: Array<ReferenceStyleValue>): string | null

export declare function referenceStyleValidation(factsJson: string, keys: Array<string>): string | null

export interface ReferenceStyleValue {
  style: string
  prompt: string
}

export declare function referenceThreadIndices(isNull: boolean, isBatch: boolean, flags: Array<boolean>): Array<number>

export declare function referenceThreadPayload(content: string): string | null

export declare function referenceThreadSearchText(title: string, reason: string, summary: string): string

export interface RegisterMcpOAuthInput {
  requestId?: string
  serverName: string
  serverUrl: string
  authorizationUrl?: string
  processId?: string
  workspaceId?: string
  originalMessage?: string
  originalTurnIndex?: number
}

/**
 * The failure text safe to send to a chat: one of `safeTexts`, a provider
 * limit with its reset time, or the fixed text. Never the raw error.
 */
export declare function relayFailureMessage(failure: NativeRelayedRequestFailure, safeTexts: Array<string>): string

/** The one-line reply hint of `question`, e.g. `Reply: 1-3, …`. */
export declare function relayQuestionHint(question: NativeRelayQuestion): string

/** The numbered option lines of a choice question; empty for any other. */
export declare function relayQuestionOptionLines(question: NativeRelayQuestion): Array<string>

/**
 * A preparation finished: granted = its slot goes to the oldest waiter,
 * else the slot is freed. Proved: a waiter is woken whenever there is one.
 */
export declare function releasePrepareSlot(slots: NativePrepareSlots, max: number): NativePrepareSlotStep

export declare function relocateAnchorPosition(content: string, anchor: BaseAnchorData, options?: AnchorMatchConfig | undefined | null): AnchorRelocationResult

/** The `list topics <reference>` reply for a remote repo. */
export declare function remoteChatTopicList(repo: NativeChatRemoteRepo, reference: string, topics: Array<NativeChatTopic>, verbose: boolean, now: number): Array<NativeHelpSegment>

/**
 * Runs one stateless operation (`op` names it; see `remote_servers::run`).
 * Answers `null` for no value; throws the message a refused request shows.
 */
export declare function remoteServersRun(opJson: string): string

/** Check a root path to remove from the configured roots. */
export declare function removeNotesRoot(dataDir: string, workspaceId: string, workspaceRoot: string, rootPath: string, existing: Array<string>, win32?: boolean | undefined | null): NativeNotesRootChange

/** Drop a schedule's override. */
export declare function removeRepoScheduleOverride(path: string, scheduleId: string): void

export declare function removeTaskItem(repo: TaskRepoRequest, path: string, root: string): Promise<void>

/** Remove a temp folder or file. Best effort. */
export declare function removeTempPath(path: string): void

/**
 * Rename or move an entry, carrying its `.comments.json` sidecar and its place
 * in the parent's `.order.json` with it.
 */
export declare function renameNotesEntry(root: string, oldPath: string, newPath: string, options: NotesEntryOptions): Promise<NotesRenameResult>

export declare function renameTaskItem(repo: TaskRepoRequest, path: string, newName: string): Promise<TaskItemPath>

export interface RepoEvent {
  event: 'pull_request' | 'issues' | 'release' | 'workflow_run'
  action: string
  repo: string
  number: number
  url: string
  occurredAt: string
  dedupeKey: string
  author?: string
  title?: string
  body?: string
  base?: string
  head?: string
  headSha?: string
  labels?: string[]
  label?: string
  assignee?: string
  draft?: boolean
  merged?: boolean
  tag?: string
  workflow?: string
  conclusion?: string
  branch?: string
}

export interface RepoEventFilter {
  field: 'author' | 'title' | 'body' | 'base' | 'head' | 'labels' | 'draft' | 'merged' | 'tag' | 'workflow' | 'conclusion' | 'branch'
  op: 'equals' | 'contains' | 'starts_with' | 'one_of' | 'not_one_of' | 'matches'
  value: string | string[]
}

export declare function repoEventSnapshotLimits(): NativeRepoEventSnapshotLimits

export interface RepoEventTrigger {
  event: 'pull_request' | 'issues' | 'release' | 'workflow_run'
  actions?: string[]
  filters?: RepoEventFilter[]
}

/** One repository's gate. */
export interface RepoGateEntry {
  repoId: string
  gate: RepoGateRecord
}

/**
 * A repository gate: forge's `RepoGateState` (`PrGateChainMetadata` plus
 * the implement task). `keys` lists the object's own keys in order; a key
 * may be listed without a value, as one assigned `undefined` is.
 */
export interface RepoGateRecord {
  keys: Array<string>
  chainId: string
  /** The chain's first task, whose execution defines the PR commit range. */
  implementTaskId: string
  implementProcessId?: string
  /** `pr-submit` for the server-created PR-submit task. */
  taskKind?: string
  baselineSha?: string
  endSha?: string
  commitShas?: Array<string>
  /** `commits-recorded` or `no-commits`. */
  outcome?: string
  /** `pending`, `submitted` or `failed`. */
  submissionStatus?: string
  prUrl?: string
  prNumber?: number
  reason?: string
}

/**
 * A partial gate merged like `Object.assign`: the keys it names, in order,
 * and their values; a named key without a value clears the field. The chain
 * and implement task are not updated.
 */
export interface RepoGateUpdateRecord {
  keys: Array<string>
  implementProcessId?: string
  taskKind?: string
  baselineSha?: string
  endSha?: string
  commitShas?: Array<string>
  outcome?: string
  submissionStatus?: string
  prUrl?: string
  prNumber?: number
  reason?: string
}

/** True for a project icon or color key (a short lowercase slug). */
export declare function repoGroupIsAppearanceKey(value: string): boolean

/** True for a saved environment's id (`env_` and hex). */
export declare function repoGroupIsEnvironmentId(value: string): boolean

/** True for a well-formed group workspace id (`group-<slug>`). */
export declare function repoGroupIsId(id: string): boolean

/** True for a branch name git accepts and cannot read as an option. */
export declare function repoGroupIsSafeBranchName(value: string): boolean

/** Waits for the lock on the project files of `data_dir`. */
export declare function repoGroupLock(dataDir: string): Promise<RepoGroupLock>

/**
 * A project file path with forward slashes; null when it is not a plain
 * relative path.
 */
export declare function repoGroupNormalizeFilePath(value: string): string | null

/** A model choice (JSON) read tolerantly; null when it picks nothing. */
export declare function repoGroupParseModelChoice(valueJson: string): string | null

/** One member's sandbox setup (JSON) read tolerantly; null when it sets nothing. */
export declare function repoGroupParseSandboxSetup(valueJson: string): string | null

/** `text` with the user name and password of every URL replaced by `***`. */
export declare function repoGroupRedactUrlCredentials(text: string): string

/**
 * True when two folders are the same or one holds the other, by the path
 * rules of `platform` (a `process.platform`; default this host's).
 */
export declare function repoGroupRootsOverlap(left: string, right: string, platform?: string | undefined | null): boolean

/**
 * Runs one group operation (`op` names it; see `repo_groups::ops::run`).
 * `now_iso` is the time a change is stamped with.
 */
export declare function repoGroupRun(dataDir: string, opJson: string, nowIso: string): string

/** True when a repo URL carries a password or a personal user name. */
export declare function repoGroupUrlHasCredentials(url: string): boolean

export interface RepoIdentity {
  normalizedOrigin: string | null
  repoName: string
}

export interface RepoIdentityInput {
  remoteUrl?: string | null
  name?: string | null
  rootPath?: string | null
}

/**
 * `RepoTreeService.toRepoInfo`: head sha and origin URL from git (shared
 * by concurrent callers and reused for 15 s per root from `nowMs`).
 */
export declare function repoInfoFromWorkspace(workspace: NativeRepoWorkspace, nowMs: number): Promise<NativeRepoInfo>

/** Listing options; `maxEntries` caps each directory (or the file walk). */
export interface RepoListOptions {
  showIgnored: boolean
  maxEntries: number
  /** Directory levels to list; 1 when omitted. */
  depth?: number
}

export interface RepoReplaceOptions {
  caseSensitive?: boolean
  wholeWord?: boolean
  regex?: boolean
  preserveCase?: boolean
}

/**
 * Runs one pull request or repo file rule (`op` names it; see
 * `repos::rules::run`). Values cross as JSON text.
 */
export declare function repoRuleRun(opJson: string): string

/**
 * A parsed schedule file (JSON text) to a schedule entry. `statusJson` is
 * the override status as JSON text (`null` for none).
 */
export declare function repoScheduleFromFile(file: string, parsedJson: string, statusJson: string, nowMs: number): NativeRepoScheduleFile

/** The id of the schedule a `.github/schedules/` file defines. */
export declare function repoScheduleId(file: string): string

/**
 * Why a repo schedule file can't hold these event triggers (JSON text), or
 * `null`.
 */
export declare function repoScheduleOnBlockError(eventsJson?: string | undefined | null): string | null

/**
 * Re-run the failed jobs of a run. Resolves the failure message, or
 * undefined once GitHub accepted it.
 */
export declare function rerunCiFailedJobs(run: NativeGithubActionsRun, token: string, fetch?: ((request: string) => Promise<string>) | undefined | null): Promise<string | undefined>

export interface ResidualTask {
  type?: string
  description?: string
}

/**
 * The managed task root plus every configured path, with
 * `parent/basename` labels.
 */
export declare function resolveAllTaskRoots(options: NativeTaskRootOptions, additionalPaths: Array<string>, win32?: boolean | undefined | null): Array<NativeLabeledTaskRoot>

export interface ResolveAutoProviderOptions {
  providerAvailability: Partial<Record<'copilot' | 'codex' | 'claude' | 'freehand', AutoProviderAvailability>>
  quotaData?: AgentProvidersQuotaResponse | null
  quotaStale?: boolean
}

/** Resolve the persisted origin scope. A local origin requires a workspace ID. */
export declare function resolveCanonicalOrigin(input: CanonicalOriginInput): CanonicalOriginIdentity

export declare function resolveCanonicalOriginId(input: CanonicalOriginInput): string

/** One file's comments for a diff resolve prompt. */
export interface ResolveCommentFile {
  filePath: string
  items: Array<ResolveCommentItem>
}

/** A comment ready to be written into a resolve prompt. */
export interface ResolveCommentItem {
  /** The id the model passes to `resolve_comment`. */
  id: string
  /** Where the comment sits, e.g. `Line 12`, `Diff line 3`, `Whole file`. */
  location?: string
  selectedText?: string
  contextBefore?: string
  contextAfter?: string
  comment: string
  author?: string
  category?: string
  tags?: Array<string>
  previousAiResponse?: string
  replies: Array<ResolveCommentReply>
  /** Sort key within its file; lower first. */
  order: number
}

/** One reply in a comment's thread. */
export interface ResolveCommentReply {
  author?: string
  text?: string
}

/**
 * A duration in milliseconds from its environment variable's raw value.
 * `setting` is `cli-timeout`, `url-timeout`, `restart-interval` or
 * `liveness-interval`.
 */
export declare function resolveDevTunnelDurationMs(setting: string, raw?: string | undefined | null): number

/** What a path names, without reading it. */
export interface ResolvedWorkspaceFile {
  /** `file` or `directory`. */
  type: 'file' | 'directory'
  path: string
  resolvedWorkspaceId: string
  fileName: string
  size: number
}

/** The task roots that exist as directories, canonical and deduplicated. */
export declare function resolveExistingTaskRoots(options: NativeTaskRootOptions, additionalPaths: Array<string>, win32?: boolean | undefined | null): Array<NativeExistingTaskRoot>

/** The directory spelling of a workspace file; throws with the reason. */
export declare function resolveLanguageServerFileIdentity(root: string, relative: string): string

/** LSP language id from the extension map, else the first language id. */
export declare function resolveLanguageServerLanguageId(languageIds: Array<string>, extensionLanguageIds: Record<string, string> | undefined | null, relativePath: string): string | null

/**
 * Nearest directory from the file up to the workspace root holding a root
 * marker on disk, or the workspace root.
 */
export declare function resolveLanguageServerRoot(rootMarkers: Array<string>, workspaceRoot: string, relativePath: string, cwd: string): string

/** Resolve a Notes `root` request parameter for a workspace. */
export declare function resolveNotesRoot(dataDir: string, workspaceId: string, workspaceRoot?: string | undefined | null, rootParam?: string | undefined | null, additionalRoots?: Array<string> | undefined | null, win32?: boolean | undefined | null): NativeResolvedNotesRoot

/** `resolvePathForHostFilesystem`. */
export declare function resolvePathForHostFilesystem(basePath: string, segments?: Array<string> | undefined | null): string

/** `resolvePathForHostFilesystemAsync`. */
export declare function resolvePathForHostFilesystemAsync(basePath: string, segments?: Array<string> | undefined | null): Promise<string>

/** `resolvePathInExecutionContext`. */
export declare function resolvePathInExecutionContext(basePath: string, segments?: Array<string> | undefined | null): string

export declare function resolveReasoningEffort(options: ResolveReasoningEffortOptions): ReasoningEffort | null

export declare function resolveReasoningSelection(options: ResolveReasoningEffortOptions): ResolvedReasoningSelection

/** The per-mode default model, else the repo-wide one, from the repo's file. */
export declare function resolveRepoDefaultModel(filePath: string, mode: string | undefined | null, policyIn: PreferencesToolPolicy): string | null

export declare function resolveRepoIdentity(input?: RepoIdentityInput | undefined | null): RepoIdentity

/**
 * Resolve a client path under one selected non-default Notes root.
 *
 * Resolves with the union rather than rejecting: this is the containment check
 * every Notes route makes before touching a file, and its callers branch on
 * the result.
 */
export declare function resolveSafeNotesPath(root: string, path: string, options?: NotesSafePathOptions | undefined | null): Promise<NotesSafePathResult>

/** `<dataDir>/repos/<workspaceId>/tasks`, without file I/O. */
export declare function resolveTaskRoot(options: NativeTaskRootOptions, win32?: boolean | undefined | null): NativeTaskRootInfo

/** `resolveWorkspaceExecutionContext`. */
export declare function resolveWorkspaceExecutionContext(workingDirectory?: string | undefined | null): WindowsExecutionContext | WslExecutionContext

/** `resolveWorkspaceExecutionContextAsync`. */
export declare function resolveWorkspaceExecutionContextAsync(workingDirectory?: string | undefined | null): Promise<WindowsExecutionContext | WslExecutionContext>

export declare function resolveWorkspaceFile(workspace: PreviewRequest, path: string): Promise<ResolvedWorkspaceFile>

/** Classify one intent run against its process. */
export declare function restartIntentClassifyRun(runJson: string, process?: NativeRestartProcess | undefined | null, requestedAt?: string | undefined | null, workspaceExists?: boolean | undefined | null): NativeRestartVerdict

/** Remove the intent when it is still the one with `intent_id`. */
export declare function restartIntentClear(dataDir: string, intentId: string): void

/** The runs a shutdown would cut off, as a JSON array. */
export declare function restartIntentCollectRuns(runningJson: string, historyJson: string, now: number, liveJson: string): string

/** Whether a failed run ended because the shutdown stopped it. */
export declare function restartIntentFailedByShutdown(end?: NativeRestartEndTime | undefined | null, error?: string | undefined | null, interruptedAt?: string | undefined | null, requestedAt?: string | undefined | null): boolean

/** Whether `error` is a stale restart-interrupted error a completed turn drops. */
export declare function restartIntentIsStaleError(error?: string | undefined | null): boolean

/** Chats to resume, each once, in order. */
export declare function restartIntentMergeCandidates(lists: Array<Array<string>>): Array<string>

/** The unconsumed intent on disk, as JSON. */
export declare function restartIntentRead(dataDir: string): string | null

/** Collect the runs and write the intent. */
export declare function restartIntentRecord(dataDir: string, runningJson: string, historyJson: string, liveJson: string, reason: string, now: number): string | null

/** Save a startup sweep's chats into the intent. */
export declare function restartIntentRecordStartup(dataDir: string, swept: Array<string>, now: number): string | null

/** Write (merging) the intent; JSON of what was written. */
export declare function restartIntentWrite(dataDir: string, reason: string, runsJson: string, now: number): string | null

/**
 * What a chat that changed does to its resume plan: `none`, `cancel` it and
 * its wakeup, `clear` a plan whose wakeup fired, or `markFired`.
 */
export declare function restartResumeChange(status: string, fired: boolean, firesAt: number | undefined | null, now: number): 'none' | 'cancel' | 'clear' | 'markFired'

export declare function restartResumePlan(earlier?: EarlierRestartResume | undefined | null): RestartResumePlan

/** Whether to resume a chat, and as which attempt. */
export interface RestartResumePlan {
  /** `skip`: the "continue" is already on its way, or someone stopped it. */
  action: 'skip' | 'schedule' | 'giveUp'
  attempt: number
}

/**
 * Whether a chat was active recently enough to resume after a restart, by the
 * latest of the times it names.
 */
export declare function restartResumeRecent(times: Array<number>, now: number): boolean

export interface RestartResumeState {
  interruptedAt: string
  firesAt: string
  attempt: number
  wakeupId: string
  fired?: boolean
}

/**
 * Resume a paused cron: outcome `resumed`, `expired` (with an error) or
 * `refused` (not paused; with an error).
 */
export declare function resumeCronEntry(cron: NativeCronEntry, nowMs: number, expiresAtMs: number): NativeCronChange

export interface RewrittenPastePrompt {
  rewrittenPrompt: string
  filePath: string
}

/**
 * Where a follow-up goes: `direct`, `buffer`, `steer` or `enqueue`. Proved in
 * coc-api-core: a new turn never starts while one is live for the chat or a
 * compaction is pending, and a steer only joins a running turn in the same
 * mode. A running task implies `taskExists`.
 */
export declare function routeFollowUp(facts: NativeFollowUpFacts): string

/**
 * Runs this process as the stdio bridge child: MCP on stdin and stdout, tools
 * on the CoC server at `endpoint`. Resolves once stdin ended and every
 * message is answered.
 */
export declare function runCocToolStdioBridge(endpoint: string, token: string): Promise<void>

/**
 * Run `devtunnel args…`, killing its tree after `timeoutMs`. Never rejects:
 * a missing binary, a timeout or a non-zero exit is in the result.
 */
export declare function runDevTunnelCli(cliPath: string, args: Array<string>, timeoutMs: number): Promise<DevTunnelCliResult>

/** Run one tool call; the host function may answer later. */
export declare function runLlmTool(tool: string, argsJson: string, contextJson: string, host: (request: string) => Promise<string>): Promise<string>

/**
 * Run one tool call to its end on the calling thread; every host operation
 * answers at once, so nothing else runs between a read and its write.
 */
export declare function runLlmToolSync(tool: string, argsJson: string, contextJson: string, host: (request: string) => string): string

export declare function runMcpOauthMaintenancePass(cacheDir: string, nowMs: number, expiryWindowSeconds: number, skipServerUrls?: Array<string> | undefined | null): Promise<MaintenancePassResult>

/** Run one sandbox operation; the host function may answer later. */
export declare function runSandboxOp(op: string, argsJson: string, contextJson: string, host: (request: string) => Promise<string>): Promise<string>

/**
 * Run one sandbox operation to its end on the calling thread; every host
 * operation answers at once.
 */
export declare function runSandboxOpSync(op: string, argsJson: string, contextJson: string, host: (request: string) => string): string

/** Required lifecycle helpers. JSON is the host's record transport, not executable code. */
export declare function runtimeHelper(operation: string, argsJson: string): string

export declare function runtimeHelperConstants(): string

/**
 * May a sandbox holding the `requested` repository keys start, given the
 * `active` sandboxes' keys, the server cap and `limits[i]` for
 * `requested[i]`? Proved: admitted only when the server is below its cap
 * and every requested repository below its own (each active sandbox counts
 * once per repository it holds); a refusal names the server cap first, then
 * the first full repository. Missing limits count as 0.
 */
export declare function sandboxAdmission(active: Array<Array<string>>, maxTotal: number, requested: Array<string>, limits: Array<number>): NativeSandboxAdmission

/**
 * Why a sandbox holding the `requested` repo URLs may not start (HTTP 429),
 * given the repo URLs of every sandbox taking a slot; null admits it.
 */
export declare function sandboxAdmissionError(active: Array<Array<string>>, maxSandboxes: number, maxPerRepo: number, repoLimits: string, requested: Array<string>): string | null

export declare function sandboxBaseRefCandidates(baseRef?: string | undefined | null, head?: string | undefined | null): Array<string>

export declare function sandboxBaseRefError(value: string): string | null

export declare function sandboxBuildWorktreeBranch(slug: string, id: string): string

/** The shared clones under a location (repo key, last fetch) and their size. */
export declare function sandboxCachedRepos(location: string): Promise<NativeSandboxCache>

/** Shared clones to drop: unused by any sandbox and older than `cacheDays`. */
export declare function sandboxCacheToDrop(location: string, records: Array<NativeSandboxUpkeepRecord>, busy: Array<string>, now: string, cacheDays?: number | undefined | null): Promise<string[]>

/** Bytes a checkout takes, from `git ls-tree -r -l` output. */
export declare function sandboxCheckoutBytes(lsTree: string): number

/** Take a spare by deleting its state file; false when that fails. */
export declare function sandboxClaimSpareFile(file: string): boolean

export declare function sandboxCloneBytes(root: string): Promise<number>

/**
 * The shared bare clone of a repo URL under a sandbox location (a clone made
 * before slugs, at `repos/<host>/<path>.git`, where one exists). Throws the
 * URL's parse error.
 */
export declare function sandboxClonePath(location: string, url: string): string

export declare function sandboxCloneSlug(name: string, key: string): string

/** Whether a checkout's Git common dir is the shared clone itself. */
export declare function sandboxCommonDirIsClone(checkout: string, commonDir: string, clone: string): boolean

/** The ignored entries to copy, from `git ls-files ... --directory -z`. */
export declare function sandboxCopyCandidates(listed: string, patterns: Array<string>): Array<string>

/** `Copying ignored files failed: <message>`. */
export declare function sandboxCopyErrorMessage(message: string): string

/** Free bytes on the disk holding `dir` (its nearest existing ancestor). */
export declare function sandboxDiskFreeBytes(dir: string): Promise<number | null>

/** The refusal for a checkout the disk cannot take, or null. */
export declare function sandboxDiskShortfall(free: number | undefined | null, held: number, bytes: number, reserve: number, location: string): string | null

/**
 * Whether writing `bytes` leaves at least `reserve` free on a disk with
 * `free` bytes, `held` of which other preparations hold. Proved exact.
 */
export declare function sandboxFitsDisk(free: number, held: number, bytes: number, reserve: number): boolean

/** Whether writing `bytes` leaves `reserve` free (`held` taken by others). */
export declare function sandboxFitsDisk(free: number, held: number, bytes: number, reserve: number): boolean

/**
 * Git config carrying `header` for clone/fetch of an https `url`; null for
 * other URLs or no header.
 */
export declare function sandboxGitAuthEnv(url: string, host: string, header?: string | undefined | null): Record<string, string> | null

/** `maxBusy` (unset or 0: half the CPUs, at least 1) and the memory to keep. */
export declare function sandboxHostLimits(cpus: number, maxBusy?: number | undefined | null, minAvailable?: number | undefined | null): NativeSandboxHostLimits

/** Whether a sandbox has been idle `idleDays` (0 or less: never by time). */
export declare function sandboxIdle(updatedAt: string, activity: number, now: string, idleDays: number): boolean

/** Whether `child` is `parent` or inside it (`path.relative` neither climbs nor is absolute). */
export declare function sandboxIsInside(child: string, parent: string): boolean

export declare function sandboxLifecycleRoute(operation: string, status: string, rootExists: boolean): string

export declare function sandboxListClones(root: string): Promise<string[]>

export declare function sandboxMatchesCopyPattern(relPath: string, pattern: string): boolean

/** The most ignored entries copied into one checkout. */
export declare function sandboxMaxCopied(): number

/** Whether a parked sandbox outlived `parkDays` (default 30). */
export declare function sandboxParkedExpired(parkedAt: string | undefined | null, updatedAt: string, now: string, parkDays?: number | undefined | null): boolean

export declare function sandboxParseRepoUrl(input: string): NativeSandboxRepoUrlParse

export declare function sandboxParseRequestId(value?: any | undefined | null): NativeSandboxRequestId

export declare function sandboxParseWorktrees(output: string): Array<NativeSandboxWorktree>

/** Plans a create request's `repos` and `available` lists, or the first 400 message. */
export declare function sandboxPlanRequest(repos?: any | undefined | null, available?: any | undefined | null): NativeSandboxPlan

/** Make a sandbox root to restore into; throws when it is a symbolic link. */
export declare function sandboxPrepareRoot(root: string): void

/** The spares `prewarm()` drops and the repos (record and repo index) it warms. */
export declare function sandboxPrewarmPlan(location: string, enabled: boolean, records: Array<NativeSandboxUpkeepRecord>, warming: Array<string>, now: string, cacheDays?: number | undefined | null): Promise<NativeSandboxPrewarmPlan>

/** A spare state file, or null when unreadable or incomplete. */
export declare function sandboxReadSpare(file: string): NativeSandboxSpare | null

/** `realpathSync.native(p)`, else `path.resolve(p)`. */
export declare function sandboxRealPath(p: string): string

/** A new sandbox's title: the request's trimmed and cut to 120, else `fallback`. */
export declare function sandboxRecordTitle(title: string | undefined | null, fallback: string): string

export declare function sandboxReleaseAction(status: string, parkMode: string, hasUnsavedWork: boolean, force: boolean, hasUncommittedWork: boolean): string

export declare function sandboxRepoKey(host: string, segments: Array<string>): string

export declare function sandboxRepoLimits(text: string): Array<NativeSandboxRepoLimit>

/** `sandboxes.repoLimits` keyed by repo key, in first-seen order. */
export declare function sandboxRepoLimitsByKey(text: string): Array<NativeSandboxKeyLimit>

/**
 * Where sandboxes and shared clones go (`sandboxes.location`): empty means
 * `<dataDir>/sandboxes`, a leading `~` is the home folder, a relative path
 * is taken from the data directory.
 */
export declare function sandboxResolveLocation(dataDir: string, location?: string | undefined | null): string

/** The spare's setup run to reuse (same commit, command and environment), or null. */
export declare function sandboxReusableWarmSetup(spareSetup?: NativeSandboxSetup | undefined | null, spareBaseSha?: string | undefined | null, spareEnvironmentId?: string | undefined | null, baseSha?: string | undefined | null, command?: string | undefined | null, environmentId?: string | undefined | null): NativeSandboxSetup | null

export declare function sandboxSameRepoUrl(a: string, b: string): boolean

/** A repo's recorded setup from the copy error, a reused spare run or its own run. */
export declare function sandboxSetupOutcome(command?: string | undefined | null, copyError?: string | undefined | null, warm?: NativeSandboxSetup | undefined | null, run?: NativeSandboxSetupRun | undefined | null): NativeSandboxSetup | null

export declare function sandboxSlugifyBranchComponent(input: string): string

/** Ready spares the planned repos could take, in plan order. */
export declare function sandboxSpareCandidates(location: string, planned: Array<NativeSandboxPlannedRepoRef>, warming: Array<string>): Array<NativeSandboxSpareCandidate>

/** The sandbox folder of a dropped spare to delete, or null when it is not safe. */
export declare function sandboxSpareRoot(location: string, spare: NativeSandboxSpare): string | null

/**
 * Status state, capacity, per-repo usage (by `localeCompare`), the cache
 * sorted the same way and the hosts to check sign-ins for (`sort()`).
 */
export declare function sandboxStatusSummary(input: NativeSandboxStatusInput): NativeSandboxStatusSummary

/** Named sandbox folders waiting in `<location>/.trash`. */
export declare function sandboxTrashEntries(location: string): Array<NativeSandboxTrashEntry>

/** Whether clone/fetch of `url` may carry a sign-in header (https only). */
export declare function sandboxWantsAuthHeader(url: string): boolean

/** `<location>/warm/<clone slug>.json`. */
export declare function sandboxWarmStatePath(location: string, clone: string): string

export declare function sandboxWorktreeHasUncommittedChanges(output: string, worktreePath: string, worktreePaths: Array<string>): boolean

export declare function sandboxWorktreeHoldsWork(uncommitted: boolean, unpushedCommits: number, unmergedCommits: number): boolean

/**
 * A repo's worktrees inside the sandbox root, from the shared clone's
 * porcelain list; throws when the repo's surviving checkout is not a
 * registered worktree.
 */
export declare function sandboxWorktrees(porcelain: string, rootPath: string, repoPath: string, repoName: string): NativeSandboxWorktrees

/** Write a spare state file (its folder made first). */
export declare function sandboxWriteSpare(file: string, spare: NativeSandboxSpare): void

export declare function sanitizeRequestScope(scope: string): string

/** Write the usable files among those sent into `dir`. */
export declare function saveAttachments(uploads: Array<AttachmentUpload>, dir: string): SavedAttachments

/** A file on disk for the provider. */
export interface SavedAttachmentFile {
  path: string
  displayName: string
}

export interface SavedAttachments {
  files: Array<SavedAttachmentFile>
  texts: Array<AttachedTextFile>
  binaries: Array<AttachedBinaryFile>
}

/**
 * Runs one change (`op`: `create`, `update` or `remove`) under the lock
 * `coc-server` takes too. `update_json` holds the fields to set.
 */
export declare function savedEnvironmentsChange(dataDir: string, op: string, id: string, updateJson: string): Promise<string>

/** Every saved environment, by name; secrets by name only. */
export declare function savedEnvironmentsList(dataDir: string): Promise<string>

/**
 * The variables and secret values of an environment's processes; undefined
 * when there is no environment.
 */
export declare function savedEnvironmentsProcessEnv(dataDir: string, id: string): Promise<string>

/** Images saved to a new temp folder. */
export interface SavedImages {
  tempDir: string
  files: Array<SavedAttachmentFile>
}

/** Decode images into a new folder under `tmp_dir`. */
export declare function saveImageDataUrls(images: Array<string>, tmpDir: string): SavedImages

/** Replaces a bridge's JSON file with `text`, whole or not at all. */
export declare function saveMessagingFile(file: string, text: string): void

/**
 * Store an image or PDF in the root's attachment folder under a fresh name;
 * only `fileName`'s extension is used.
 */
export declare function saveNoteAttachment(request: NoteRootRequest, fileName: string, data: Buffer): Promise<NoteAttachmentResult>

/** Write the overrides (JSON text) atomically. */
export declare function saveRepoScheduleOverrides(path: string, overridesJson: string): void

/**
 * Write every entry of a repo and delete the other `*.yaml` files in `dir`;
 * an empty list removes the YAML files and the directory.
 */
export declare function saveRepoScheduleYamls(dir: string, entriesJson: string): Promise<void>

/** Write `<dir>/<entry.id>.yaml` atomically (js-yaml output, width 120). */
export declare function saveScheduleYaml(dir: string, entryJson: string): Promise<void>

/** Save the extra task folders, which must be in the repo or a trusted folder. */
export declare function saveTaskFolderPaths(repo: TaskRepoRequest, folderPaths: Array<string>): Promise<void>

export declare function saveTeamsChatSettings(file: string, settings: NativeTeamsChatSettings): void

/** `compacted` records in whole lines from `fromOffset` on. */
export declare function scanCodexRolloutCompactions(rolloutPath: string, fromOffset: number): Promise<CodexRolloutCompactionScan>

/** Every task folder of the repo as one tree, `archive` folders included. */
export declare function scanTaskFolders(repo: TaskRepoRequest): Promise<ScannedTaskFolder>

/**
 * `validate`, `create` or `update` over a request body's JSON text. Answers
 * `{ ok, entries }` / `{ ok, error }` (create, update) or `{ valid, error? }`.
 */
export declare function scheduleRequestParse(kind: string, bodyJson: string, timeZone?: string | undefined | null): string

/**
 * Runs one stateless rule (`op` names it; see `schedules::rules::run`).
 * Arguments and answers are JSON text; `null` stands for `undefined`.
 */
export declare function scheduleRule(op: string, argsJson: string): string | null

/**
 * Run one of `schedules::store_service`'s operations with JSON arguments;
 * resolves `{ answer }` or `{ error }` as JSON text. Throws when coc-server owns the `schedules`
 * store: call it over the internal channel then.
 */
export declare function scheduleStoreCallJson(dataDir: string, op: string, argsJson: string): Promise<string>

export declare function scoreMatch(content: string, offset: number, length: number, anchor: BaseAnchorData, options?: AnchorMatchConfig | undefined | null): number

/**
 * Query modes, scoping and caps for one content search.
 *
 * Every field is optional; omitting all of them searches the whole repo for a
 * case-insensitive literal with the documented caps.
 */
export interface SearchContentOptions {
  /** Repo-relative subfolder to search. Omit for the whole repo. */
  path?: string
  /** Match case exactly. Defaults to false. */
  caseSensitive?: boolean
  /** Require word boundaries around the query. Defaults to false. */
  wholeWord?: boolean
  /** Treat the query as a regular expression rather than a literal. */
  regex?: boolean
  /** Search files `.gitignore` excludes — the explorer's `showIgnored` flag. */
  showIgnored?: boolean
  /** Exact repo-relative paths eligible for this search. */
  files?: Array<string>
  /** Whitelist globs. When non-empty, a file matching none of them is skipped. */
  include?: Array<string>
  /** Globs whose matches are skipped. */
  exclude?: Array<string>
  /** Cap on total matches. Defaults to 500. */
  maxResults?: number
  /** Cap on matches from any one file. Defaults to 20. */
  maxPerFile?: number
  /** Files larger than this are skipped. Defaults to 1 MiB. */
  maxFileSizeBytes?: number
  /** Lines of context on each side of a match. Defaults to 1. */
  contextLines?: number
}

/** The public URL for `port` in captured `devtunnel host` output. */
export declare function selectDevTunnelUrl(text: string, port: number): string | null

/** Indexes of the candidates that claim the file, in preference order. */
export declare function selectLanguageServersForFile(candidates: Array<LanguageServerSelectionCandidate>, relativePath: string): Array<number>

/** Indexes of every candidate in preference order, ignoring file patterns. */
export declare function selectLanguageServersForWorkspace(candidates: Array<LanguageServerSelectionCandidate>): Array<number>

/**
 * A tool result (JSON text) as `{ content: [...] }` JSON text when it holds
 * an inline image; `null` otherwise (and for unparseable JSON).
 */
export declare function serializeToolResultWithImages(value: string): string | null

/** Runs one operation (`op` names it; see `server_browser::run`). */
export declare function serverBrowserRun(opJson: string): string

/** A file of at most 1 MiB. The caller checks that the path is trusted. */
export declare function serverFileRead(path: string): Promise<string>

/** One folder's sub-folders for the repo folder picker. */
export declare function serverFolderBrowse(dir: string, showHidden: boolean): Promise<string>

/** `raw` with `~` expanded, resolved; the home folder when blank. */
export declare function serverFolderResolve(raw: string, home: string): string

export declare function serverGitAdoMergeability(statusJson?: string | undefined | null): string

export declare function serverGitAdoVote(voteJson?: string | undefined | null): string

export declare function serverGitBranchBaseName(shortSha: string, subject: string): string

export declare function serverGitBuildPatchTransferMetadata(bodyJson: string, workspaceJson: string, targetBranchJson: string, targetHeadJson: string | undefined | null, stashedJson: string): string

export declare function serverGitCreatePrErrorInfo(probeJson: string, attempts: number): CreatePrErrorInfo

export declare function serverGitDetectPullRequestProvider(remoteUrl: string): string

export declare function serverGitEncodePrQueryCursor(identityJson: string, filtersJson: string, positionJson: string): string

/** Forgets what was read of one workspace, or of all of them. */
export declare function serverGitForgetReads(workspaceId?: string | undefined | null): void

export declare function serverGitLatestGithubVotes(reviewersJson: string): string

export declare function serverGitMapAdoPullRequests(prsJson: string, webRepoUrl: string): string

export declare function serverGitMapGithubSearchNodes(nodesJson: string): string

export declare function serverGitNotAuthorizedMessage(provider: string, detail: string): string

export declare function serverGitParsePrQueryRequest(argsJson: string): string

export declare function serverGitPrErrorInfo(probeJson: string): PrErrorInfo

/**
 * `toPrQueryError` (`context` `repository` or `request`) or, for context
 * `search`, `toGitHubSearchError`: `{ code, message }` as JSON.
 */
export declare function serverGitPrQueryError(probeJson: string, provider: string, context: string): string

/**
 * Runs one read (`op` is its name in `src/git-reads.ts`) and resolves with
 * `{ value }`, `{ error: { status, message, code } }`, `{ failed }` or, when
 * cancelled, neither; always with `logs: [{ message, error? }]`.
 */
export declare function serverGitRead(repoRoot: string, workspaceId: string, op: string, inputJson: string, cancellation?: ForgeGitCancellation | undefined | null): Promise<string>

export declare function serverGitReadAutoPullState(file: string): string | null

export declare function serverGitRebaseReorderPrompt(repoRoot: string, commits: Array<string>, windows: boolean): string

/**
 * `pull --rebase` on the current branch, rolled back when it stops on a
 * conflict: `{ result, job, logs }`. `networkEnv` is layered onto the pull;
 * `credentialsError` fails it instead.
 */
export declare function serverGitSafePull(repoRoot: string, networkEnv?: Record<string, string> | undefined | null, credentialsError?: string | undefined | null): Promise<string>

/**
 * Why the repository must not be pulled unattended now: `{ skip, logs }`,
 * `skip` null when it can be.
 */
export declare function serverGitSafePullCheck(repoRoot: string, networkEnv?: Record<string, string> | undefined | null, credentialsError?: string | undefined | null): Promise<string>

export declare function serverGitSummarizeChecks(statuses: Array<string>): string

export declare function serverGitToGitOpCommitMetadata(payloadJson: string): string

export declare function serverGitToPrAuthor(identityJson?: string | undefined | null): string

export declare function serverGitWriteAutoPullState(file: string, stateJson: string): void

/** This installation's identity, made the first time. */
export declare function serverIdentity(dataDir: string): string

/** Set (or clear, with `null`) a schedule's `status` or `api` override. */
export declare function setRepoScheduleOverride(path: string, scheduleId: string, field: string, valueJson?: string | undefined | null): void

export declare function setTaskStatus(repo: TaskRepoRequest, path: string, status: string): Promise<void>

export declare function sharedChatConstants(): SharedChatConstants

export interface SharedChatConstants {
  pageTurns: number
  promptPreviewMaxLength: number
  askUserResumeBlockTag: string
  ralphInstructionsBlockTag: string
  injectedPromptBlockTags: Array<string>
}

export declare function sharedHelper(operation: string, argsJson: string): string

export declare function sharedHelperData(): string

/** A host name as shown to people, without its LAN suffix (`.local`, `.lan`). */
export declare function shortHostName(host: string): string

/** Name of a chat's side note file. */
export declare function sideNoteFileName(processId: string): string

/** Check placeholder flags without reading the file. */
export declare function skillFileReadError(file: string): Promise<string | null>

/** A repo whose skills a project's own workspace inherits. */
export interface SkillMemberRepo {
  workspaceId: string
  name?: string
  rootPath: string
}

/** Another workspace, to name the repo an extra folder belongs to. */
export interface SkillWorkspace {
  id: string
  rootPath: string
}

/**
 * Every run as the storage snapshot exports it, as JSON text:
 * `[[repoId, runs], ...]` in the order each repo's newest run appears.
 */
export declare function snapshotScheduleRuns(database: NativeDatabaseHandle): string

/**
 * The Claude media type (`image/png`, `image/jpeg`, `image/gif`,
 * `image/webp`) of image bytes by their magic number, or `null`.
 */
export declare function sniffClaudeImageMediaType(bytes: Buffer): string | null

/**
 * A recognizable image format Claude does not accept (`bmp`, `tiff`, `ico`,
 * `avif`, `heic`, `heif`), or `null`.
 */
export declare function sniffUnsupportedImageFormat(bytes: Buffer): string | null

export declare function sortPullRequestsByCreatedDesc(prs: Array<PullRequestSortFacts>): Array<number>

/** Whether `meant` could have been heard as `heard`. */
export declare function soundsAlike(heard: string, meant: string): boolean

export declare function splitIntoLines(content: string): Array<string>

export interface SseBuffer {
  frames: Array<SseFrame>
  rest: string
}

/** Parsed SSE metadata and payload; metadata alone never dispatches a frame. */
export interface SseFrame {
  event?: string
  data: string
  id?: string
}

export declare function sshCocNotAnswering(label: string): string

export declare function sshPortConflict(localPort: number, hasExpected: boolean, answered: boolean): string

/** Judge each running task at `now`. */
export declare function staleTaskVerdicts(tasks: Array<NativeStaleTaskInput>, now: number, defaultTimeoutMs: number, gracePeriodMs: number): Array<NativeStaleTaskVerdict>

/** Start the one-click install in the background. False when one runs already. */
export declare function startWhisperInstall(dataDir: string, options?: WhisperInstallOptions | undefined | null): boolean

/** Start a model download in the background (`baseUrl` overrides the host). */
export declare function startWhisperModelDownload(dataDir: string, model: string, baseUrl?: string | undefined | null): void

/**
 * A timeline item as cutting sees it: `kind` is `steering`, `content` or
 * `other`; `content` is a content item's text.
 */
export interface SteeringCutInput {
  kind: string
  content?: string
}

/**
 * One result item: input item `index`, or a copy of that content item
 * holding `content.slice(start, end)` when `start` is set.
 */
export interface SteeringCutOutput {
  index: number
  start?: number
  end?: number
}

export interface StoppedChatResumeState {
  resumable: boolean
  reason?: 'strict-resume-failed'
  message?: string
  failedAt?: string
  sdkSessionId?: string
}

/** The image blob entries of every `<dataDir>/blobs/*.images.json`. */
export declare function storageCollectBlobs(dataDir: string): StorageCollected

/** A collect pass: the snapshots as JSON array text, and the warnings. */
export interface StorageCollected {
  itemsJson: string
  warnings: Array<StorageMessage>
  thrown?: StorageThrown
}

/** The queue snapshots of every repo's `queues.json`. */
export declare function storageCollectQueues(dataDir: string): StorageCollected

/**
 * Remove each directory recursively (missing ones are fine); one
 * `<prefix><path>: <message>` per failure.
 */
export declare function storageDeleteDirectories(dirs: Array<string>, prefix: string): Array<string>

/** Unlink one file: its Node error message, or `null`. */
export declare function storageDeleteFile(file: string): string | null

/** Unlink each file; one `<prefix><path>: <message>` per failure. */
export declare function storageDeleteFiles(files: Array<string>, prefix: string): Array<string>

/** Unlink each file, a missing one not failing; one `<prefix><message>` per failure. */
export declare function storageDeleteFilesMissingOk(files: Array<string>, prefix: string): Array<string>

/** True when `path` exists and is a directory. Never throws. */
export declare function storageIsDirectory(path: string): boolean

/** Sorted `<dataDir>/blobs/*.images.json` paths. */
export declare function storageListBlobFiles(dataDir: string): Array<string>

/** Every repo data directory under `<dataDir>/repos`, sorted by repo id. */
export declare function storageListRepoDirs(dataDir: string): Array<StorageRepoDir>

/** Existing `<repoDir>/<filename>` paths across every repo directory. */
export declare function storageListRepoFiles(dataDir: string, filename: string): Array<string>

/**
 * A warning or error: `text`, or `prefix` followed by the message
 * `JSON.parse(json)` throws.
 */
export interface StorageMessage {
  text?: string
  prefix?: string
  json?: string
}

/** `<dataDir>/config.yaml` and `<dataDir>/skills`, those that exist. */
export declare function storagePreservedFiles(dataDir: string): Array<string>

/** A repo's root path from its `queues.json`, or `""`. */
export declare function storageReadRepoRootPath(repoDir: string): string

/** A per-repo data directory, `<dataDir>/repos/<repoId>`. */
export interface StorageRepoDir {
  repoId: string
  dir: string
}

/** A restore pass: how many files were written, and the errors. */
export interface StorageRestored {
  written: number
  errors: Array<StorageMessage>
  thrown?: StorageThrown
}

/** An exception to rethrow: a `TypeError` or an `Error` with this message. */
export interface StorageThrown {
  typeError: boolean
  message: string
}

/**
 * The first problem with an export payload (given as `JSON.stringify`
 * text), or `null` when it is valid.
 */
export declare function storageValidateExportPayload(payloadJson: string): string | null

/** Restore image blob entries (`mode` `replace` or `merge`). */
export declare function storageWriteBlobs(dataDir: string, itemsJson: string, mode: string): StorageRestored

/**
 * Restore queue snapshots (`mode` `replace` or `merge`); `savedAt` stamps
 * every file written.
 */
export declare function storageWriteQueues(dataDir: string, itemsJson: string, mode: string, savedAt: string): StorageRestored

/** One store and the process that opens it (`node` or `server`). */
export interface StoreOwnerEntry {
  id: string
  owner: string
}

/**
 * Every store's owner, read once per process from `COC_STORE_OWNER_<ID>`.
 * Throws on a value other than `node` or `server`.
 */
export declare function storeOwners(): Array<StoreOwnerEntry>

export declare function stripAttachedFileBlocks(text: string): string

/** Drop full-line `//` comments from JSONC text (Copilot CLI config files). */
export declare function stripJsoncComments(text: string): string

/** The text after a leading `[global]` (any case) and whitespace, or `null`. */
export declare function stripWhatsAppGlobalPrefix(text: string): string | null

/**
 * The compact parameter list of a JSON schema given as JSON text, as JSON
 * text; undefined when it is not an object schema.
 */
export declare function summarizeLlmToolParametersJson(schemaJson: string): string | null

/** Usage records added up; a cost field is kept only when some record has it. */
export declare function sumTokenUsage(usages: Array<PartialTokenUsage>): TokenUsage

/**
 * Replace a settings file if it still holds `expected` (`null`: it does not
 * exist); answers whether it did.
 */
export declare function swapSettingsFile(filePath: string, expected: string | undefined | null, content: string): boolean

/** An AI answer checked: the resolved text, or the error to throw. */
export interface SyncAiResolution {
  resolved?: string
  error?: string
}

/** Wrap two versions of a text in add/add conflict markers. */
export declare function syncBuildConflictBlob(localText: string, remoteText: string): string

/** The prompt the AI resolver is sent for one file. */
export declare function syncConflictPrompt(fileName: string, content: string): string

export declare function syncFinishAiResolution(success: boolean, response?: string | undefined | null, error?: string | undefined | null): SyncAiResolution

export interface SyncFlaggedBinary {
  path: string
  localVariantPath: string
}

/** What a sync git operation answered; only its field is set. */
export interface SyncGitAnswer {
  flag?: boolean
  text?: string
  /** `ensureRemote`: `unchanged`, `updated` or `added`. */
  remoteChange?: string
  files?: Array<string>
  tree?: Array<SyncTreeFile>
}

/**
 * One sync git operation. `op` names it (`isUsable`, `ensureRemote`,
 * `clone`, `hasRemoteCommits`, `hasRemoteChanges`, `stageAll`, `commit`,
 * `pull`, `push`, `pushTag`, `tag`, `headSha`, `fetchHeadSha`, `readTree`,
 * `defaultBranch`, `setHeadToBranch`, `resetMixed`, `conflictedFiles`,
 * `add`, `checkoutTheirs`); the other fields are its arguments.
 */
export interface SyncGitOp {
  op: string
  remote?: string
  message?: string
  name?: string
  rev?: string
  branch?: string
  file?: string
  ignore?: Array<string>
}

/** Run one sync git operation in the mirror at `dir`. */
export declare function syncGitRun(dir: string, op: SyncGitOp): Promise<SyncGitAnswer>

/** Whether `dir` holds a non-ignored, non-directory entry at any depth. */
export declare function syncIsNotesTreeNonEmpty(dir: string, ignore: Array<string>): Promise<boolean>

/** Whether a failed pull is git refusing to merge unrelated histories. */
export declare function syncIsUnrelatedHistoriesError(message: string): boolean

/** How many paths landed in each outcome. */
export interface SyncMergeCounts {
  identical: number
  addedFromLocal: number
  keptFromRemote: number
  combined: number
  keptBothBinary: number
}

/** The union merge's decision for one path. */
export interface SyncMergeEntry {
  path: string
  /**
   * `identical`, `addedFromLocal`, `keptFromRemote`, `combined` or
   * `keptBothBinary`.
   */
  outcome: string
  /** `keptBothBinary` only: where the local version is parked. */
  localVariantPath?: string
}

/** Every path's decision, in JavaScript sort order, plus the report lists. */
export interface SyncMergePlan {
  entries: Array<SyncMergeEntry>
  counts: SyncMergeCounts
  /** Paths for the conflict resolver. */
  combined: Array<string>
  /** Paths where both binaries were kept. */
  flagged: Array<string>
}

/**
 * One step of a mirror plan. Paths are root-relative, `/`-separated, and
 * empty for the root.
 */
export interface SyncMirrorOp {
  /** `mkdir` (recursive), `remove`, or `copy`. */
  kind: string
  /** The destination path. */
  path: string
  /** `copy`: the source path. */
  src?: string
  /** `remove`: a directory, removed recursively; otherwise unlinked. */
  recursive?: boolean
  /**
   * `copy`: sizes matched, mtimes did not — compare bytes first, and only
   * realign the mtime when they are identical.
   */
  compare?: boolean
}

/** What to mirror, and how. */
export interface SyncMirrorPlanInput {
  /** The source root's entries; absent when it does not exist. */
  src?: Array<SyncTreeEntry>
  /** The destination root's entries; absent when it does not exist. */
  dest?: Array<SyncTreeEntry>
  /** Basenames never copied nor deleted, compared exactly at every depth. */
  ignore: Array<string>
  /** Whether destination entries the source lacks are deleted. */
  mirrorDeletes: boolean
  /** Destination-only entries with an mtime at or after this are kept. */
  preserveNewerThanMs?: number
  srcNames: SyncNameFolding
  destNames: SyncNameFolding
}

/** How one volume compares names. */
export interface SyncNameFolding {
  /** `Note.md` and `note.md` are the same entry (Windows, default macOS). */
  caseInsensitive: boolean
  /** NFC and NFD spellings are the same entry (macOS). */
  normalizeUnicode: boolean
}

/**
 * Read the reconcile marker: its validated JSON text (`{ version,
 * mergedCommit, reconciledAt, report? }`, the report's lists passed through
 * as stored), or `null` when absent, unreadable or untrustworthy.
 */
export declare function syncReadReconcileMarker(syncRepoDir: string): Promise<string | null>

/** Read the last-resolution marker, or `null`. */
export declare function syncReadResolutionMarker(syncRepoDir: string): Promise<SyncResolutionReport | null>

/** The message for the reconcile's squashed commit. */
export declare function syncReconcileCommitMessage(localCount: number, remoteCount: number, plan: SyncMergePlan): string

/** A reconcile marker to write. */
export interface SyncReconcileMarker {
  version: number
  mergedCommit: string
  reconciledAt: string
  report?: SyncReconcileSummary
}

/** What the union merge did, as reported. */
export interface SyncReconcileSummary {
  counts: SyncSummaryCounts
  total: number
  combined: Array<string>
  flagged: Array<SyncFlaggedBinary>
  /** Absent (`null`) when nothing was pushed. */
  backupTag?: string
}

/** The steady-state resolution commit's message. */
export declare function syncResolutionCommitMessage(files: Array<SyncResolvedFile>): string

/** A steady-state tick's resolution record. */
export interface SyncResolutionReport {
  resolvedAt: string
  files: Array<SyncResolvedFile>
  commit: string
}

/** How a strategy reads in the commit body and the UI. */
export declare function syncResolutionStrategyLabel(strategy: string): string

/** Keep both sides of every conflict region. */
export declare function syncResolveConflictSimple(content: string): string

/**
 * One conflicted note and how it was resolved: `ai`, `simple` or
 * `keptRemoteFallback`.
 */
export interface SyncResolvedFile {
  path: string
  strategy: string
}

/** The resolved text of one `combined` path. */
export interface SyncResolvedText {
  path: string
  text: string
}

/** The AI resolver's answer to a `resolve` step. */
export interface SyncRunAnswer {
  success: boolean
  response?: string
  error?: string
  /** The call itself failed, with this error (`String(err)`). */
  thrown?: string
}

/** What one sync works on. */
export interface SyncRunOptions {
  syncRepoDir: string
  localDir: string
  lockPath: string
  gitRemote: string
  /** This device's name, for the commit message. */
  hostname: string
  /** Whether the previous sync's push failed. */
  pushPending: boolean
  /** Whether `resolve` steps can be answered. */
  hasAi: boolean
}

/** Start a sync on a blocking worker. */
export declare function syncRunStart(options: SyncRunOptions): Promise<SyncRun>

/** Something the sync tells or asks its caller. */
export interface SyncRunStep {
  /**
   * `log`, `status`, `resolve` (answer it before asking for the next
   * step) or `done`.
   */
  kind: string
  /** `log`: `info`, `warn` or `error`. */
  level?: string
  /** `log`: the line. */
  message?: string
  /** `status`: the `SyncStatus` fields that changed, as JSON. */
  status?: string
  /** `resolve`: what to send to the AI resolver. */
  prompt?: string
}

/** Every regular file under `dir`, `/`-keyed, ignored names skipped. */
export declare function syncScanTree(dir: string, ignore: Array<string>): Promise<Array<SyncTreeFile>>

/** Whether a tick enters reconcile instead of the copy/stage/push flow. */
export declare function syncShouldReconcile(markerPresent: boolean, localTreeNonEmpty: boolean, remoteHasCommits: boolean): boolean

/** Boil a plan down to what gets reported. */
export declare function syncSummarizeMergePlan(plan: SyncMergePlan, backupTag?: string | undefined | null): SyncReconcileSummary

/** Per-outcome numbers of a stored summary. */
export interface SyncSummaryCounts {
  identical: number
  addedFromLocal: number
  keptFromRemote: number
  combined: number
  keptBothBinary: number
}

/** One directory entry of a snapshot, in readdir order. */
export interface SyncTreeEntry {
  name: string
  /** The `Dirent`'s directory bit. */
  isDir: boolean
  /** `fs.stat` size, absent when the stat failed or was not taken. */
  size?: number
  /** `fs.stat` mtime in ms, absent when the stat failed or was not taken. */
  mtimeMs?: number
  /** A directory's entries; absent when unreadable or not descended into. */
  children?: Array<SyncTreeEntry>
}

/** One file of a tree, by repo-relative POSIX path. */
export interface SyncTreeFile {
  path: string
  bytes: Buffer
}

/**
 * Write plan entries into `destDir` (never deleting); the paths written,
 * sorted.
 */
export declare function syncWriteMergePlan(destDir: string, entries: Array<SyncMergeEntry>, local: Array<SyncTreeFile>, remote: Array<SyncTreeFile>, resolved: Array<SyncResolvedText>): Promise<Array<string>>

/** Write the reconcile marker (temp file + rename, `.git` created). */
export declare function syncWriteReconcileMarker(syncRepoDir: string, marker: SyncReconcileMarker): Promise<void>

/** Write the last-resolution marker (temp file + rename, `.git` created). */
export declare function syncWriteResolutionMarker(syncRepoDir: string, report: SyncResolutionReport): Promise<void>

export declare function syntheticRemoteUrlForDetectedPr(pr: DetectedPullRequest): string | null

/**
 * A preparation asks for a slot (`maxPreparing`, at least 1): granted =
 * run now, else it waits. With `wait` false (prewarming) it never waits.
 * Proved: never more running than the cap, and a wait only while every slot
 * is taken.
 */
export declare function takePrepareSlot(slots: NativePrepareSlots, max: number, wait: boolean): NativePrepareSlotStep

/** A task comment as a resolve prompt item. */
export declare function taskCommentResolveItemJson(commentJson: string): ResolveCommentItem

/** A task file's text and `stat.mtimeMs`. */
export interface TaskFileText {
  content: string
  mtime: number
}

/**
 * The new `mtime` of a written file, or with `conflictContent` the file as
 * it is now, not written because it changed.
 */
export interface TaskFileWrite {
  mtime: number
  conflictContent?: string
}

export declare function taskFolderSettings(repo: TaskRepoRequest): Promise<TaskFolderSettingsAnswer>

export interface TaskFolderSettingsAnswer {
  /** Extra task folders, relative to the repo or absolute. */
  folderPaths: Array<string>
  /** `folderPaths` is the `.vscode/tasks` default, not a saved setting. */
  hasDefaultFolderPaths: boolean
  /** The repo's own task folder. */
  taskRootPath: string
}

/** Where an item ended up, relative to its task folder. */
export interface TaskItemPath {
  path: string
  name: string
}

/** How many pull requests a task is bound to. */
export interface TaskPullRequests {
  taskId: string
  count: number
}

/** The repo whose task folders an operation is for. */
export interface TaskRepoRequest {
  dataDir: string
  workspaceId: string
  rootPath: string
  /** Folders outside the repo that may be read, never written. */
  trustedDirs: Array<string>
}

/** `path.normalize(p)`, lowercased when `lowercase` (the win32 platform). */
export declare function taskRootPathComparisonKey(canonicalPath: string, lowercase: boolean, win32?: boolean | undefined | null): string

export interface TaskTypeDef {
  kind: string
  label: string
  exclusive: boolean
  visible: boolean
}

export declare function teamsChannelBinding(file: string, identity: NativeTeamsChannelIdentity): NativeTeamsChannelLookup

export declare function teamsChatIdFromStore(conversationId: string): string | null

/** A Markdown code span whose fence is longer than any backtick run in `text`. */
export declare function teamsCodeSpan(text: string): string

/** What a message asks CoC, read from its HTML when it has any, or `null`. */
export declare function teamsOwnCommandPrompt(text: string, html?: string | undefined | null): string | null

/** Why a message can't be the user's own command, or `null`. */
export declare function teamsOwnCommandRefusal(reader: NativeTeamsChatReader, message: string): string | null

/**
 * An answer as bounded Teams HTML replies. Throws `TypeError` for a message
 * that can't be replied to.
 */
export declare function teamsOwnCommandReplyParts(target: NativeTeamsReplyTarget, requestId: string, answer: string): Array<string>

export declare function teamsReactionReportInstructions(requestId: string): string

/** What to tell the thread: `wait`, `answer`, `failed` or `cancelled`. */
export declare function teamsRequestOutcome(state: NativeTeamsRequestState): string

export declare function teamsStoreConversationId(chatId: string): string

/** `<dataDir>/repos/<workspaceId>/terminals`. */
export declare function terminalPersistenceDir(dataDir: string, workspaceId: string): string

/** Every persisted session of a workspace, as `exited`; corrupt entries skipped. */
export declare function terminalPersistenceLoad(dataDir: string, workspaceId: string): Array<NativeLoadedTerminalSession>

export declare function terminalPersistenceLogPath(dataDir: string, workspaceId: string, sessionId: string): string

export declare function terminalPersistenceMetaPath(dataDir: string, workspaceId: string, sessionId: string): string

/** Delete both files of a session; missing files are fine. */
export declare function terminalPersistenceRemove(dataDir: string, workspaceId: string, sessionId: string): void

/** Write a session's metadata and scrollback atomically. Throws on IO errors. */
export declare function terminalPersistenceSave(dataDir: string, meta: NativeTerminalMeta, scrollback: Buffer): void

/** The dim rule a restarted session's scrollback gets, for `Date` `atMs`. */
export declare function terminalRestartSeparator(atMs: number): string

/**
 * End what is left of a snapshot: SIGTERM, wait `graceMs` (default 1500),
 * then SIGKILL the rest (Windows: `taskkill /T /F`). Never signals this
 * process, its ancestors or its process group, nor a PID whose name changed.
 */
export declare function terminateProcessTree(snapshot: ProcessTreeSnapshot, graceMs?: number | undefined | null): Promise<ProcessTreeTermination>

/** A thread that asked to be resolved. */
export interface ThreadResolveRequest {
  processId: string
  requestedAt: string
}

export interface ThreadResultBatch {
  title: string
  summary: string
  results: Array<ThreadResultReport & {receipt:string}>
}

export interface ThreadResultReport {
  title: string
  initial?: boolean
  outcome: 'completed' | 'failed' | 'cancelled' | 'waiting' | 'running'
  summary: string
  reason?: string
  askBatchId?: string
  thread: {serverIdentity?:string;workspaceId:string;processId?:string;threadId:string;server?:string}
  branch?: string
  pullRequests?: Array<{name:string;url:string;state?:string;known?:boolean}>
  links: Array<string>
}

/** The enabled provider quota with the least left. */
export interface TightestProviderQuota {
  /** Fraction left, 0 to 1. */
  remaining?: number
  allowedWhenExhausted: boolean
  resetsAt?: number
}

export declare function toForwardSlashes(p: string): string

export declare function toNativePath(p: string): string

export interface ToolCallLike {
  id: string
  toolName?: string
  name?: string
  args?: unknown
  result?: unknown
  status?: string
}

/** The program a `run_tool_script` script runs inside, for a worker thread. */
export declare function toolScriptWorkerSource(): string

/**
 * The `on:` block (JSON text) for a timer and event triggers, or `null`
 * when there are neither.
 */
export declare function toRepoScheduleOnBlock(cron?: string | undefined | null, eventsJson?: string | undefined | null): string | null

export declare function toWslUncPath(p: string, distro?: string | undefined | null): string

/** Transcribe a WAV clip on Foundry Local at `endpoint` (loopback only). */
export declare function transcribeWithFoundry(endpoint: string, model: string, wav: Buffer, prompt?: string | undefined | null): Promise<string>

/** Which files one `list` call walks. */
export interface TranscriptListOptions {
  /** Directories to walk recursively. Missing directories list nothing. */
  roots: Array<string>
  /** Only `.jsonl` files whose name starts with this prefix. */
  fileNamePrefix?: string
}

/** List metadata for one transcript file that carries a usable session. */
export interface TranscriptMetadataEntry {
  filePath: string
  id: string
  cwd: string
  /** Every distinct `cwd` the transcript recorded, in order (Claude only). */
  recordedCwds: Array<string>
  branch?: string
  /** The first non-blank turn's content, trimmed. */
  summary: string
  createdAt?: string
  updatedAt?: string
  turnCount: number
}

/** Which CLI store a `TranscriptStore` reads. */
export interface TranscriptStoreOptions {
  /** `"claude"` (Claude Code projects) or `"codex"` (Codex rollouts). */
  format: string
  /** Bound on cached transcript files. Defaults to 2000. */
  capacity?: number
}

/** Cache counters, for tests and diagnostics. */
export interface TranscriptStoreStats {
  /** Files parsed for metadata so far (cache misses). */
  parsedFiles: number
  /** Files the metadata cache holds now. */
  cachedFiles: number
}

/** `translatePathForExecution`: throws for a path the context cannot reach. */
export declare function translatePathForExecution(targetPath: string, context: NativeWorkspaceExecutionContext): string

/** `translatePathForHostFilesystem`. */
export declare function translatePathForHostFilesystem(targetPath: string, context?: NativeWorkspaceExecutionContext | undefined | null): string

/** `translatePathForHostFilesystemAsync`. */
export declare function translatePathForHostFilesystemAsync(targetPath: string, context?: NativeWorkspaceExecutionContext | undefined | null): Promise<string>

export declare function triggerActionRoute(triggerJson: string, hasDurableAdmission: boolean): NativeTriggerActionRoute

export declare function triggerBeginDelivery(triggerJson: string, now: number): NativeTriggerDeliveryStart

/** Writer admission: `null` when claimed, else the blocker text. */
export declare function triggerClaimWriter(id: string, latestJson: string | undefined | null, expected: NativeTriggerClaimExpectation, eventJson: string, repairKind: string | undefined | null, allJson: Array<string>): string | null

export declare function triggerCompleteAction(triggerJson: string, success: boolean, deliveryId?: string | undefined | null): Array<NativeTriggerPatchOp> | null

export declare function triggerDeliveryAdmitted(currentJson: string, receiptId: string): NativeTriggerDeliveryAdmitted | null

export declare function triggerDeliveryFailed(currentJson: string, receiptId: string, attempts: number, now: number): Array<NativeTriggerPatchOp> | null

/** `skip`, `stale` or `continue`, for the trigger re-read after evaluating. */
export declare function triggerEvaluatedGate(currentJson: string | undefined | null, revision: number, manualCi: boolean): string

/** A paused monitor whose repair receipt still waits to be delivered. */
export declare function triggerHasPendingRepair(triggerJson: string): boolean

/** Whether a trigger's TTL has elapsed (`null` never expires). */
export declare function triggerIsExpired(expiresAt: string | undefined | null, now: number): boolean

/** Whether the manager keeps a timer for the trigger. */
export declare function triggerIsWatched(triggerJson: string): boolean

/** JSON text of a fresh durable repair receipt (random id). */
export declare function triggerNewRepairDelivery(prompt: string, prAutoFixJson?: string | undefined | null, attemptSha?: string | undefined | null): string

/** The trigger's poll cadence (undefined for a monitor without one). */
export declare function triggerPollInterval(triggerJson: string): number | null

/** `<prefix>:<triggerId>:<first 16 hex of sha256(key)>`. */
export declare function triggerReceiptId(prefix: string, triggerId: string, key: string): string

export declare function triggerReleaseStaleRepair(triggerJson: string, deliveryId: string, reason: string): Array<NativeTriggerPatchOp> | null

export declare function triggerRemove(triggerJson: string): NativeTriggerRemoval

/**
 * Pause / resume / stop a watch; throws `Invalid time value` where the old
 * code threw its `RangeError`.
 */
export declare function triggerSetStatus(triggerJson: string, target: string, now: number): NativeTriggerStatusChange

/** After a monitored PR merged: sibling monitors to re-check soon. */
export declare function triggerSettledRechecks(triggerJson: string, merged: boolean, allJson: Array<string>, now: number): Array<NativeTriggerRecheck>

export declare function triggerStaleRepairCheck(triggerJson: string | undefined | null, deliveryId: string, canRead: boolean, pr?: NativeTriggerPrHead | undefined | null): NativeTriggerStaleCheck

export declare function triggerTerminate(triggerJson: string, status: string, reason: string, outcome?: string | undefined | null): NativeTriggerTermination

/** `skip`, `expire` or `evaluate`. */
export declare function triggerTickGate(triggerJson: string, manualCi: boolean, now: number): string

export declare function triggerTickRoute(currentJson: string, fire: boolean, seenHead: string | undefined | null, manualCi: boolean): NativeTriggerTickRoute

export declare function trimTrailingPathSeparators(p: string): string

/** The tail of `prompt` whisper can use (at most `max` chars, default 1000). */
export declare function trimVoicePrompt(prompt?: string | undefined | null, max?: number | undefined | null): string | null

export declare function truncateToLastLines(text: string, maxLines?: number | undefined | null): string

/** One provider and the process that runs its turns (`node` or `server`). */
export interface TurnOwnerEntry {
  provider: string
  owner: string
}

/**
 * Every provider's turn owner, read once per process from
 * `COC_TURN_OWNER_<PROVIDER>`. Throws on a value other than `node` or
 * `server`, or a switch no provider has.
 */
export declare function turnOwners(): Array<TurnOwnerEntry>

/** One metric's distribution; values absent when `n` is 0. */
export interface TurnPerformanceDistributionOutput {
  p50?: number
  p90?: number
  p99?: number
  mean?: number
  min?: number
  max?: number
  n: number
}

/** The fields of a turn performance event the aggregation reads. */
export interface TurnPerformanceEventInput {
  turnIndex: number
  workspaceId?: string
  provider?: string
  model?: string
  kind?: string
  startedAt: string
  ttftMs?: number
  outputTokens?: number
  tpsGeneration?: number
  tpsWall?: number
  status: string
}

/** Every turn performance group-by dimension, in API order. */
export declare function turnPerformanceGroupByValues(): Array<string>

export interface TurnPerformanceGroupOutput {
  key: Array<TurnPerformanceKeyEntry>
  turnCount: number
  ttftMs: TurnPerformanceDistributionOutput
  tpsGeneration: TurnPerformanceDistributionOutput
  tpsWall: TurnPerformanceDistributionOutput
  outputTokens: number
}

/** One entry of a group key: `text` or `number`. */
export interface TurnPerformanceKeyEntry {
  dimension: string
  text?: string
  number?: number
}

export interface TurnPerformanceTotals {
  groups: Array<TurnPerformanceGroupOutput>
  groupBy: Array<string>
  totalEvents: number
  nonCompleted: number
  noFirstToken: number
  noTokenUsage: number
}

/** What a deleted folder held. */
export interface UnfiledChats {
  chats: Array<string>
  groups: Array<ChatGroupState>
}

/**
 * Whether an update mask is accepted, given whether each path is updatable.
 * Proved in coc-api-core.
 */
export declare function updateMaskVerdict(known: Array<boolean>): NativeMaskVerdict

/** The config file's `models` with `update` applied to a provider's settings. */
export declare function updateProviderModelSettingsJson(modelsJson: string, provider: string, updateJson: string): string

/** One day's totals; `byModel` in first-seen order. */
export interface UsageDayTotals {
  date: string
  byModel: Array<ModelUsage>
  dayTotal: TokenUsage
}

export interface UsageLimitRetryState {
  provider: string
  failedAt: string
  firesAt: string
  resetsAt?: string
  resetSource: 'error' | 'quota' | 'backoff'
  attempt: number
  wakeupId: string
}

/** One process's stored usage. */
export interface UsageRecordInput {
  id: string
  /** `startTime` as epoch ms (`NaN` when unparsable). */
  startMs: number
  /** `metadata.model` when a string. */
  model?: string
  /** `metadata.provider` when a string. */
  provider?: string
  usage?: PartialTokenUsage
  turns?: Array<UsageTurnInput>
}

/**
 * What a chat that changed (to any status but `failed`) does to its pending
 * usage-limit retry: `none`, `cancel` the plan and its wakeup, or `clear` a
 * plan whose wakeup already fired.
 */
export declare function usageRetryChange(status: string, firesAt: number | undefined | null, now: number): 'none' | 'cancel' | 'clear'

/**
 * `null` when the provider's quota must be asked first: pass the reset it
 * names, if any, with `quotaAsked`. `random` is in 0..1.
 */
export declare function usageRetryPlan(previousAttempt: number | undefined | null, errorReset: number | undefined | null, quotaAsked: boolean, quotaReset: number | undefined | null, now: number, random: number): UsageRetryPlan | null

/** When a chat that hit its usage limit continues. */
export interface UsageRetryPlan {
  firesAt: number
  /** The stated reset; absent when it is a guess. */
  resetsAt?: number
  source: 'error' | 'quota' | 'backoff'
  attempt: number
}

/** Admin usage stats. */
export interface UsageStatsTotals {
  /** Newest day first. */
  entries: Array<UsageDayTotals>
  models: Array<string>
  /** The zone the days are in, when the request named a valid one. */
  timeZone?: string
}

/** One stored turn's usage and attribution fields. */
export interface UsageTurnInput {
  timestampMs: number
  model?: string
  provider?: string
  usage: PartialTokenUsage
}

/** The controller a claim names, or why it is invalid. */
export declare function validateBotControlClaim(claim: NativeBotControlClaim): string | NativeBotController

/** The create request's validation error, or null when valid. */
export declare function validateCreateTriggerBodyJson(bodyJson: string): string | null

/**
 * Throw when `expr` would never run (`Invalid cron expression: Hour must be
 * 0 to 23`); return otherwise. The check every writer of an expression shares.
 * `timeZone` is the zone the schedule runs in (the machine's when absent).
 */
export declare function validateCronExpression(expr: string, timeZone?: string | undefined | null): void

export declare function validateGlobalPreferencesJson(rawJson: string): string

/** Validate one definition given as JSON; `{ok, definition}` or `{ok, errors}` JSON. */
export declare function validateLanguageServerDefinitionJson(rawJson: string): string

/** Validate a JSON list of definitions; `{definitions, errors}` JSON. */
export declare function validateLanguageServerDefinitionsJson(rawJson: string): string

/**
 * Validate search paths given as JSON for Windows (`win32`) or POSIX rules;
 * `{searchPaths, errors}` JSON.
 */
export declare function validateLanguageServerSearchPaths(rawJson: string, win32: boolean): string

/** Why a candidate root path cannot be added, or `null`. */
export declare function validateNotesRootPath(rootPath: string): string | null

export declare function validatePerRepoPreferencesJson(rawJson: string, policyIn: PreferencesToolPolicy): string

/** `validateRecentOpenedPullRequestInput` over `JSON.stringify(input)`. */
export declare function validateRecentOpenedPullRequestInput(inputJson: string): string

/**
 * `validateReviewProgressInput` over `JSON.stringify(input)`; answers the
 * result's JSON text.
 */
export declare function validateReviewProgressInput(inputJson: string): string

/**
 * `invalid` or `size-limit` for an outbound attachment that must not be
 * sent, `null` when it may be.
 */
export declare function validateWhatsAppMedia(bytes: Buffer, filename: string, mimeType: string): string | null

export declare function visiblePromptText(text?: string | undefined | null): string

/** The terms of the text around a dictation. */
export declare function voiceContextTerms(context?: string | undefined | null): Array<string>

export interface VoiceDictationEdit {
  find: string
  replace: string
}

/** `voice` in the CoC config. */
export interface VoiceEngineConfig {
  enabled?: boolean
  engine?: string
  model?: string
  whisperPath?: string
  language?: string
  foundryModel?: string
}

export interface VoiceEngineStatus {
  enabled: boolean
  engine: string
  ready: boolean
  modelDownloaded?: boolean
  download?: WhisperDownloadProgress
  model: string
  problem?: string
  live: boolean
}

export interface VoiceLearnedFix {
  heard: string
  meant: string
}

export interface VoiceModelEntry {
  id: string
  sizeMB: number
  englishOnly: boolean
  note: string
  recommended: boolean
  downloaded: boolean
  sizeBytes?: number
  download?: WhisperDownloadProgress
  error?: string
}

/**
 * The model list with downloads and the install state; `platform` is the
 * install target (default this host).
 */
export declare function voiceModels(dataDir: string, config: VoiceEngineConfig, platform?: string | undefined | null): VoiceModelsList

export interface VoiceModelsList {
  selected: string
  engine: string
  binary?: string
  problem?: string
  installer: string
  homebrewInstallCommand?: string
  install?: WhisperInstallState
  models: Array<VoiceModelEntry>
}

/** Engine status (Foundry Local is probed with `foundry service status`). */
export declare function voiceStatus(dataDir: string, config: VoiceEngineConfig): Promise<VoiceEngineStatus>

/**
 * Whisper's prompt for a clip (a glossary from `context`, then the text
 * before the clip), with the context terms.
 */
export declare function voiceTranscribePrompt(rawPrompt?: string | undefined | null, context?: string | undefined | null): VoiceTranscribePrompt

export interface VoiceTranscribePrompt {
  prompt?: string
  terms: Array<string>
}

export interface VoiceTranscript {
  /** The transcript, when it worked. */
  text?: string
  /** The setup is wrong; says how to fix it. */
  userError?: string
  /** The engine failed. */
  error?: string
  /** The warm server failed and whisper-cli was used instead. */
  serverError?: string
}

/** Milliseconds until a wakeup at `Date.parse(firesAt)` is due, never negative. */
export declare function wakeupDelayMs(firesAtMs: number, nowMs: number): number

/** A new wakeup's `createdAt` (now) and `firesAt` (now plus the delay). */
export declare function wakeupTimes(nowMs: number, delayMs: number): NativeWakeupTimes

/** How an acquire gets its client. */
export interface WarmAcquire {
  /** The key's generation; pass it back with the start's result. */
  generation: number
  /**
   * `hit`: reuse the parked client; `attach`: wait for the start in flight;
   * `cold`: start one now and report `coldStarted` or `coldFailed`.
   */
  path: 'hit' | 'attach' | 'cold'
  changes: Array<WarmStatusChange>
}

/** An eviction. */
export interface WarmEviction {
  /**
   * The evicted generation, whose client (parked or starting) to stop;
   * absent when the key had no entry.
   */
  generation?: number
  changes: Array<WarmStatusChange>
}

/** What a release asks for. */
export interface WarmRelease {
  /**
   * `none`: nothing to do; `park`: the client stays, idle deadline running;
   * `evict`: tear the key down now.
   */
  action: 'none' | 'park' | 'evict'
  changes: Array<WarmStatusChange>
}

/** A key's status changed to `status`. */
export interface WarmStatusChange {
  key: string
  status: 'cold' | 'warm' | 'active'
}

/** Warm the cache before establishing synchronous workspace identities. */
export declare function warmWslDistroCache(): Promise<void>

/**
 * The next step of a Watch stream that last read at `readAt` (ms since the
 * epoch). Proved: never reads sooner than `minIntervalMs` after the last
 * read; reads once the topic moved or `resyncMs` passed; never waits past
 * the resync or `idleMs`. Without a feed it polls every `minIntervalMs`.
 */
export declare function watchStep(now: number, readAt: number, minIntervalMs: number, resyncMs: number, idleMs: number, hasFeed: boolean, moved: boolean): NativeWatchStep

/** The user-safe text of a WhatsApp attachment error code, or `null`. */
export declare function whatsAppMediaErrorMessage(code: string): string | null

/** The last download error for a model. */
export declare function whisperDownloadError(dataDir: string, model: string): string | null

/** Bytes received so far for a model that is downloading. */
export declare function whisperDownloadProgress(dataDir: string, model: string): WhisperDownloadProgress | null

export interface WhisperDownloadProgress {
  receivedBytes: number
  totalBytes?: number
}

/** `zip`, `brew` or `none` for `platform` (default this host). */
export declare function whisperInstaller(platform?: string | undefined | null): string

/** Test overrides for the one-click install. */
export interface WhisperInstallOptions {
  /** `process.platform` to install for. */
  platform?: string
  zipUrl?: string
  /** The `brew` to run; an empty string means Homebrew is missing. */
  brew?: string
  tar?: string
}

/** The current or last install for this data dir. */
export declare function whisperInstallState(dataDir: string): WhisperInstallState | null

export interface WhisperInstallState {
  status: string
  step: string
  receivedBytes?: number
  totalBytes?: number
  error?: string
}

export declare function whisperLanguage(model: string, language?: string | undefined | null): string

/** The model catalog shown in Admin > Voice, fastest to most accurate. */
export declare function whisperModelCatalog(): Array<WhisperModelInfo>

export interface WhisperModelInfo {
  id: string
  sizeMB: number
  englishOnly: boolean
  note: string
  recommended?: boolean
}

export declare function whisperModelPath(dataDir: string, model: string): string

/** Whisper's prompt: a glossary of the terms, then the text before the clip. */
export declare function whisperPromptWithTerms(terms: Array<string>, prompt?: string | undefined | null): string | null

export interface WhisperServerKey {
  binary: string
  modelPath: string
  language: string
}

export interface WindowsExecutionContext {
  kind: 'windows'
  workingDirectory?: string
}

export declare function windowsPathToWslPath(p: string): string | null

export declare function withCiInfraSection(promptText: string, section: string): string

/** Markdown without its top-level quotations. */
export declare function withoutMarkdownBlockquotes(text: string): string

/**
 * `pluginDirectories` with every plugin that holds one of the folder's
 * shadowed skills swapped for a copy without them, under
 * `<claudePlugin>-mirrors` (keyed by plugin, content and hidden skills; never
 * rewritten). Throws when a plugin can't be read or copied: handing Claude
 * the original would show the hidden skills. Synchronous.
 */
export declare function withoutShadowedPluginSkills(pluginDirectories: Array<string>, folder: EffectiveSkillsFolder): Array<string>

/** Git repos at `dir` and its direct children that are not `registered` roots. */
export declare function workspaceDiscoverRepos(dir: string, registered: Array<string>): Promise<string>

/**
 * Creates a virtual workspace's root, seeding the My Work notes on first use
 * when asked; answers whether it seeded.
 */
export declare function workspaceEnsureRoot(root: string, seedMyWork: boolean): string

/** True when a workspace root holds `.git`. */
export declare function workspaceHasGitDirectory(root: string): boolean

/** Whose skills to list, and the folders the caller looked up for it. */
export interface WorkspaceSkillsRequest {
  workspaceId: string
  rootPath: string
  /** Holds the global `skills` folder and the workspace's usage times. */
  dataDir?: string
  homeDir: string
  members: Array<SkillMemberRepo>
  /** The workspace's extra folders, absolute or relative to its root. */
  extraFolders: Array<string>
  /** Folders set for every workspace, absolute or under `~`; others are skipped. */
  globalExtraFolders: Array<string>
  /** Waited for only briefly; see `core::skills::lists`. */
  oneDriveDirs: Array<string>
  workspaces: Array<SkillWorkspace>
}

/**
 * Validates and stores a configuration (`{ definitions?, searchPaths?,
 * disabled? }` as JSON text). An omitted part keeps what is stored with
 * `keepOmitted`, and is emptied without. Answers `{ ok: true, config }`, or
 * `{ ok: false, errors }` with nothing written.
 */
export declare function writeLanguageServerConfig(dataDir: string, workspaceId: string, config: string, keepOmitted?: boolean | undefined | null): string

/**
 * Autosave one note through a `.tmp` sibling and a rename, so no reader ever
 * observes a half-written file. Resolves with a `conflict` result rather than
 * rejecting when `expectedMtime` no longer matches disk.
 */
export declare function writeNote(root: string, path: string, content: string, expectedMtime: number | undefined | null, options: NotesContentOptions): Promise<NotesWriteResult>

/**
 * Persist one directory's custom sibling order. An empty `parentPath` means
 * the root itself.
 */
export declare function writeNotesOrder(root: string, parentPath: string, order: Array<string>, options: NotesEntryOptions): Promise<void>

/** Writes the data as given, pretty-printed, through a temp file. */
export declare function writePreferencesFile(filePath: string, dataJson: string): void

/** Validates and writes a repo's preferences; returns what was written. */
export declare function writeRepoPreferencesFile(filePath: string, dataJson: string, policyIn: PreferencesToolPolicy): string

/**
 * Write a repo schedule's `.github/schedules/<stem>.yaml` into
 * `scheduleDir`; rejects with the `on:` block error for invalid triggers.
 */
export declare function writeRepoScheduleYaml(scheduleDir: string, stem: string, entryJson: string, repoId: string): Promise<void>

/**
 * Restore a snapshot's schedule files into `dir` (js-yaml output, no
 * folding). With `existingIds` (a merge import) those ids are skipped.
 */
export declare function writeSnapshotScheduleYamls(dir: string, schedulesJson: string, existingIds?: Array<string> | undefined | null): void

export declare function writeTaskFile(repo: TaskRepoRequest, path: string, content: string, expectedMtime: number | undefined | null, root: string): Promise<TaskFileWrite>

export interface WslExecutionContext {
  kind: 'wsl'
  linuxWorkingDirectory: string
  distro?: string
  originalWorkingDirectory: string
}

export interface WslUncPath {
  distro: string
  linuxPath: string
}

export declare const enum AgentAttachmentKind {
  File = 'file',
  Directory = 'directory',
}

export declare const enum AgentCompactionExecution {
  Background = 'background',
  Blocking = 'blocking',
}

export declare const enum AgentCompactionPhase {
  Started = 'started',
  Completed = 'completed',
  Failed = 'failed',
}

export declare const enum AgentCompactionTrigger {
  Threshold = 'threshold',
  Overflow = 'overflow',
  Other = 'other',
}

export declare const enum AgentCostSource {
  Native = 'native',
  Estimated = 'estimated',
  Mixed = 'mixed',
}

export declare const enum AgentMessageMode {
  Append = 'append',
  Replace = 'replace',
}

export declare const enum AgentToolEventKind {
  ToolStart = 'tool-start',
  ToolComplete = 'tool-complete',
  ToolFailed = 'tool-failed',
  ToolProgress = 'tool-progress',
}

export interface AiInvocationResult {
  success: boolean
  response?: string
  error?: string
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

export interface AutoMergeNotice {
  warning: string
  reason?: string
}

export interface CodeBlock {
  language: string
  startLine: number
  endLine: number
  code: string
  id: string
  isMermaid: boolean
}

export interface CodeFenceStart {
  isFence: boolean
  language: string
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

/** An I/O step for the Node shell, applied in order. */
export interface ConnectorEffect {
  /** `setTimer`, `clearTimer`, `kill`, `abort`, `log` or `retry`. */
  kind: string
  /** Timer or child token. */
  token?: number
  /** Generation a timer belongs to. */
  generation?: number
  delayMs?: number
  /** `debug`, `info` or `warn` for `log`. */
  level?: string
  message?: string
  /** For `abort`: the failure is permanent (no retry until reconnect). */
  permanent?: boolean
  /** Server or tunnel id the effect belongs to. */
  id?: string
}

/** The command and resource limits the workspace execution adapter needs. */
export interface ContentCandidateCommand {
  args: Array<string>
  timeoutMs: number
  maxBuffer: number
}

/** One matching line, with its position inside the line and its neighbours. */
export interface ContentMatch {
  /** Repo-relative path with `/` separators on every platform. */
  path: string
  /** One-based line number. */
  line: number
  /** The matching line without its trailing newline, possibly truncated. */
  text: string
  /**
   * UTF-16 offset of the match within `text` — a JavaScript string index,
   * so the client's highlight cannot disagree with what matched.
   */
  startColumn: number
  /** UTF-16 offset one past the end of the match within `text`. */
  endColumn: number
  /**
   * Set when this line is one piece of a match that spanned a line break;
   * every piece of that match carries the same id. Unique within a path,
   * which is the only scope a client ever compares two pieces in. `None`
   * for an ordinary single-line match.
   */
  group?: number
  /** Up to `context_lines` lines preceding `line`, in file order. */
  before: Array<string>
  /** Up to `context_lines` lines following `line`, in file order. */
  after: Array<string>
}

/** The bounded response from one content search. */
export interface ContentSearchResult {
  /**
   * Matches sorted by path, then by line — deterministic across platforms
   * and across runs, which the parallel walk's own order is not.
   */
  matches: Array<ContentMatch>
  /**
   * True when any cap bit: the total cap, a per-file cap, or a file skipped
   * for being larger than `max_file_size_bytes`.
   */
  truncated: boolean
}

export declare const enum DeliveryMode {
  Immediate = 'immediate',
  Enqueue = 'enqueue',
}

export interface DetectedPullRequest {
  number: number
  url: string
  provider: 'github' | 'azure-devops' | 'unknown'
  owner?: string
  repo?: string
  organization?: string
  project?: string
  toolCallId: string
  autoMergeNotice?: AutoMergeNotice
}

export interface DevTunnelConnectionState {
  tunnelId: string
  port?: number
  effectiveUrl?: string
  publicUrl?: string
  status: string
  lastError?: string
  startedAt?: number
  lastChecked?: number
}

/** Why an attempt failed, as the shell saw it. */
export interface DevTunnelFailure {
  /** A `devtunnel port list` parse error, shown as is. */
  portListError?: string
  /** `error.code` when it is a string. */
  code?: string
  message: string
  stdout: string
  stderr: string
}

/** Whether to keep waiting for `devtunnel connect` to print its forwarded port. */
export interface DevTunnelForward {
  waiting: boolean
  port?: number
}

export interface DevTunnelHostEffect {
  kind: string
  generation: number
  operation?: number
  timer?: string
  delayMs?: number
  tunnelId?: string
  port?: number
  state?: DevTunnelHostState
  message?: string
}

export interface DevTunnelHostError {
  category: string
  message: string
  detail?: string
}

export interface DevTunnelHostInput {
  kind: string
  generation?: number
  operation?: number
  tunnelId?: string
  port?: number
  trigger?: string
  text?: string
  hosts?: number
  error?: DevTunnelHostError
  random?: number
}

export interface DevTunnelHostManagerOptions {
  urlTimeoutMs: number
  restartIntervalMs: number
  livenessIntervalMs: number
  probeTimeoutMs: number
  bindingTimeoutMs: number
  probeEnabled: boolean
}

export interface DevTunnelHostState {
  status: string
  publicUrl?: string
  error?: DevTunnelHostError
}

export interface DevTunnelHostTransition {
  generation: number
  state: DevTunnelHostState
  effects: Array<DevTunnelHostEffect>
}

export interface DevTunnelOutcome {
  /** False when disconnect, reconnect or dispose replaced the attempt. */
  current: boolean
  state?: DevTunnelConnectionState
  effects: Array<ConnectorEffect>
}

/** The parsed `devtunnel port list` result, and the child to spawn when none runs. */
export interface DevTunnelPortList {
  /** False when the attempt was cancelled. */
  current: boolean
  /** The parse error shown as is; absent on success. */
  error?: string
  port?: number
  publicUrl?: string
  child?: number
  command: string
  args: Array<string>
}

export interface DevTunnelStep {
  /** `join`, `ready` or `start`. */
  action: string
  state?: DevTunnelConnectionState
  generation: number
}

export interface EmphasisSpan {
  text: string
  start: number
  end: number
}

/** What a feature folder holds for a from-feature prompt. */
export interface FeatureFolderFiles {
  /** `description` of `related.yaml`. */
  description?: string
  /** The paths of the files `related.yaml` lists. */
  relatedFiles?: Array<string>
  /**
   * Why an existing `related.yaml` was left out: it did not read, or it is
   * not YAML.
   */
  relatedError?: string
  planContent?: string
  specContent?: string
}

/**
 * One file a commit touched.
 *
 * `commitHash`, `parentHash` and `repositoryRoot` are absent for the reason
 * they are absent everywhere in this capability: they are the caller's own
 * values, and the caller attaches them.
 */
export interface GitCommitFile {
  path: string
  /** Source path of a rename or copy; `None` for everything else. */
  originalPath?: string
  status: 'modified' | 'added' | 'deleted' | 'renamed' | 'copied' | 'untracked' | 'ignored' | 'conflict'
  /**
   * Binary files and missing numstat rows have absent counts, not zero.
   * JavaScript omits these fields so the UI renders a blank column.
   */
  additions?: number
  deletions?: number
}

/** A commit's file list, and the parent the list was computed against. */
export interface GitCommitFiles {
  /** The commit's first parent, or git's empty tree for a root commit. */
  parentHash: string
  files: Array<GitCommitFile>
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

export interface InlineCode {
  code: string
  start: number
  end: number
}

export interface MarkdownEmphasis {
  bold: Array<EmphasisSpan>
  italic: Array<EmphasisSpan>
  strikethrough: Array<EmphasisSpan>
}

export interface MarkdownImage {
  alt: string
  url: string
  start: number
  end: number
}

export interface MarkdownLink {
  text: string
  url: string
  start: number
  end: number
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

export interface ModelBilling {
  multiplier?: number
  tokenPrices?: ModelBillingTokenPrices
}

export interface ModelBillingTokenPrices {
  longContext?: ModelBillingTokenPricesLongContext
}

/** Long-context support requires a positive contextMax. */
export interface ModelBillingTokenPricesLongContext {
  contextMax?: number
}

export interface ModelCapabilities {
  family?: string
  supports: ModelSupports
  limits: ModelLimits
}

/** Model catalog contract shared with the dashboard, independent of the SDK. */
export interface ModelInfo {
  id: string
  name: string
  capabilities: ModelCapabilities
  policy?: ModelPolicy
  billing?: ModelBilling
  supportedReasoningEfforts?: Array<string>
  defaultReasoningEffort?: string
}

export interface ModelLimits {
  max_context_window_tokens: number
  max_prompt_tokens?: number
}

export interface ModelPolicy {
  state: string
}

export interface ModelSupports {
  vision: boolean
  reasoningEffort: boolean
  reasoning_effort?: Array<string>
}

export interface ParsedTable {
  startLine: number
  endLine: number
  headers: Array<string>
  alignments: Array<'left' | 'center' | 'right'>
  rows: Array<Array<string>>
  id: string
}

export interface ParsedTableAt {
  headers: Array<string>
  rows: Array<Array<string>>
  alignments: Array<'left' | 'center' | 'right'>
  endIndex: number
}

export interface PartialTokenUsage {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  totalTokens?: number
  cost?: number
  actualUsdCost?: number
  estimatedUsdCost?: number
  displayedUsdCost?: number
  displayedUsdCostSource?: AgentCostSource
  costBreakdown?: TokenCostBreakdown
  pricingSource?: string
  pricingUnavailable?: boolean
  duration?: number
  turnCount?: number
  tokenLimit?: number
  currentTokens?: number
  systemTokens?: number
  toolDefinitionsTokens?: number
  conversationTokens?: number
}

export interface PatchContent {
  raw: string
  truncated: boolean
  totalLines: number
}

export interface PatchFile {
  path: string
  originalPath?: string
  status: 'modified' | 'added' | 'deleted' | 'renamed' | 'copied' | 'untracked' | 'ignored' | 'conflict'
  additions: number
  deletions: number
  isBinary: boolean
  raw: string
  totalLines: number
}

export interface PatchResult {
  files: Array<PatchFile>
  content: PatchContent
  summary: PatchSummary
}

export interface PatchSummary {
  filesChanged: number
  additions: number
  deletions: number
}

export interface PrIdentity {
  provider: 'github' | 'ado'
  host: string
  repoPath: string
  number: number
  url: string
  workspaceId?: string
  originId?: string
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

export interface PullRequestSortFacts {
  createdAtMs: number
  number: number
}

export declare const enum ReasoningEffort {
  Low = 'low',
  Medium = 'medium',
  High = 'high',
  Xhigh = 'xhigh',
}

export interface ReasoningModelCapabilities {
  family?: string
  supports?: ReasoningModelSupports
}

export interface ReasoningModelMetadata {
  capabilities?: ReasoningModelCapabilities
  supportedReasoningEfforts?: unknown
}

export interface ReasoningModelSupports {
  reasoningEffort?: boolean
  reasoning_effort?: unknown
}

/** Selection reads only reasoning metadata; unrelated catalog fields may be absent. */
export interface ReasoningSelectionModel {
  id?: string
  capabilities?: ReasoningModelCapabilities
  supportedReasoningEfforts?: unknown
  defaultReasoningEffort?: unknown
}

export interface RemotePatchInput {
  path: string
  originalPath?: string
  before: string
  after: string
  beforeExists: boolean
  afterExists: boolean
  beforeMode?: string
  afterMode?: string
  isBinary?: boolean
}

export interface RemotePatchSource {
  provider: string
  host: string
  /** Provider-qualified organization/project/repository identity. */
  repository: string
  /** Pull request or supplied snapshot source identity, without credentials. */
  sourceId: string
  iteration?: string
  baseIteration?: string
}

/** File content as the blob route returns it. */
export interface RepoBlob {
  /** UTF-8 text, or base64 when the file looks binary. */
  content: string
  encoding: 'utf-8' | 'base64'
  mimeType: string
}

export interface RepoFileListing {
  files: Array<string>
  truncated: boolean
}

export interface RepoReplaceFile {
  /** Repo-relative path. */
  path: string
  targets: Array<RepoReplaceTarget>
}

export interface RepoReplaceResult {
  replacedMatches: number
  replacedFiles: number
  skipped: Array<RepoReplaceSkip>
}

/** Why one file was left alone: `stale`, `missing` or `unreadable`. */
export interface RepoReplaceSkip {
  path: string
  reason: 'stale' | 'missing' | 'unreadable'
  /** Human-readable detail, safe to show in the UI. */
  message: string
}

/**
 * One matched span to rewrite. Numbers are JSON numbers, kept as `f64` so a
 * fractional or out-of-range value reads as stale, as it always has.
 */
export interface RepoReplaceTarget {
  /** One-based line number. */
  line: number
  /** The line's full text at search time, without its terminator. */
  text: string
  /** UTF-16 offset of the match within `text`. */
  startColumn: number
  /** UTF-16 offset one past the end of the match. */
  endColumn: number
}

/** One row of a directory listing. */
export interface RepoTreeEntry {
  name: string
  /** `"dir"` or `"file"`. */
  type: 'dir' | 'file'
  /** Byte size for files (symlinks report their target); `None` for dirs. */
  size?: number
  /** Repo-relative, `/`-separated. */
  path: string
  /** Populated by deep listings when the directory was not truncated. */
  children?: Array<RepoTreeEntry>
}

export interface RepoTreeListing {
  entries: Array<RepoTreeEntry>
  truncated: boolean
}

export interface ResolvedReasoningSelection {
  modelId?: string
  reasoningEffort?: ReasoningEffort
}

export interface ResolveReasoningEffortOptions {
  modelId?: string
  requestedEffort?: 'low' | 'medium' | 'high' | 'xhigh'
  model?: ModelInfo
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

/** One markdown file of the tree. */
export interface ScannedTaskDocument {
  baseName: string
  docType?: string
  fileName: string
  filePath: string
  /** `stats.mtime` in epoch ms. */
  modifiedTime: number
  isArchived: boolean
  relativePath?: string
  /**
   * The trimmed frontmatter text of a task document, when it has some.
   * Always `None` for context documents, which carry no status.
   */
  frontmatter?: string
}

/** One folder of the tree; `tasks` is always empty, so it is not carried. */
export interface ScannedTaskFolder {
  name: string
  folderPath: string
  relativePath: string
  isArchived: boolean
  children: Array<ScannedTaskFolder>
  documentGroups: Array<ScannedTaskGroup>
  singleDocuments: Array<ScannedTaskDocument>
  /** Present only when the folder holds at least one context document. */
  contextDocuments?: Array<ScannedTaskDocument>
  /**
   * The task root the folder was scanned from, when the scan was of a
   * repo's task roots (`task_files::TaskRepo::tree`).
   */
  taskRootPath?: string
}

/** Documents sharing a base name, folder and archived state. */
export interface ScannedTaskGroup {
  baseName: string
  documents: Array<ScannedTaskDocument>
  isArchived: boolean
  /** The latest `modified_time` of the group, the first one on ties. */
  latestModifiedTime: number
}

/** SDK availability check result */
export interface SdkAvailabilityResult {
  errorCode?: string
  /** Whether the SDK is available and can be used */
  available: boolean
  /** Path to the SDK if found */
  sdkPath?: string
  /** Error message if not available */
  error?: string
}

/** Start of an attempt: spawn `ssh` with `child` as its token when set. */
export interface SshAttempt {
  effectiveUrl: string
  child?: number
  command: string
  args: Array<string>
}

export interface SshConnectionState {
  serverId: string
  host: string
  localPort: number
  effectiveUrl?: string
  status: string
  lastError?: string
  startedAt?: number
  lastChecked?: number
  /** Failed attempts in a row since the last success, manual connect or reconnect. */
  consecutiveFailures?: number
  /** When the next automatic retry runs (ms since epoch). */
  nextRetryAt?: number
}

export interface SshConnectorCoreOptions {
  initialReconnectBackoffMs?: number
  maxReconnectBackoffMs?: number
  reconnectJitterRatio?: number
}

export interface SshOutcome {
  /** False when disconnect, reconnect or dispose replaced the attempt. */
  current: boolean
  state?: SshConnectionState
  effects: Array<ConnectorEffect>
}

export interface SshServerRef {
  id: string
  host: string
  localPort: number
}

/** What `connect`/`reconnect` asks the shell to do. */
export interface SshStep {
  /** `join` the attempt in progress, return the `ready` state, or `start` an attempt. */
  action: string
  state?: SshConnectionState
  generation: number
  effects: Array<ConnectorEffect>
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

export interface TaskListItem {
  isTask: boolean
  checked: boolean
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

/** Merge decisions reference original JS records, preserving unknown host fields. */
export interface ToolCallMergePlan {
  sources: Array<number>
  name: number
  toolName: number
  args: number
  result: number
  status: number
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

export interface WatchBatch {
  subscriptionId: number
  paths: Array<string>
  rescan: boolean
}

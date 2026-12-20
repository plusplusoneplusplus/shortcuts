/**
 * Claude SDK Service
 *
 * Implements ISDKService backed by the optional `@anthropic-ai/claude-agent-sdk` package.
 * When the package is not installed the service reports itself as unavailable
 * and all method calls return appropriate error results rather than throwing.
 *
 * Session mapping
 * ─────────────────────────
 * CoC persists Claude Code session IDs returned by the SDK. New sessions are
 * created with a caller-visible UUID, and follow-up calls pass that UUID back to
 * Claude Code via `resume` so the transcript is restored by the provider.
 * Active sessions also map to an AbortController used to cancel in-flight
 * queries.
 *
 * Optional peer dependency
 * ─────────────────────────
 * `@anthropic-ai/claude-agent-sdk` is declared as an optional peer dependency.
 * The module is loaded lazily with a try/catch so the rest of the SDK works
 * fine without it.
 *
 * Authentication detection
 * ─────────────────────────
 * Claude login remains owned by the CLI/SDK. Quota reads and demand renewal use
 * the native auth SDK; refresh secrets and credential persistence stay in Rust.
 */

import { prepareWslImageOptions } from './wsl-image-attachments';
import { createAnswerFallback } from './answer-fallback';
import { ClaudePromptDelivery } from './claude-prompt-delivery';
import { PROMPT_NOT_DELIVERED_REASON } from '@plusplusoneplusplus/coc-native';
import type {
    SendMessageOptions,
    MCPServerConfig,
    MCPLocalServerConfig,
    SystemMessageConfig,
    TokenUsage,
    Attachment,
} from './types';
import type { ReasoningEffort } from '@plusplusoneplusplus/coc-shared';
import type { ToolEvent } from './types';
import { serializeToolResultWithImages } from './tool-result-images';
import { denyAllPermissions } from './types';
import type { ISDKService, IAvailabilityResult, IModelInfo, IInvocationResult, TransformOptions, TransformResult, RewindResult, CompactResult, PrewarmOptions } from './sdk-service-interface';
import { resolvePinnedWarmMax } from './warm-client-config';
import { createClaudeCompactionTracker, type ClaudeStatusFrame } from './claude-compaction';
import { RewindUnsupportedError, CompactUnsupportedError } from './sdk-service-interface';
import type { IAccountQuotaResult, IAccountQuotaSnapshot } from './copilot-sdk-service';
import type { ToolCall } from './tool-call';
import type { ClaudeImageSource, ClaudeImageSkip } from './image-converter';
import { sdkServiceRegistry, CLAUDE_PROVIDER } from './sdk-service-registry';
import { dynamicImportModule } from './sdk-esm-loader';
import { preferUnpackedPath } from './asar-path';
import { getSDKLogger } from './logger';
import { createMidTurnUsagePoller, type MidTurnTokenUsage, type MidTurnUsagePoller } from './mid-turn-usage';
import { idleTimeoutErrorMessage } from './idle-watchdog';
import { TurnEngine } from './turn-engine';
import { screenDangerousCommand, isScreenedShellTool } from './dangerous-command-guard';
import { CocToolRuntime, type RuntimeToolDescriptor } from './llm-tools/coc-tool-runtime';
import { captureClaudeToolInventory } from './claude-tool-inventory';
import { unavailableToolInventory } from './tool-inventory';
import { cocToolBridgeServer, type CocToolBridgeRegistration } from './llm-tools/bridge-server';
import { buildCocLlmToolsHttpMcpConfig, COC_LLM_TOOLS_CALL_TIMEOUT_MS, COC_LLM_TOOLS_MCP_SERVER_NAME } from './llm-tools/mcp-config';
import { evaluateClaudeImageFile, isSupportedCodexImagePath } from './image-converter';
import { resolveWorkspaceExecutionContext } from '@plusplusoneplusplus/coc-native';
import { spawn } from 'child_process';
import { createRequire } from 'module';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';
import { acquireClaudeCredential } from '@plusplusoneplusplus/coc-native';
import { buildClaudePluginQueryOptions } from './claude-plugins';
import { separateTextBlock } from './text-blocks';
import { captureProcessTree, terminateProcessTree } from './process-tree';
import { ClaudePartialTextStream, type ClaudeStreamEvent } from './claude-partial-text';

// ============================================================================
// @anthropic-ai/claude-agent-sdk type stubs
// These mirror the streaming query API published by the package.
// Kept here so the file compiles without the optional peer dependency.
// ============================================================================

interface ClaudeTextBlock {
    type: 'text';
    text: string;
}

interface ClaudeImageBlock {
    type: 'image';
    source: {
        type: 'base64';
        media_type: ClaudeImageSource['media_type'];
        data: string;
    };
}

interface ClaudeToolUseBlock {
    type: 'tool_use';
    id: string;
    name: string;
    input: unknown;
}

interface ClaudeToolResultBlock {
    type: 'tool_result';
    tool_use_id: string;
    content?: unknown;
    is_error?: boolean;
}

type ClaudeContentBlock = ClaudeTextBlock | ClaudeToolUseBlock | ClaudeToolResultBlock | Record<string, unknown>;

interface ClaudeAssistantMessage {
    type: 'assistant';
    message: {
        /** Messages API message id; the same id as the `stream_event` frames that streamed it. */
        id?: string;
        content: ClaudeContentBlock[];
        /**
         * Nested SDK stop reason. `'end_turn'` marks a successful terminal
         * assistant message — the model finished its turn with a final answer.
         * Any other value (`tool_use`, `max_tokens`, a refusal, etc.) is NOT a
         * terminal-success signal. See {@link ClaudeSDKService.isTerminalAssistantMessage}.
         */
        stop_reason?: string | null;
    };
    parent_tool_use_id?: string | null;
    session_id?: string;
}

interface ClaudeResultMessage {
    type: 'result';
    subtype: 'success' | 'error_max_turns' | 'error_during_execution';
    result?: string;
    is_error?: boolean;
    duration_ms?: number;
    num_turns?: number;
    api_error_status?: number | string;
    terminal_reason?: string;
    stop_reason?: string;
    /** Total cost of the request in USD */
    total_cost_usd?: number;
    /** Total input/output token counts */
    usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_creation_input_tokens?: number;
        cache_read_input_tokens?: number;
    };
    session_id?: string;
}

export interface ClaudeTokenEntry {
    tokens?: number;
}

export interface ClaudeMessageBreakdown {
    toolCallTokens?: number;
    toolResultTokens?: number;
    attachmentTokens?: number;
    assistantMessageTokens?: number;
    userMessageTokens?: number;
    redirectedContextTokens?: number;
    unattributedTokens?: number;
}

export interface ClaudeContextUsage {
    totalTokens?: number;
    /** Effective context-window limit; the value mapped to `tokenLimit`. */
    maxTokens?: number;
    /**
     * The model's raw maximum before per-session adjustments. Intentionally NOT
     * mapped to `tokenLimit` — `maxTokens` is the effective limit (AC-01 DoD #4).
     */
    rawMaxTokens?: number;
    systemPromptSections?: ClaudeTokenEntry[];
    systemTools?: ClaudeTokenEntry[];
    mcpTools?: ClaudeTokenEntry[];
    deferredBuiltinTools?: ClaudeTokenEntry[];
    messageBreakdown?: ClaudeMessageBreakdown;
    apiUsage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_creation_input_tokens?: number;
        cache_read_input_tokens?: number;
    } | null;
}

interface ClaudeSystemMessage {
    type: 'system';
    subtype: string;
    session_id?: string;
    [key: string]: unknown;
}

interface ClaudeUserMessage {
    type: 'user';
    message?: {
        content?: unknown;
    };
    parent_tool_use_id?: string | null;
    tool_use_result?: unknown;
    session_id?: string;
    subagent_type?: string;
    task_description?: string;
    /** Transcript uuid — the id `forkSession({ upToMessageId })` accepts (AC-04). */
    uuid?: string;
    /** True when the SDK is replaying an already-persisted message on resume. */
    isReplay?: boolean;
    /** True for SDK-generated user frames (e.g. interrupt notices). */
    isSynthetic?: boolean;
}

interface ClaudeStreamingUserMessage {
    type: 'user';
    message: {
        role: 'user';
        // Text-only turns keep the SDK's plain-string content shape; image turns
        // use a block array so text and images can be sent together.
        content: string | Array<ClaudeTextBlock | ClaudeImageBlock>;
    };
    parent_tool_use_id: null;
    session_id?: string;
    /** Client id the CLI echoes on the frames of the turn that takes it. */
    uuid?: string;
    /**
     * Delivery priority for a message streamed while a turn runs. `'next'`
     * joins the running turn at its next step without interrupting it.
     */
    priority?: 'now' | 'next' | 'later';
}

/**
 * Task-lifecycle messages the SDK emits over the `type:'system'` channel while a
 * backgrounded task (Bash `run_in_background`, native `Agent`/`Task` subagent, or
 * `backgroundTasks()`) runs.
 */
export interface ClaudeTaskSystemMessage {
    type: 'system';
    subtype: 'task_started' | 'task_updated' | 'task_progress' | 'task_notification';
    task_id?: string;
    status?: 'completed' | 'failed' | 'stopped';
    [key: string]: unknown;
}

export interface ClaudeRateLimitInfo {
    status: 'allowed' | 'allowed_warning' | 'rejected';
    resetsAt?: number;
    rateLimitType?: 'five_hour' | 'seven_day' | 'seven_day_opus' | 'seven_day_sonnet' | 'overage' | string;
    utilization?: number;
    overageStatus?: 'allowed' | 'allowed_warning' | 'rejected';
    overageResetsAt?: number;
    isUsingOverage?: boolean;
    surpassedThreshold?: number;
}

interface ClaudeRateLimitEvent {
    type: 'rate_limit_event';
    rate_limit_info: ClaudeRateLimitInfo;
    session_id?: string;
}

/**
 * Authoritative turn-over signal. `state: 'idle'` fires after the SDK's
 * held-back result flushes and its background-agent drain loop exits — i.e. the
 * turn is genuinely done with no pending background work. Mirrors Copilot's
 * `session.idle`; the keep-alive loop settles the turn on it.
 */
interface ClaudeSessionStateChangedMessage {
    type: 'system';
    subtype: 'session_state_changed';
    state: 'idle' | 'running' | 'requires_action';
    session_id?: string;
}

/** A background/foreground task was registered with the session. */
interface ClaudeTaskStartedMessage {
    type: 'system';
    subtype: 'task_started';
    task_id: string;
    tool_use_id?: string;
    description?: string;
    /** Subagent type name; present for subagent tasks. */
    subagent_type?: string;
    task_type?: string;
    session_id?: string;
}

/** A background task settled (the async notification that resumes the turn). */
interface ClaudeTaskNotificationMessage {
    type: 'system';
    subtype: 'task_notification';
    task_id: string;
    tool_use_id?: string;
    status: 'completed' | 'failed' | 'stopped';
    summary?: string;
    session_id?: string;
}

/** Wire-safe patch of changed task fields (status / backgrounded flag). */
interface ClaudeTaskUpdatedMessage {
    type: 'system';
    subtype: 'task_updated';
    task_id: string;
    patch?: {
        status?: 'pending' | 'running' | 'completed' | 'failed' | 'killed' | 'paused';
        is_backgrounded?: boolean;
    };
    session_id?: string;
}

/**
 * Emitted once when the SDK rewrites the transcript at a compaction boundary
 * (native `/compact`). `compact_metadata.trigger` distinguishes a manual
 * `/compact` turn from auto-compaction; `pre_tokens - post_tokens` is the
 * context freed. Mirrors the SDK's `SDKCompactBoundaryMessage`.
 */
interface ClaudeCompactBoundaryMessage {
    type: 'system';
    subtype: 'compact_boundary';
    compact_metadata: {
        trigger: 'manual' | 'auto';
        pre_tokens?: number;
        post_tokens?: number;
        duration_ms?: number;
        /** Ordered UUIDs of the messages compaction kept (reports the KEPT count only, not the pre-total). */
        preserved_messages?: { anchor_uuid?: string; uuids?: string[] };
    };
    session_id?: string;
}

/**
 * Emitted when the SDK auto-denies a tool call without an interactive prompt.
 * CoC runs headless with no `canUseTool` callback, so an `ask` decision has no
 * one to answer it and is terminal — this frame is the only signal that the
 * denial happened at all (the call itself just renders as a generic failed tool
 * call). Best-effort advisory: `permission_denials` on the result frame is the
 * authoritative record. Mirrors the SDK's `SDKPermissionDeniedMessage`, but
 * declares only the fields read here — `tool_input` is deliberately omitted so
 * it cannot be logged.
 */
interface ClaudePermissionDeniedMessage {
    type: 'system';
    subtype: 'permission_denied';
    tool_name: string;
    tool_use_id: string;
    /** Discriminator from PermissionDecisionReason ('classifier' | 'asyncAgent' | 'mode' | 'rule'). */
    decision_reason_type?: string;
    /** Human-readable reason from the deciding component, when available. */
    decision_reason?: string;
    /** Rejection text returned to the model. Never logged — may echo prompt content. */
    message: string;
    session_id?: string;
}

/** Maps an SDK `system` message `subtype` to its concrete message shape. */
interface ClaudeSystemSubtypeMap {
    init: ClaudeSystemMessage & { subtype: 'init' };
    task_started: ClaudeTaskStartedMessage;
    task_updated: ClaudeTaskUpdatedMessage;
    task_notification: ClaudeTaskNotificationMessage;
    session_state_changed: ClaudeSessionStateChangedMessage;
    compact_boundary: ClaudeCompactBoundaryMessage;
    permission_denied: ClaudePermissionDeniedMessage;
    status: ClaudeSystemMessage & ClaudeStatusFrame & { subtype: 'status' };
}

/** Terminal task-update statuses that drain a tracked background task. */
const CLAUDE_TERMINAL_TASK_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed', 'killed']);

/** Active background task tracked for keep-alive + `onBackgroundTasksChanged`. */
interface ClaudeBackgroundTaskEntry {
    id: string;
    /** The tool call that launched it, when known: the same task is also named by this id. */
    toolUseId?: string;
    kind: 'agent' | 'shell';
    type?: string;
    description?: string;
}

type ClaudeSDKMessage = ClaudeAssistantMessage | ClaudeUserMessage | ClaudeResultMessage | ClaudeSystemMessage | ClaudeRateLimitEvent | ClaudeSessionStateChangedMessage | ClaudeTaskStartedMessage | ClaudeTaskNotificationMessage | ClaudeTaskUpdatedMessage | ClaudeCompactBoundaryMessage | ClaudePermissionDeniedMessage | Record<string, unknown>;
type ClaudePermissionMode = 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan' | 'dontAsk' | 'auto';

/**
 * Tools auto-approved in ask/read-only mode. Under `acceptEdits` the SDK only
 * auto-accepts file edits, so Bash, WebFetch and WebSearch would otherwise be
 * denied (no canUseTool callback, headless — no human to answer the prompt).
 * Full Bash is allowed because the <coc-read-only-mode> directive CoC prepends
 * to each ask-mode user turn already prevents editing git-tracked files; shell
 * execution (tests, grep, etc.) is
 * safe. WebFetch and WebSearch are read-only network access — they cannot touch
 * the filesystem or mutate the repo, so read-only mode has no reason to block
 * them. Entries are bare tool names: a rule without scope content matches every
 * use of that tool.
 */
const ASK_MODE_AUTO_APPROVED_TOOLS = ['Bash', 'WebFetch', 'WebSearch'] as const;

/**
 * MCP server config accepted by Claude Code's `query({ options: { mcpServers } })`.
 * Mirrors the published `McpStdioServerConfig | McpHttpServerConfig | McpSSEServerConfig`
 * union (the in-process SDK-server variant is not used here — CoC tools are
 * exposed through the stdio bridge so they round-trip raw JSON Schema).
 */
type ClaudeMcpServerConfig =
    | { type?: 'stdio'; command: string; args?: string[]; env?: Record<string, string>; alwaysLoad?: boolean }
    | { type: 'http'; url: string; headers?: Record<string, string>; alwaysLoad?: boolean; timeout?: number }
    | { type: 'sse'; url: string; headers?: Record<string, string> };

/**
 * Minimal shape of a Claude Code lifecycle hook callback. The return type is a
 * permissive object (e.g. `{ continue: false }` to end the turn). Mirrors the SDK's
 * `HookCallback` / `HookCallbackMatcher`.
 */
type ClaudeHookCallback = (input: unknown, toolUseId?: string, options?: unknown) => Promise<Record<string, unknown>>;
interface ClaudeHookCallbackMatcher {
    matcher?: string;
    hooks: ClaudeHookCallback[];
}

interface ClaudeQueryOptions {
    prompt: string | AsyncIterable<ClaudeStreamingUserMessage>;
    abortController?: AbortController;
    options?: {
        cwd?: string;
        /**
         * Called with the spawned `claude` CLI's PID (SDK runtime option; the
         * pinned SDK calls it from its local spawn). Used to end the CLI's
         * whole process tree on Stop.
         */
        onProcessSpawned?: (pid: number) => void;
        model?: string;
        /**
         * Reasoning-effort level guiding how much thinking Claude applies.
         * Mirrors the SDK's `EffortLevel`; the SDK silently downgrades a level
         * the selected model does not support. (`'max'` is accepted by the SDK
         * but not yet surfaced by CoC.)
         */
        effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
        /** Extra absolute directories Claude may access beyond `cwd`. */
        additionalDirectories?: string[];
        sandbox?: {
            enabled?: boolean;
            failIfUnavailable?: boolean;
            allowUnsandboxedCommands?: boolean;
            filesystem?: {
                allowWrite?: string[];
                denyWrite?: string[];
            };
        };
        /**
         * Unified system-prompt option (claude-agent-sdk >= 0.1). A plain
         * string fully replaces the system prompt; the preset object keeps
         * Claude Code's default prompt with CoC instructions appended.
         * Omitting the field runs with an empty system prompt.
         */
        systemPrompt?: string | string[] | { type: 'preset'; preset: 'claude_code'; append?: string };
        permissionMode?: ClaudePermissionMode;
        allowDangerouslySkipPermissions?: boolean;
        /** Tool names auto-allowed without a permission prompt (CoC bridge tools). */
        allowedTools?: string[];
        /** Built-in tool names the model is blocked from calling (e.g. native AskUserQuestion CoC supersedes). */
        disallowedTools?: string[];
        /** MCP servers to expose to the Claude Code session (CoC LLM-tool bridge + caller servers). */
        mcpServers?: Record<string, ClaudeMcpServerConfig>;
        /** Resume a persisted Claude Code transcript session. */
        resume?: string;
        /** Use a stable UUID for a newly-created Claude Code transcript session. */
        sessionId?: string;
        /**
         * Absolute path to the Claude Code native binary. Set in packaged
         * desktop builds so the SDK spawns the unpacked binary instead of its
         * own `require.resolve` result, which points inside `app.asar` and
         * fails to spawn (`ENOTDIR`).
         */
        pathToClaudeCodeExecutable?: string;
        /**
         * Lifecycle hooks keyed by event name. Chat turns register
         * `PostToolUse` ({@link stopAfterClaudeFollowUps}); compaction registers
         * `PostCompact` to capture the summary generated during a `/compact`
         * turn — see {@link ClaudeSDKService.compactSession}.
         */
        hooks?: Partial<Record<string, ClaudeHookCallbackMatcher[]>>;
        /** Emit `stream_event` frames (Messages API deltas) while the model writes. */
        includePartialMessages?: boolean;
        /**
         * Host permission prompt. Installed only by the dangerous-command guard
         * (see {@link ClaudeSDKService.buildAskModeCanUseTool}); without it the
         * SDK runs headless and auto-denies anything not in `allowedTools`.
         */
        canUseTool?: ClaudeCanUseTool;
        /**
         * Filesystem settings sources to load. `[]` skips user/project/local
         * settings (and their hooks) — used by the credential-refresh probe.
         */
        settingSources?: Array<'user' | 'project' | 'local'>;
        /** Local plugin folders for this session (`--plugin-dir`). */
        plugins?: Array<{ type: 'local'; path: string }>;
        /** Flag-level settings; outrank user, project and local settings. */
        settings?: Record<string, unknown>;
    };
}

/**
 * Subset of the SDK's `CanUseTool` this file uses. Resolving `null` leaves the
 * tool parked forever, so every path here returns an explicit allow or deny.
 */
type ClaudeCanUseTool = (
    toolName: string,
    input: Record<string, unknown>,
    options: { signal: AbortSignal; toolUseID: string },
) => Promise<
    | { behavior: 'allow'; updatedInput?: Record<string, unknown> }
    | { behavior: 'deny'; message: string }
>;

/**
 * Account information returned by the SDK's accountInfo() control method.
 * Available on the Query handle returned by the claude-agent-sdk query() function.
 */
export interface ClaudeAccountInfo {
    email?: string;
    organization?: string;
    subscriptionType?: string;
    tokenSource?: string;
    apiKeySource?: string;
    apiProvider?: string;
}

/**
 * The real SDK's query() return value extends AsyncGenerator with extra control
 * methods (accountInfo, interrupt, etc.).
 */
interface ClaudeQueryHandle extends AsyncIterable<ClaudeSDKMessage> {
    accountInfo?(): Promise<ClaudeAccountInfo>;
    supportedModels?(): Promise<Array<{ value?: string; displayName?: string; description?: string }>>;
    /**
     * Native slash commands the running CLI advertises. Used to gate `/compact`
     * capability detection (AC-04): a build too old to compact omits `compact`
     * from this list (or omits the method entirely).
     */
    supportedCommands?(): Promise<Array<{ name?: string; aliases?: string[] }>>;
    getContextUsage?(): Promise<ClaudeContextUsage>;
    return?(value?: unknown): Promise<{ done: true; value: unknown }>;
}

/**
 * A single chain entry as returned by the SDK's `getSessionMessages()`. Only the
 * fields the rewind path needs are modelled: the transcript is chronological, so
 * the anchor's position is enough to derive the fork point.
 */
interface ClaudeSessionMessage {
    type?: string;
    uuid?: string;
}

type ClaudeForkSessionFn = (
    sessionId: string,
    options?: { dir?: string; upToMessageId?: string; title?: string },
) => Promise<{ sessionId: string }>;

type ClaudeGetSessionMessagesFn = (
    sessionId: string,
    options?: { dir?: string; includeSystemMessages?: boolean },
) => Promise<ClaudeSessionMessage[]>;

interface ClaudeSDKModule {
    query?: (options: ClaudeQueryOptions) => ClaudeQueryHandle;
    forkSession?: ClaudeForkSessionFn;
    getSessionMessages?: ClaudeGetSessionMessagesFn;
    default?: {
        query?: (options: ClaudeQueryOptions) => ClaudeQueryHandle;
        forkSession?: ClaudeForkSessionFn;
        getSessionMessages?: ClaudeGetSessionMessagesFn;
    } | ((options: ClaudeQueryOptions) => ClaudeQueryHandle);
}

// ============================================================================
// Live (pinned) sessions
// ============================================================================

/**
 * A Claude `query()` kept open across turns for a pinned chat (a project
 * orchestrator: `keepWarm` + `pinWarm` + `warmKey`). Each later turn pushes its
 * user message into the same input gate and reads frames until that turn's
 * `result`, so the `claude` process never restarts between turns.
 *
 * Settings fixed when `query()` opens (model, effort, permissions, MCP servers,
 * tool names, system prompt, directories) form {@link fingerprint}; a turn whose
 * settings or session id differ closes the live session and opens a new one
 * with `resume`, so the conversation carries on. Errors, aborts, idle timeouts,
 * background tasks, rewinds and compaction also close it.
 */
/** Results of a turn whose reused live session had already ended; {@link ClaudeSDKService.sendMessage} retries them once. */
const LIVE_SESSION_LOST = new WeakSet<IInvocationResult>();
/** Results of turns whose stream ended before the CLI took the prompt. */
const PROMPT_NOT_TAKEN = new WeakSet<IInvocationResult>();

interface ClaudeLiveSession {
    readonly warmKey: string;
    readonly fingerprint: string;
    /** Provider session id after the last settled turn. */
    sessionId: string;
    readonly handle: ClaudeQueryHandle;
    readonly iterator: AsyncIterator<ClaudeSDKMessage>;
    readonly inputGate: ClaudeInputGate;
    /** Session-wide controller passed to `query()`; aborting it ends the process. */
    readonly abortController: AbortController;
    /** CoC tool bridge registration kept across turns; each turn swaps in its runtime. */
    readonly registration?: CocToolBridgeRegistration;
    /** `canUseTool` of the turn in flight (the session's callback delegates here). */
    canUseTool?: ClaudeCanUseTool;
    /** A turn is running on the session. */
    busy: boolean;
    /** Close at the end of the running turn instead of keeping it open. */
    retire: boolean;
    /** Recency stamp for the live-session cap (least recently used closes first). */
    lastUsedAt: number;
    /** PID of the session's `claude` CLI, once spawned. */
    cliPid?: number;
}

// ============================================================================
// Internal active-session record
// ============================================================================

interface ActiveClaudeSession {
    sessionId: string;
    abortController: AbortController;
    /** Pushes a message into the running turn; false once the turn can no longer take it. */
    steer?: (prompt: string, attachments?: Attachment[]) => boolean;
    /** Ends the background tasks of an idle turn and completes it; false when not idle. */
    stopBackgroundTasks?: () => Promise<boolean>;
}

/**
 * Controllable streaming-input source for a Claude `query()` turn.
 *
 * A plain string prompt (or a single-yield generator) tells the SDK the turn is
 * single-shot: it closes the session right after the first `result`, killing the
 * `claude-code` subprocess and any background jobs it owns. Instead we hand the
 * SDK an async-iterable that yields the initial user message(s) and then stays
 * open — the session (and its background work) stays alive until {@link close}
 * is called, at which point the SDK observes end-of-input and settles the turn.
 * While open, {@link push} streams more messages into the live session (steering).
 */
class ClaudeInputGate {
    private readonly pending: ClaudeStreamingUserMessage[];
    private wake: (() => void) | undefined;
    private closed = false;

    constructor(initialMessages: ClaudeStreamingUserMessage[]) {
        this.pending = [...initialMessages];
    }

    get isClosed(): boolean {
        return this.closed;
    }

    /** Signal end-of-input so the SDK settles the turn. Idempotent. */
    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.wake?.();
    }

    /** Queue a message for the live session. Returns false once closed. */
    push(message: ClaudeStreamingUserMessage): boolean {
        if (this.closed) return false;
        this.pending.push(message);
        this.wake?.();
        return true;
    }

    /** Async-iterable input: yields every queued message, then ends once {@link close} is called. */
    stream(): AsyncGenerator<ClaudeStreamingUserMessage> {
        const gate = this;
        return (async function* () {
            for (;;) {
                const next = gate.pending.shift();
                if (next) {
                    yield next;
                } else if (gate.closed) {
                    return;
                } else {
                    await new Promise<void>((resolve) => { gate.wake = resolve; });
                    gate.wake = undefined;
                }
            }
        })();
    }
}

interface ClaudeDiagnosticLogContext {
    requestedModel?: string;
    effectiveModel?: string;
    workingDirectory?: string;
    permissionMode?: ClaudePermissionMode;
    mcpServerNames: string[];
    mcpConfigured?: boolean;
    latestRateLimitInfo?: ClaudeRateLimitInfo | null;
}

type ClaudeResultFailureLogContext = ClaudeDiagnosticLogContext;

interface ClaudeExceptionLogContext extends ClaudeDiagnosticLogContext {
    sensitiveValues: string[];
}

// ============================================================================
// ClaudeSDKService
// ============================================================================

const CLAUDE_AGENT_SDK_PACKAGE = '@anthropic-ai/claude-agent-sdk';
const CLAUDE_MODEL_DISCOVERY_TIMEOUT_MS = 15_000;
/** One deadline covers native credential acquisition, usage HTTP and its retry. */
const CLAUDE_QUOTA_TIMEOUT_MS = 30_000;
/**
 * Wall-clock guard for the `getContextUsage()` control request. It is now issued
 * while the SDK subprocess is still alive (before the input gate closes), so it
 * normally resolves in well under a second; the guard only exists so a wedged or
 * lost control response can never stall turn settlement. 5s balances "never
 * stall" against tolerating a slow breakdown over a very large conversation.
 * Override with `COC_CLAUDE_CONTEXT_USAGE_TIMEOUT_MS` (primarily for tests).
 */
const CLAUDE_CONTEXT_USAGE_TIMEOUT_MS = 5_000;
/**
 * Wall-clock guard for the `supportedCommands()` capability probe at the top of
 * a `/compact` turn (AC-04). The spike measured ~550ms; 5s leaves generous
 * headroom while guaranteeing a wedged or lost control response degrades to
 * "compaction unsupported" instead of hanging the turn.
 */
const CLAUDE_SUPPORTED_COMMANDS_TIMEOUT_MS = 5_000;
/**
 * Wall-clock ceiling for holding the streaming-input channel open while waiting
 * for in-flight background tasks to drain (AC-04). It is armed ONLY once a turn
 * defers settle (a `result` arrives with background tasks still in flight), so a
 * normal turn — which closes the input at its first `result` — never arms it and
 * behaves exactly as before. A wedged task (e.g. `task_started` with no terminal
 * `task_notification`, or `sleep infinity`) cannot pin the turn past this cap.
 *
 * This bounds a *wedged* task only. A legitimate drain settles through
 * `settleIfReady` as soon as the last tracked task clears, so the cap should
 * never fire on healthy work. One hour is sized for a full-suite test sweep run
 * in the background while staying well under `StaleTaskDetector`'s ~8h05m
 * force-fail, which is the next net below it.
 */
const CLAUDE_BACKGROUND_DRAIN_TIMEOUT_MS = 60 * 60_000;
/**
 * Quiet window after the last tracked background task drains on a turn whose
 * only terminal signal so far is a `result` frame. A `result` is terminal for
 * its own turn, but the SDK re-invokes the model after a background task
 * reports, and that re-invocation arrives as new frames on the same session —
 * closing stdin the instant the task clears would drop it. So the drain arms
 * this short quiet window instead: any further frame cancels it, and only
 * genuine silence settles the turn. A terminal assistant (`end_turn`) frame is
 * final for the whole turn and still settles immediately, with no grace.
 */
const CLAUDE_POST_DRAIN_SETTLE_GRACE_MS = 30_000;

/**
 * Time a stopped `claude` CLI gets for its own shutdown (the SDK closes stdin,
 * then force-kills after ~2 s) before CoC ends what is left of its tree.
 */
const CLAUDE_CLI_EXIT_GRACE_MS = 2_500;
/**
 * Resolve the `getContextUsage()` guard timeout. Honors a positive numeric
 * `COC_CLAUDE_CONTEXT_USAGE_TIMEOUT_MS` override (used by tests to exercise the
 * timeout path deterministically) and otherwise falls back to the default.
 */
function resolveClaudeContextUsageTimeoutMs(): number {
    const raw = process.env.COC_CLAUDE_CONTEXT_USAGE_TIMEOUT_MS;
    if (raw !== undefined && raw.trim() !== '') {
        const parsed = Number(raw);
        if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    return CLAUDE_CONTEXT_USAGE_TIMEOUT_MS;
}
/**
 * Resolve the background-task drain cap ceiling. Honors a positive numeric
 * `COC_CLAUDE_BACKGROUND_DRAIN_TIMEOUT_MS` override — an escape hatch for
 * background work that legitimately outruns the default — and otherwise falls
 * back to {@link CLAUDE_BACKGROUND_DRAIN_TIMEOUT_MS}.
 */
function resolveClaudeBackgroundDrainCapMs(): number {
    const raw = process.env.COC_CLAUDE_BACKGROUND_DRAIN_TIMEOUT_MS;
    if (raw !== undefined && raw.trim() !== '') {
        const parsed = Number(raw);
        if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    return CLAUDE_BACKGROUND_DRAIN_TIMEOUT_MS;
}
/** Reasoning-effort levels CoC forwards to Claude Code's `effort` option. */
const CLAUDE_EFFORT_LEVELS: readonly ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh'];
const runtimeRequire = createRequire(__filename);

/**
 * Provider for the optional `@anthropic-ai/claude-agent-sdk` package.
 * Registered under the `'claude'` key in `SDKServiceRegistry`.
 *
 * Construction is cheap — no SDK is loaded until the first call to
 * `isAvailable()` or `sendMessage()`.
 */
export class ClaudeSDKService implements ISDKService {
    private availabilityCache: IAvailabilityResult | null = null;
    private queryFn: ((options: ClaudeQueryOptions) => ClaudeQueryHandle) | null = null;
    private forkSessionFn: ClaudeForkSessionFn | null = null;
    private getSessionMessagesFn: ClaudeGetSessionMessagesFn | null = null;
    private lastRateLimitInfo: ClaudeRateLimitInfo | null = null;
    private lastAccountInfo: ClaudeAccountInfo | null = null;
    private readonly quotaRequests = new Set<AbortController>();
    private disposed = false;

    /** sessionId → active session metadata (request/active-session state only) */
    private readonly sessions = new Map<string, ActiveClaudeSession>();
    /** warmKey → live `query()` kept open across turns (pinned chats only). */
    private readonly liveSessions = new Map<string, ClaudeLiveSession>();
    /** Cap on live sessions; shares `COC_PINNED_WARM_MAX` with warm clients. `0` disables. */
    private readonly maxLiveSessions = resolvePinnedWarmMax();
    private liveSeq = 0;

    // ── Availability ─────────────────────────────────────────────────────────

    public async isTransformAvailable(): Promise<IAvailabilityResult> { return this.isAvailable(); }

    public async isAvailable(): Promise<IAvailabilityResult> {
        if (this.disposed) return { available: false, error: 'ClaudeSDKService has been disposed' };
        if (this.availabilityCache) return this.availabilityCache;

        try {
            const mod = await dynamicImportModule<ClaudeSDKModule>(CLAUDE_AGENT_SDK_PACKAGE);
            const queryFn = this.resolveQueryFn(mod);
            if (!queryFn) {
                throw new Error(
                    `${CLAUDE_AGENT_SDK_PACKAGE} loaded but did not export a \`query\` function. ` +
                    'Ensure you have a compatible version installed:\n' +
                    `  npm install ${CLAUDE_AGENT_SDK_PACKAGE}`,
                );
            }
            this.queryFn = queryFn;
            this.forkSessionFn = this.resolveForkSessionFn(mod) ?? null;
            this.getSessionMessagesFn = this.resolveGetSessionMessagesFn(mod) ?? null;
            this.availabilityCache = { available: true };
        } catch (err) {
            const isNotInstalled = err instanceof Error && (
                err.message.includes('Cannot find module') ||
                err.message.includes('MODULE_NOT_FOUND')
            );
            if (isNotInstalled) {
                this.availabilityCache = {
                    available: false,
                    error:
                        'Claude Agent SDK not installed. To enable Claude, run:\n' +
                        `  npm install ${CLAUDE_AGENT_SDK_PACKAGE}\n` +
                        'Then authenticate with `claude` and restart CoC.',
                };
            } else {
                const msg = err instanceof Error ? err.message : String(err);
                this.availabilityCache = {
                    available: false,
                    error: `Claude Agent SDK failed to load: ${msg}\n` +
                        `Ensure ${CLAUDE_AGENT_SDK_PACKAGE} is installed and \`claude\` is authenticated.`,
                };
            }
        }
        return this.availabilityCache;
    }

    private resolveQueryFn(
        mod: ClaudeSDKModule,
    ): ((options: ClaudeQueryOptions) => ClaudeQueryHandle) | undefined {
        if (typeof mod.query === 'function') return mod.query;
        if (typeof mod.default === 'function') {
            return mod.default as unknown as (options: ClaudeQueryOptions) => ClaudeQueryHandle;
        }
        if (mod.default && typeof (mod.default as { query?: unknown }).query === 'function') {
            return (mod.default as { query: (options: ClaudeQueryOptions) => ClaudeQueryHandle }).query;
        }
        return undefined;
    }

    private resolveForkSessionFn(mod: ClaudeSDKModule): ClaudeForkSessionFn | undefined {
        if (typeof mod.forkSession === 'function') return mod.forkSession;
        if (mod.default && typeof mod.default !== 'function' && typeof mod.default.forkSession === 'function') {
            return mod.default.forkSession;
        }
        return undefined;
    }

    private resolveGetSessionMessagesFn(mod: ClaudeSDKModule): ClaudeGetSessionMessagesFn | undefined {
        if (typeof mod.getSessionMessages === 'function') return mod.getSessionMessages;
        if (
            mod.default &&
            typeof mod.default !== 'function' &&
            typeof mod.default.getSessionMessages === 'function'
        ) {
            return mod.default.getSessionMessages;
        }
        return undefined;
    }

    public clearAvailabilityCache(): void {
        this.availabilityCache = null;
        this.queryFn = null;
        this.forkSessionFn = null;
        this.getSessionMessagesFn = null;
        this.lastRateLimitInfo = null;
        this.lastAccountInfo = null;
    }

    // ── Model discovery ───────────────────────────────────────────────────────

    /**
     * Return available Claude models from Claude Code's stream protocol when possible.
     * Falls back to a curated baseline list if dynamic model discovery fails.
     */
    public async listModels(): Promise<IModelInfo[]> {
        if (this.disposed) throw new Error('ClaudeSDKService has been disposed');
        const avail = await this.isAvailable();
        if (!avail.available) throw new Error(avail.error ?? 'Claude Code SDK is not available');

        // Curated baseline used when CLI model discovery fails. Advertised
        // efforts mirror known model capabilities so effort-tier validation
        // still resolves; the Claude SDK silently downgrades an effort the
        // model turns out not to support. Haiku exposes no effort levels.
        const fallbackModels: IModelInfo[] = [
            { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', supportedReasoningEfforts: ['low', 'medium', 'high'] },
            { id: 'claude-opus-4-7', name: 'Claude Opus 4.7', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'] },
            { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'] },
            { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5' },
            { id: 'claude-provider-default', name: 'Claude Provider Default' },
        ];

        try {
            const cliModels = await this.listModelsViaClaudeCli();
            return cliModels && cliModels.length > 0 ? cliModels : fallbackModels;
        } catch {
            return fallbackModels;
        }
    }

    private async listModelsViaClaudeCli(): Promise<IModelInfo[] | null> {
        const cli = this.resolveClaudeCliCommand();
        return new Promise<IModelInfo[]>((resolve, reject) => {
            const child = spawn(cli.command, [
                ...cli.args,
                '--output-format',
                'stream-json',
                '--verbose',
                '--input-format',
                'stream-json',
                '--setting-sources=',
                '--tools',
                '',
            ], {
                stdio: ['pipe', 'pipe', 'ignore'],
                windowsHide: true,
            });

            if (!child.stdout || !child.stdin) {
                child.kill('SIGTERM');
                reject(new Error('Claude CLI did not expose stdio pipes'));
                return;
            }

            const rl = readline.createInterface({ input: child.stdout });
            let settled = false;

            const cleanup = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                rl.close();
                child.stdin?.destroy();
                child.kill('SIGTERM');
            };

            const fail = (err: Error) => {
                cleanup();
                reject(err);
            };

            const succeed = (models: IModelInfo[]) => {
                cleanup();
                resolve(models);
            };

            const timer = setTimeout(() => {
                fail(new Error('Claude model discovery timed out'));
            }, CLAUDE_MODEL_DISCOVERY_TIMEOUT_MS);

            child.on('error', fail);
            child.on('exit', () => {
                if (!settled) fail(new Error('Claude CLI exited before returning model metadata'));
            });

            rl.on('line', (line) => {
                let msg: unknown;
                try {
                    msg = JSON.parse(line);
                } catch {
                    return;
                }

                if (!this.isClaudeInitializeResponse(msg)) return;
                const models = this.mapClaudeCliModels(msg.response.response.models);
                if (!models) {
                    fail(new Error('Claude CLI initialize response did not include valid model metadata'));
                    return;
                }
                succeed(models);
            });

            try {
                child.stdin.write(JSON.stringify({
                    type: 'control_request',
                    request_id: 'init-1',
                    request: { subtype: 'initialize' },
                }) + '\n');
                child.stdin.end();
            } catch (err) {
                fail(err instanceof Error ? err : new Error(String(err)));
            }
        });
    }

    /**
     * Absolute path to the bundled Claude Code native binary, or `undefined`
     * when it can't be located (then callers fall back to PATH / the SDK's own
     * resolution). In a packaged desktop build `require.resolve` returns an
     * `app.asar` path that `fs.existsSync` accepts but `spawn` cannot execute
     * (`ENOTDIR`); {@link preferUnpackedPath} rewrites it to the real
     * `app.asar.unpacked` file. A no-op for a normal CLI install.
     */
    private resolveClaudeExecutablePath(): string | undefined {
        const binaryName = process.platform === 'win32' ? 'claude.exe' : 'claude';
        const nativePackageName = `${CLAUDE_AGENT_SDK_PACKAGE}-${process.platform}-${process.arch}`;
        try {
            const packageJsonPath = runtimeRequire.resolve(`${nativePackageName}/package.json`);
            const packageDir = path.dirname(packageJsonPath);
            for (const candidate of [
                path.join(packageDir, binaryName),
                path.join(packageDir, 'bin', binaryName),
            ]) {
                if (fs.existsSync(candidate)) {
                    return preferUnpackedPath(candidate);
                }
            }
        } catch {
            // Fall through — caller handles the undefined case.
        }
        return undefined;
    }

    private resolveClaudeCliCommand(): { command: string; args: string[] } {
        const executable = this.resolveClaudeExecutablePath();
        if (executable) {
            return { command: executable, args: [] };
        }
        // Fall back to PATH lookup.
        return { command: 'claude', args: [] };
    }

    private isClaudeInitializeResponse(msg: unknown): msg is {
        type: 'control_response';
        response: { response: { models: unknown } };
    } {
        if (typeof msg !== 'object' || msg === null) return false;
        const record = msg as Record<string, unknown>;
        if (record.type !== 'control_response') return false;
        const response = record.response;
        if (typeof response !== 'object' || response === null) return false;
        const responseRecord = response as Record<string, unknown>;
        // The Claude CLI nests `request_id` inside `response`; older builds placed
        // it at the top level. Accept the init-1 reply in either location.
        const requestId = record.request_id ?? responseRecord.request_id;
        if (requestId !== 'init-1') return false;
        const nested = responseRecord.response;
        return typeof nested === 'object' && nested !== null && 'models' in nested;
    }

    private mapClaudeCliModels(models: unknown): IModelInfo[] | null {
        if (!Array.isArray(models)) return null;
        const mapped = models
            .map(model => {
                if (typeof model !== 'object' || model === null) return null;
                const record = model as Record<string, unknown>;
                const value = typeof record.value === 'string' ? record.value.trim() : '';
                const displayName = typeof record.displayName === 'string' ? record.displayName.trim() : '';
                if (!value || !displayName) return null;
                const info: IModelInfo = { id: value, name: displayName };
                // The description names the underlying model family (e.g.
                // "Sonnet 4.6 · Best for everyday tasks" for the `default`
                // alias) — keep it so catalog alias matching can use it.
                const description = typeof record.description === 'string' ? record.description.trim() : '';
                if (description) info.description = description;
                const efforts = this.mapClaudeCliEffortLevels(record.supportedEffortLevels);
                if (efforts.length > 0) info.supportedReasoningEfforts = efforts;
                return info;
            })
            .filter((model): model is IModelInfo => model !== null);
        return mapped.length > 0 ? mapped : null;
    }

    /**
     * Map a Claude CLI model's `supportedEffortLevels` to the reasoning-effort
     * levels CoC surfaces. The CLI advertises `low`/`medium`/`high`/`xhigh`/`max`;
     * we keep only the levels in {@link CLAUDE_EFFORT_LEVELS} (CoC does not yet
     * surface `max`) and return them in canonical order. A missing/empty list
     * (e.g. Haiku) yields `[]` so no effort levels are advertised.
     */
    private mapClaudeCliEffortLevels(value: unknown): ReasoningEffort[] {
        if (!Array.isArray(value)) return [];
        return CLAUDE_EFFORT_LEVELS.filter(level => value.includes(level));
    }

    // ── Account quota from Claude rate-limit events or OAuth API ─────────────

    public async getAccountQuota(): Promise<IAccountQuotaResult> {
        if (this.disposed) throw new Error('ClaudeSDKService has been disposed');
        const avail = await this.isAvailable();
        if (!avail.available) throw new Error(avail.error ?? 'Claude Code SDK is not available');
        if (this.disposed) throw new Error('ClaudeSDKService has been disposed');
        const controller = new AbortController();
        this.quotaRequests.add(controller);
        try {
            const oauthQuota = await fetchClaudeOAuthQuota({ signal: controller.signal });
            if (controller.signal.aborted) return { quotaSnapshots: {} };
            if (Object.keys(oauthQuota.quotaSnapshots).length > 0) return oauthQuota;
            if (this.lastRateLimitInfo) return mapClaudeRateLimitInfoToQuota(this.lastRateLimitInfo);
            if (this.lastAccountInfo) return mapClaudeAccountInfoToQuota(this.lastAccountInfo);
            return { quotaSnapshots: {} };
        } finally {
            this.quotaRequests.delete(controller);
        }
    }

    // ── Message dispatch ──────────────────────────────────────────────────────

    public async sendMessage(options: SendMessageOptions): Promise<IInvocationResult> {
        let result = await this.sendTurn(options);
        // The live `claude` process for a pinned chat ended between turns (it
        // exited or crashed): run the turn again on a freshly opened session,
        // which resumes the conversation. Happens before any output streamed.
        if (LIVE_SESSION_LOST.has(result)) result = await this.sendTurn(options);
        // The CLI never took the prompt, so nothing ran and sending it again
        // cannot deliver it twice. Once only: a second miss stays an error.
        if (PROMPT_NOT_TAKEN.has(result) && !options.signal?.aborted) {
            getSDKLogger().warn(
                { provider: CLAUDE_PROVIDER, event: 'claude_prompt_not_taken_retry', sessionId: result.sessionId },
                'Claude ended the turn without taking the prompt; sending it once more',
            );
            result = await this.sendTurn(options);
        }
        return result;
    }

    private async sendTurn(options: SendMessageOptions): Promise<IInvocationResult> {
        if (this.disposed) return { success: false, error: 'ClaudeSDKService has been disposed' };

        if (options.signal?.aborted) {
            return { success: false, error: 'Request aborted', sessionId: options.sessionId };
        }

        const avail = await this.isAvailable();
        if (!avail.available) {
            return { success: false, error: avail.error };
        }

        const queryFn = this.queryFn!;
        const sessionId = options.sessionId ?? crypto.randomUUID();
        let currentSessionId = sessionId;
        const abortController = new AbortController();

        // Propagate caller's AbortSignal into our internal controller.
        let signalCleanup: (() => void) | undefined;
        if (options.signal) {
            const onAbort = () => abortController.abort();
            // The caller may abort while availability is checked above.
            if (options.signal.aborted) abortController.abort();
            options.signal.addEventListener('abort', onAbort);
            signalCleanup = () => options.signal!.removeEventListener('abort', onAbort);
        }

        const activeSession: ActiveClaudeSession = { sessionId, abortController };
        this.sessions.set(sessionId, activeSession);

        // Notify caller of session ID immediately so abort can be wired up.
        options.onSessionCreated?.(sessionId);

        const chunks: string[] = [];
        const answerFallback = createAnswerFallback();
        const toolCalls = new Map<string, ToolCall>();
        const startedToolCalls = new Set<string>();
        // Tool calls started but not yet answered by a `tool_result`. Drives
        // idle-timeout suppression: a tool blocked on a user widget emits
        // nothing while it waits.
        const activeToolCalls = new Set<string>();
        let tokenUsage: TokenUsage | undefined;
        let latestRateLimitInfo: ClaudeRateLimitInfo | null = null;

        const publishProviderSessionId = (providerSessionId: string | undefined) => {
            if (!providerSessionId || providerSessionId === currentSessionId) return;
            const active = this.sessions.get(currentSessionId);
            if (active) {
                this.sessions.delete(currentSessionId);
                active.sessionId = providerSessionId;
                this.sessions.set(providerSessionId, active);
            }
            currentSessionId = providerSessionId;
            options.onSessionCreated?.(providerSessionId);
        };

        // Releases the per-invocation CoC LLM-tool MCP bridge (no-op when no tools).
        let mcpCleanup: () => void = () => {};
        // Live session (pinned chat): the key this turn may keep open, the
        // session it runs on, and whether it settled on its `result`.
        let liveKey: string | undefined;
        let live: ClaudeLiveSession | undefined;
        let liveTurnSettled = false;

        // Background-task drain-cap timer (AC-04); cleared on settle/teardown.
        let drainCapTimer: ReturnType<typeof setTimeout> | undefined;
        const clearDrainCap = () => {
            if (drainCapTimer) {
                clearTimeout(drainCapTimer);
                drainCapTimer = undefined;
            }
        };
        // Post-drain quiet-window timer; any incoming frame cancels it.
        let postDrainSettleTimer: ReturnType<typeof setTimeout> | undefined;
        const clearPostDrainSettle = () => {
            if (postDrainSettleTimer) {
                clearTimeout(postDrainSettleTimer);
                postDrainSettleTimer = undefined;
            }
        };

        const model = this.normalizeClaudeModel(options.model);
        const permissionOptions = this.resolveClaudePermissionOptions(options.mode);
        let mcpServerNames = inferClaudeMcpServerNamesFromOptions(options);

        // Streaming-input gate that keeps the query() session alive past the
        // first `result` while SDK-native background work is still pending. The
        // `finally` closes it so a thrown/aborted turn never leaks the generator.
        let inputGate: ClaudeInputGate | undefined;
        // Mid-turn context-usage poll; replaced once the query handle exists and
        // always disposed in the `finally`, so no timer outlives the turn.
        let midTurnUsagePoll: MidTurnUsagePoller = { dispose: () => { /* not started yet */ } };
        const closeClaudeInput = () => inputGate?.close();
        abortController.signal.addEventListener('abort', closeClaudeInput);
        // The `claude` CLI's PID. Stop (any abort of this turn) ends the CLI's
        // whole process tree: background shells and their children otherwise
        // outlive it. The tree is captured at abort, while the CLI still runs.
        let cliPid: number | undefined;
        let treeCleanup: Promise<void> | undefined;
        // Set when the user ended an idle turn's background tasks: the turn
        // completes as a success even if the CLI exits hard while closing.
        let backgroundTasksStopped = false;
        // Durable rewind anchor for this turn (AC-04): the transcript uuid of
        // the user message that opened it. Persisted onto the user turn's
        // `sdkEventId` and later fed back to `rewindSession()`.
        let userMessageEventId: string | undefined;
        const onTurnAbort = () => {
            if (cliPid !== undefined && !treeCleanup) treeCleanup = this.endCliProcessTree(cliPid);
        };
        abortController.signal.addEventListener('abort', onTurnAbort);

        // Background tasks (background Bash, backgrounded subagents) tracked for
        // keep-alive settlement and the `onBackgroundTasksChanged` UI callback.
        const backgroundTasks = new Map<string, ClaudeBackgroundTaskEntry>();
        // True once the turn has its terminal signal and only background work
        // holds it open: the model is idle and can take a new message now.
        let agentIdle = false;
        const emitBackgroundTasksChanged = () => {
            if (!options.onBackgroundTasksChanged) return;
            const toSummary = (entry: ClaudeBackgroundTaskEntry) => ({
                id: entry.id,
                ...(entry.type ? { type: entry.type } : {}),
                ...(entry.description ? { description: entry.description } : {}),
            });
            const entries = Array.from(backgroundTasks.values());
            try {
                options.onBackgroundTasksChanged({
                    backgroundAgents: entries.filter(e => e.kind === 'agent').map(toSummary),
                    backgroundShells: entries.filter(e => e.kind === 'shell').map(toSummary),
                    backgroundTotalActive: backgroundTasks.size,
                    backgroundWaitingForDrain: backgroundTasks.size > 0,
                    agentIdle: agentIdle && backgroundTasks.size > 0,
                });
            } catch {
                // Observational only; never fail the turn on a renderer error.
            }
        };
        const registerBackgroundTask = (
            id: string | undefined,
            kind: ClaudeBackgroundTaskEntry['kind'],
            type?: string,
            description?: string,
            toolUseId?: string,
        ) => {
            if (!id) return;
            // One task is named twice: by its launching tool call (toolu_...) and by
            // its task id. Both frames describe the same entry.
            const names = [id, toolUseId].filter((n): n is string => !!n);
            const known = Array.from(backgroundTasks.values()).find(e => names.some(n => n === e.id || n === e.toolUseId));
            // Background work settles through drain/idle frames that span turns,
            // which a live session cannot attribute: finish this turn the classic
            // way and close the live session after it.
            if (live) live.retire = true;
            if (known) {
                const merged: ClaudeBackgroundTaskEntry = {
                    id: known.id === known.toolUseId || known.id === toolUseId ? id : known.id,
                    kind: known.kind === 'agent' || kind === 'agent' ? 'agent' : 'shell',
                    ...(toolUseId ?? known.toolUseId ? { toolUseId: toolUseId ?? known.toolUseId } : {}),
                    ...(type || known.type ? { type: type ?? known.type } : {}),
                    ...(description || known.description ? { description: description ?? known.description } : {}),
                };
                if (JSON.stringify(merged) === JSON.stringify(known) && merged.id === known.id) return;
                backgroundTasks.delete(known.id);
                backgroundTasks.set(merged.id, merged);
            } else {
                backgroundTasks.set(id, { id, kind, ...(toolUseId ? { toolUseId } : {}), ...(type ? { type } : {}), ...(description ? { description } : {}) });
            }
            emitBackgroundTasksChanged();
        };
        // Idle watchdog for the turn: aborts the controller when the stream goes
        // quiet for the whole window. The flag lets the settle paths report an
        // idle kill instead of a generic abort. The wall-clock budget stays with
        // the background-task drain cap, which owns `options.timeoutMs` here.
        const watchdog = new TurnEngine({
            idleTimeoutMs: options.idleTimeoutMs,
        }, {
            // A tool call still in flight (e.g. ask_user blocked on a user
            // widget) or pending background work means the session is quiet on
            // purpose — blocked, not idle. The wall-clock cap still applies.
            isIdleSuppressed: () => activeToolCalls.size > 0 || backgroundTasks.size > 0,
            onIdleSuppressed: elapsedMs => {
                getSDKLogger().debug(
                    {
                        provider: CLAUDE_PROVIDER,
                        event: 'claude_idle_timeout_suppressed',
                        elapsedMs,
                        activeToolCount: activeToolCalls.size,
                        backgroundTaskCount: backgroundTasks.size,
                    },
                    'Idle timeout suppressed — tool call(s)/background task(s) in flight; rescheduling',
                );
            },
            onIdleTimeout: elapsedMs => {
                getSDKLogger().error(
                    { provider: CLAUDE_PROVIDER, event: 'claude_idle_timeout', elapsedMs, sessionId: currentSessionId },
                    'Aborting Claude turn due to idle timeout',
                );
                abortController.abort();
            },
        });

        // The finished turn's result. Empty chunk signals end-of-stream; the
        // context-window snapshot was already captured at turn end (before the
        // input gate closed), while the subprocess could still answer.
        const completedResult = (): IInvocationResult => {
            options.onStreamingChunk?.('');
            return {
                success: true,
                response: chunks.join(''),
                sessionId: currentSessionId,
                ...(tokenUsage ? { tokenUsage } : {}),
                effectiveModel: model,
                ...(toolCalls.size > 0 ? { toolCalls: Array.from(toolCalls.values()) } : {}),
                ...(userMessageEventId ? { userMessageEventId } : {}),
            } as IInvocationResult;
        };

        const settleBackgroundTasks = (...ids: Array<string | undefined>) => {
            let changed = false;
            for (const id of ids) {
                if (!id) continue;
                for (const [key, entry] of backgroundTasks) {
                    if (key === id || entry.toolUseId === id) {
                        backgroundTasks.delete(key);
                        changed = true;
                    }
                }
            }
            if (changed) emitBackgroundTasksChanged();
        };

        try {
            options = await prepareWslImageOptions(options);
            const effort = this.normalizeClaudeEffort(options.reasoningEffort);
            const disallowedTools = resolveClaudeDisallowedTools(options);
            const systemPromptOptions = resolveClaudeSystemPromptOptions(options.systemMessage);
            const claudeExecutable = this.resolveClaudeExecutablePath();

            // Pinned chats reuse a live `query()` whose fixed settings match.
            liveKey = this.liveSessionKey(options);
            const liveFingerprint = liveKey ? JSON.stringify([
                model, effort, permissionOptions, systemPromptOptions, disallowedTools,
                options.mcpServers ?? null, (options.tools ?? []).map(tool => tool.name).sort(),
                options.workingDirectory ?? null, options.additionalDirectories ?? null,
                options.readOnlyDirectories ?? null, options.pluginDirectories ?? null,
                options.environmentVariables ?? null,
                options.dangerousCommandGuard?.enabled === true, claudeExecutable ?? null,
            ]) : '';
            if (liveKey) {
                const existing = this.liveSessions.get(liveKey);
                if (existing?.busy) {
                    liveKey = undefined; // a turn is already running on it: run this one cold
                } else if (existing && (existing.fingerprint !== liveFingerprint
                    || existing.sessionId !== options.sessionId || existing.inputGate.isClosed)) {
                    this.closeLiveSession(existing);
                } else if (existing) {
                    live = existing;
                    live.busy = true;
                    cliPid = live.cliPid;
                }
            }

            const { servers: mcpServers, allowedTools, cleanup, inventoryTools, runtime: toolRuntime, registration: toolRegistration } =
                await this.buildClaudeMcpServers(options, live?.registration);
            mcpServerNames = Object.keys(mcpServers).sort();
            // A live session owns the bridge registration (closing it unregisters
            // it); a turn on one only disposes its own runtime.
            mcpCleanup = () => {
                if (toolRegistration && live?.registration === toolRegistration) toolRuntime?.dispose();
                else cleanup();
            };
            const isAskMode = permissionOptions.permissionMode === 'acceptEdits';
            // With the guard on, `Bash` has to leave the allow list: an allow
            // rule short-circuits the permission engine, so a tool named there
            // never reaches `canUseTool` and could never be gated. Dropping it
            // routes every ask-mode shell call through the callback below, which
            // re-grants the benign ones. WebFetch/WebSearch stay allow-listed —
            // the guard screens shell only.
            const guardsAskModeShell = isAskMode && options.dangerousCommandGuard?.enabled === true;
            const askModeAllowed = isAskMode
                ? ASK_MODE_AUTO_APPROVED_TOOLS.filter(
                      tool => !(guardsAskModeShell && isScreenedShellTool(tool)),
                  )
                : [];
            const canUseTool = guardsAskModeShell
                ? this.buildAskModeCanUseTool(options)
                : undefined;
            const effectiveAllowedTools = [...allowedTools, ...askModeAllowed];
            const drainCapMs = this.resolveBackgroundDrainCapMs(options);
            // Arm the drain cap lazily — only when a `result` defers settle with
            // background work still tracked. A no-background turn never arms it.
            const armDrainCap = () => {
                if (drainCapTimer || drainCapMs <= 0) return;
                drainCapTimer = setTimeout(() => {
                    getSDKLogger().warn(
                        {
                            provider: CLAUDE_PROVIDER,
                            event: 'claude_background_drain_timeout',
                            drainCapMs,
                            backgroundTaskCount: backgroundTasks.size,
                        },
                        'Claude background-task drain exceeded the wall-clock cap; closing input and aborting',
                    );
                    closeClaudeInput();
                    abortController.abort();
                }, drainCapMs);
                drainCapTimer.unref?.();
            };

            // A live session's process ends with the session, not the turn: link
            // this turn's abort (Stop, idle timeout) to the session controller.
            const sessionAbort = live?.abortController ?? (liveKey ? new AbortController() : abortController);
            if (sessionAbort !== abortController) {
                if (abortController.signal.aborted) sessionAbort.abort();
                else abortController.signal.addEventListener('abort', () => sessionAbort.abort());
            }
            const liveCanUseTool: ClaudeCanUseTool | undefined = liveKey && canUseTool
                ? (toolName, input, callbackOptions) => {
                    const current = this.liveSessions.get(liveKey!)?.canUseTool ?? canUseTool;
                    return current(toolName, input, callbackOptions);
                }
                : canUseTool;
            const promptDelivery = new ClaudePromptDelivery(crypto.randomUUID());
            if (live) {
                inputGate = live.inputGate;
                live.canUseTool = canUseTool;
                for (const message of this.buildClaudeInitialMessages(options, promptDelivery.uuid)) inputGate.push(message);
            } else {
                inputGate = new ClaudeInputGate(this.buildClaudeInitialMessages(options, promptDelivery.uuid));
            }
            // In a packaged desktop build the SDK's own `require.resolve` of the
            // native binary yields an unspawnable `app.asar` path; pass the
            // unpacked path explicitly so sessions launch.
            const queryOptions: ClaudeQueryOptions = {
                prompt: inputGate.stream(),
                abortController: sessionAbort,
                options: {
                    onProcessSpawned: (pid: number) => {
                        cliPid = pid;
                        if (live) live.cliPid = pid;
                        if (abortController.signal.aborted) onTurnAbort();
                    },
                    ...(claudeExecutable ? { pathToClaudeCodeExecutable: claudeExecutable } : {}),
                    ...(options.workingDirectory ? { cwd: options.workingDirectory } : {}),
                    additionalDirectories: this.resolveAdditionalDirectories(options),
                    ...(options.readOnlyDirectories?.length ? {
                        sandbox: {
                            enabled: true,
                            failIfUnavailable: true,
                            allowUnsandboxedCommands: false,
                            filesystem: {
                                allowWrite: this.resolveWritableDirectories(options),
                                denyWrite: options.readOnlyDirectories,
                            },
                        },
                    } : {}),
                    ...(model ? { model } : {}),
                    ...(effort ? { effort } : {}),
                    ...systemPromptOptions,
                    ...(Object.keys(mcpServers).length > 0 ? { mcpServers } : {}),
                    ...(effectiveAllowedTools.length > 0 ? { allowedTools: effectiveAllowedTools } : {}),
                    ...(disallowedTools.length > 0 ? { disallowedTools } : {}),
                    ...(options.sessionId ? { resume: options.sessionId } : { sessionId }),
                    ...(liveCanUseTool ? { canUseTool: liveCanUseTool } : {}),
                    ...(options.pluginDirectories
                        ? buildClaudePluginQueryOptions(options.pluginDirectories, options.workingDirectory)
                        : {}),
                    ...(options.environmentVariables && Object.keys(options.environmentVariables).length > 0
                        ? { env: { ...process.env, ...options.environmentVariables } }
                        : {}),
                    // Stream reply text token by token (`stream_event` frames).
                    includePartialMessages: true,
                    hooks: { PostToolUse: [{ hooks: [stopAfterClaudeFollowUps] }] },
                    ...permissionOptions,
                },
            };

            const handle = live?.handle ?? queryFn(queryOptions);
            if (!live) handle.accountInfo?.().then(info => { this.lastAccountInfo = info; }).catch(() => {});
            if (!live && liveKey) {
                live = this.openLiveSession({
                    warmKey: liveKey,
                    fingerprint: liveFingerprint,
                    sessionId: currentSessionId,
                    handle,
                    iterator: handle[Symbol.asyncIterator](),
                    inputGate,
                    abortController: sessionAbort,
                    ...(toolRegistration ? { registration: toolRegistration } : {}),
                    ...(canUseTool ? { canUseTool } : {}),
                    busy: true,
                    retire: false,
                    lastUsedAt: 0,
                    ...(cliPid !== undefined ? { cliPid } : {}),
                });
            }
            const liveSession = live;
            // True while this turn runs on a live session that stays open after it.
            const liveTurn = () => !!liveSession && !liveSession.retire;

            // Capture the context-window snapshot at turn end while the SDK
            // subprocess is still alive, then close the input gate. Closing the
            // gate signals end-of-input and tears the subprocess down, which
            // rejects any in-flight control request — so a `getContextUsage()`
            // issued after the gate closes (or after the message loop ends)
            // races the teardown and yields no meter. Captured once per turn.
            let contextUsageCaptured = false;
            const captureContextUsageThenClose = async (): Promise<void> => {
                const gate = inputGate;
                if (!gate || gate.isClosed) return;
                // Stop polling before the authoritative read, so no mid-turn
                // value can land after the final one and no poll races teardown.
                midTurnUsagePoll.dispose();
                if (!contextUsageCaptured) {
                    contextUsageCaptured = true;
                    tokenUsage = addClaudeContextUsage(tokenUsage, await this.safeGetClaudeContextUsage(handle));
                }
                // A live session stays open: the turn just stops reading frames.
                if (liveTurn()) liveTurnSettled = true;
                else gate.close();
            };

            // Claude has no mid-turn usage event, so the meter is fed by polling
            // the same `getContextUsage()` control request the turn-end capture
            // uses — timeout-guarded and failure-swallowed inside
            // `safeGetClaudeContextUsage`. Only while the input gate is open:
            // closing it tears the subprocess down and rejects control requests.
            midTurnUsagePoll = createMidTurnUsagePoller({
                callback: options.onTokenUsage,
                isActive: () =>
                    !abortController.signal.aborted &&
                    !contextUsageCaptured &&
                    !!inputGate &&
                    !inputGate.isClosed,
                read: async (): Promise<MidTurnTokenUsage | undefined> =>
                    extractClaudeContextSnapshot(await this.safeGetClaudeContextUsage(handle)),
            });

            // "The turn has produced a terminal signal of some kind; only
            // pending background work is holding the gate open." Set by a
            // terminal assistant frame (`message.stop_reason: 'end_turn'`) and
            // by a `result` frame that deferred settle. The signal is held
            // rather than acted on immediately: the turn only settles once no
            // background task is still tracked, so an early terminal frame can
            // never cut off in-flight background work. Re-checked after each
            // background-task drain, so a terminal signal that arrived before
            // the final task notification still settles the turn instead of
            // leaving it hanging until the drain cap aborts it.
            let turnTerminalSignalSeen = false;
            // Narrower: an `end_turn` frame is final for the WHOLE turn, so it
            // settles the moment the last task drains. A `result` is final only
            // for its own turn — the SDK re-invokes after a background task
            // reports — so it settles through the quiet window instead.
            let terminalAssistantSeen = false;
            // Set once the turn starts to settle; no message may join after it.
            let settling = false;
            // Steering joins the running turn with priority 'next'. After a
            // terminal signal the model is idle: a turn held open only by
            // background work takes the message right away (it reopens the
            // turn), so it is not stuck behind shells that may run for hours.
            // A turn already settling (or with nothing holding it open) refuses
            // and the caller queues the message as its own turn.
            activeSession.steer = (prompt, attachments) => {
                if (settling || abortController.signal.aborted) return false;
                if (turnTerminalSignalSeen && backgroundTasks.size === 0) return false;
                // Images sent mid-turn go in as image blocks, like a new turn's.
                let content: ClaudeStreamingUserMessage['message']['content'];
                try {
                    content = this.buildClaudeUserContent(prompt, attachments, options.workingDirectory);
                } catch {
                    return false;
                }
                const pushed = !!inputGate?.push({
                    type: 'user',
                    message: { role: 'user', content },
                    parent_tool_use_id: null,
                    priority: 'next',
                });
                if (pushed && turnTerminalSignalSeen) {
                    turnTerminalSignalSeen = false;
                    terminalAssistantSeen = false;
                    agentIdle = false;
                    clearPostDrainSettle();
                    emitBackgroundTasksChanged();
                }
                return pushed;
            };
            const settleNow = async (): Promise<void> => {
                settling = true;
                agentIdle = false;
                clearDrainCap();
                clearPostDrainSettle();
                await captureContextUsageThenClose();
            };
            // "Stop tasks" on a finished reply: end the CLI's process tree (the
            // tasks) and complete the turn as a success instead of a Stop. The
            // tree is captured before the input closes, while the CLI runs.
            activeSession.stopBackgroundTasks = async () => {
                if (settling || abortController.signal.aborted || !agentIdle || backgroundTasks.size === 0) return false;
                backgroundTasksStopped = true;
                if (cliPid !== undefined && !treeCleanup) treeCleanup = this.endCliProcessTree(cliPid);
                backgroundTasks.clear();
                emitBackgroundTasksChanged();
                await settleNow();
                return true;
            };
            // The turn's own work is done; only background tasks keep it open.
            const markAgentIdle = () => {
                if (agentIdle || backgroundTasks.size === 0) return;
                agentIdle = true;
                emitBackgroundTasksChanged();
            };
            const armPostDrainSettle = () => {
                if (postDrainSettleTimer || CLAUDE_POST_DRAIN_SETTLE_GRACE_MS <= 0) return;
                postDrainSettleTimer = setTimeout(() => {
                    postDrainSettleTimer = undefined;
                    if (backgroundTasks.size > 0) return;
                    getSDKLogger().debug(
                        {
                            provider: CLAUDE_PROVIDER,
                            event: 'claude_post_drain_settle',
                            graceMs: CLAUDE_POST_DRAIN_SETTLE_GRACE_MS,
                        },
                        'Claude background tasks drained and the stream went quiet; closing input',
                    );
                    void settleNow();
                }, CLAUDE_POST_DRAIN_SETTLE_GRACE_MS);
                postDrainSettleTimer.unref?.();
            };
            const settleIfReady = async (): Promise<void> => {
                // A live turn settles on its `result` only, so no frame of this
                // turn is left for the next turn to read.
                if (liveTurn()) return;
                if (!turnTerminalSignalSeen || backgroundTasks.size > 0) return;
                if (terminalAssistantSeen) {
                    await settleNow();
                    return;
                }
                armPostDrainSettle();
            };

            const compactionTracker = createClaudeCompactionTracker(options.onCompaction);
            let inventoryCaptured = false;
            const captureInventory = async (frame?: Record<string, unknown>) => {
                if (inventoryCaptured || !options.onToolInventory || abortController.signal.aborted) return;
                inventoryCaptured = true;
                await options.onToolInventory(frame
                    ? captureClaudeToolInventory(frame, inventoryTools)
                    : unavailableToolInventory(CLAUDE_PROVIDER));
            };
            watchdog.start();

            // A live session's iterator outlives the turn: leaving the loop must
            // not call `return()` on it (that would end the session).
            const frames: AsyncIterable<ClaudeSDKMessage> = liveSession
                ? { [Symbol.asyncIterator]: () => ({
                    next: () => liveSession.iterator.next(),
                    return: async () => ({ done: true as const, value: undefined }),
                }) }
                : handle;
            const liveReused = !!liveSession && liveSession.handle === handle && liveSession.lastUsedAt > 0;
            const partialText = new ClaudePartialTextStream();
            for await (const msg of frames) {
                // Every provider frame counts as activity, whatever its type.
                watchdog.resetIdleTimer();
                promptDelivery.onFrame(msg);
                if (abortController.signal.aborted) break;
                // The stream is not quiet — a re-invocation (or anything else)
                // is still arriving, so restart the post-drain window.
                clearPostDrainSettle();
                publishProviderSessionId(this.extractSessionId(msg));
                if (this.isClaudeSystemSubtype(msg, 'init')) {
                    await captureInventory(msg);
                } else if (this.isAssistantMessage(msg) || this.isResultMessage(msg)) {
                    await captureInventory();
                }
                if (abortController.signal.aborted) break;
                if (this.isClaudeStreamEvent(msg)) {
                    // Token streaming (`includePartialMessages`): main-agent text
                    // deltas go out as they arrive; the finished message below
                    // then skips what was already sent.
                    if (!msg.parent_tool_use_id) {
                        const text = partialText.onStreamEvent(msg.event, chunks[chunks.length - 1]);
                        if (text) {
                            chunks.push(text);
                            options.onStreamingChunk?.(text);
                            if (text.trim()) answerFallback.onText();
                        }
                    }
                } else if (this.isAssistantMessage(msg)) {
                    const isMainAgent = !msg.parent_tool_use_id;
                    // Blocks of one message are one reply; only a new message
                    // (text after a tool call) starts a new paragraph.
                    let firstText = true;
                    for (const block of msg.message.content) {
                        if (this.isClaudeTextBlock(block)) {
                            const streamed = isMainAgent
                                ? partialText.consumeFinishedText(msg.message.id, block.text)
                                : { streamed: false as const };
                            if (streamed.streamed) {
                                firstText = false;
                                if (streamed.rest) {
                                    chunks.push(streamed.rest);
                                    options.onStreamingChunk?.(streamed.rest);
                                }
                                answerFallback.onText();
                                continue;
                            }
                            const text = firstText ? separateTextBlock(chunks[chunks.length - 1], block.text) : block.text;
                            firstText = false;
                            chunks.push(text);
                            options.onStreamingChunk?.(text);
                            if (isMainAgent) answerFallback.onText();
                        } else if (isMainAgent && isClaudeThinkingBlock(block)) {
                            answerFallback.onThinking(block.thinking);
                        } else if (this.isClaudeToolUseBlock(block)) {
                            const recovered = isMainAgent ? answerFallback.onToolUse(normalizeClaudeToolName(block.name)) : undefined;
                            if (recovered) {
                                const text = separateTextBlock(chunks[chunks.length - 1], recovered);
                                chunks.push(text);
                                options.onStreamingChunk?.(text);
                            }
                            this.handleClaudeToolUse(block, options, toolCalls, startedToolCalls, msg.parent_tool_use_id ?? undefined, activeToolCalls);
                            // A tool launched with run_in_background keeps the
                            // session alive until its task_notification settles.
                            if (isClaudeBackgroundToolUse(block)) {
                                const toolName = normalizeClaudeToolName(block.name ?? '');
                                registerBackgroundTask(block.id, toolName === 'task' ? 'agent' : 'shell', toolName, undefined, block.id);
                            }
                        }
                    }
                    // The final assistant message (`stop_reason: 'end_turn'`)
                    // settles the turn when no `result`/idle frame follows. Held
                    // behind settleIfReady so pending background work is not cut off.
                    if (this.isTerminalAssistantMessage(msg)) {
                        terminalAssistantSeen = true;
                        turnTerminalSignalSeen = true;
                        await settleIfReady();
                        if (!settling && !liveTurn()) markAgentIdle();
                    }
                } else if (this.isUserMessage(msg)) {
                    userMessageEventId = this.captureClaudeRewindAnchor(msg, userMessageEventId);
                    this.handleClaudeUserToolResults(msg, options, toolCalls, activeToolCalls);
                } else if (this.isResultMessage(msg)) {
                    if (msg.subtype !== 'success' || msg.is_error) {
                        this.logClaudeResultFailure(msg, {
                            requestedModel: options.model,
                            effectiveModel: model,
                            workingDirectory: options.workingDirectory,
                            permissionMode: permissionOptions.permissionMode,
                            mcpServerNames,
                            latestRateLimitInfo,
                        });
                        const errText = this.formatClaudeResultFailureError(msg);
                        return {
                            success: false,
                            error: errText,
                            sessionId: currentSessionId,
                            effectiveModel: model,
                        };
                    }
                    // Accumulate usage across every turn (turn 1 + each
                    // background re-invocation); addClaudeUsage sums in place.
                    tokenUsage = addClaudeUsage(tokenUsage, msg);
                    // If the result contains text not yet emitted, add it.
                    if (typeof msg.result === 'string' && msg.result && chunks.join('') === '') {
                        chunks.push(msg.result);
                        options.onStreamingChunk?.(msg.result);
                    }
                    // Fast path / common case: no background work pending, so close
                    // the input stream and let the SDK settle the turn immediately.
                    // When background work is pending, keep the gate open until the
                    // SDK reports idle, bounded by the drain cap.
                    if (backgroundTasks.size === 0) {
                        await settleNow();
                    } else {
                        // A `result` IS a terminal signal — the only thing still
                        // holding the gate open is the tracked background work,
                        // so record it and let the drain settle the turn.
                        turnTerminalSignalSeen = true;
                        armDrainCap();
                        markAgentIdle();
                    }
                } else if (this.isRateLimitEvent(msg)) {
                    getSDKLogger().debug(
                        '[ClaudeQuota] session rate_limit_event — status=%s type=%s utilization=%s',
                        msg.rate_limit_info.status,
                        msg.rate_limit_info.rateLimitType ?? '(none)',
                        msg.rate_limit_info.utilization ?? msg.rate_limit_info.surpassedThreshold ?? '(none)',
                    );
                    latestRateLimitInfo = msg.rate_limit_info;
                    this.lastRateLimitInfo = msg.rate_limit_info;
                } else if (this.isClaudeSystemSubtype(msg, 'task_started')) {
                    registerBackgroundTask(
                        msg.task_id,
                        msg.subagent_type ? 'agent' : 'shell',
                        msg.task_type ?? msg.subagent_type,
                        msg.description,
                        msg.tool_use_id,
                    );
                } else if (this.isClaudeSystemSubtype(msg, 'task_updated')) {
                    const status = msg.patch?.status;
                    if (status && CLAUDE_TERMINAL_TASK_STATUSES.has(status)) {
                        settleBackgroundTasks(msg.task_id);
                        // Draining the final task may release a terminal signal
                        // that arrived while the task was still running.
                        await settleIfReady();
                    } else if (msg.patch?.is_backgrounded === true) {
                        registerBackgroundTask(msg.task_id, 'shell');
                    }
                } else if (this.isClaudeSystemSubtype(msg, 'task_notification')) {
                    settleBackgroundTasks(msg.task_id, msg.tool_use_id);
                    // Draining the final task may release a terminal signal
                    // that arrived while the task was still running.
                    await settleIfReady();
                } else if (this.isClaudeSystemSubtype(msg, 'session_state_changed')) {
                    // Authoritative turn-over signal: the SDK's background drain
                    // loop has exited. Settle regardless of our local tracking.
                    // A live turn already settled on its `result`; a trailing
                    // idle frame from an earlier turn must not end this one.
                    if (msg.state === 'idle' && !liveTurn()) {
                        await settleNow();
                    }
                } else if (this.isClaudeSystemSubtype(msg, 'status')) {
                    compactionTracker.onStatus(msg);
                } else if (this.isClaudeSystemSubtype(msg, 'compact_boundary')) {
                    compactionTracker.onBoundary(msg);
                } else if (this.isClaudeSystemSubtype(msg, 'permission_denied')) {
                    // Purely observational — never fails or short-circuits the
                    // turn. Headless with no canUseTool callback, an `ask`
                    // decision is terminal and otherwise surfaces only as a
                    // generic failed tool call, so a gap in
                    // ASK_MODE_AUTO_APPROVED_TOOLS fails silently until a user
                    // reports it. This line makes the whole class greppable on
                    // first occurrence.
                    //
                    // The native AskUserQuestion is denied on purpose by
                    // resolveClaudeDisallowedTools whenever CoC's own `ask_user`
                    // tool is present, so its deny-rule denial is expected noise
                    // and logs at debug rather than warn.
                    //
                    // Neither `tool_input` nor the rejection `message` body is
                    // logged: both can carry prompt content.
                    const expectedDenial = msg.tool_name === NATIVE_ASK_USER_BUILT_IN_TOOL;
                    const denialFields = {
                        provider: CLAUDE_PROVIDER,
                        event: 'claude_tool_permission_denied',
                        toolName: msg.tool_name,
                        toolUseId: msg.tool_use_id,
                        permissionMode: permissionOptions.permissionMode,
                        decisionReasonType: msg.decision_reason_type,
                        decisionReason: msg.decision_reason,
                    };
                    const denialText = 'Claude auto-denied a tool call (headless, no canUseTool callback)';
                    if (expectedDenial) getSDKLogger().debug(denialFields, denialText);
                    else getSDKLogger().warn(denialFields, denialText);
                }
                if (liveTurnSettled) break;
            }

            // The reused process ended before answering (it exited between
            // turns): nothing reached the user yet, so the caller may retry.
            if (liveReused && !liveTurnSettled && !abortController.signal.aborted
                && chunks.length === 0 && startedToolCalls.size === 0) {
                const lost: IInvocationResult = { success: false, error: 'Claude live session ended', sessionId: currentSessionId };
                LIVE_SESSION_LOST.add(lost);
                return lost;
            }

            await captureInventory();

            // A timed-out turn settles as a failure rather than a partial
            // success: the loop above breaks on abort, so without this an idle
            // kill would be indistinguishable from a clean end-of-stream.
            if (watchdog.idleTimedOut) {
                return {
                    success: false,
                    error: idleTimeoutErrorMessage(options.idleTimeoutMs ?? 0),
                    sessionId: currentSessionId,
                    effectiveModel: model,
                };
            }

            // The stream ended before the CLI took the prompt (a resumed
            // session that exited, or a result from earlier work): nothing
            // answered it, so this is not a finished turn.
            if (!promptDelivery.accepted && !abortController.signal.aborted && !backgroundTasksStopped) {
                getSDKLogger().warn(
                    { provider: CLAUDE_PROVIDER, event: 'claude_prompt_not_taken', sessionId: currentSessionId, resumed: !!options.sessionId },
                    'Claude turn ended without taking the prompt',
                );
                const notTaken: IInvocationResult = {
                    success: false,
                    error: PROMPT_NOT_DELIVERED_REASON,
                    sessionId: currentSessionId,
                    effectiveModel: model,
                };
                PROMPT_NOT_TAKEN.add(notTaken);
                return notTaken;
            }

            return completedResult();
        } catch (err) {
            // Ending the background tasks may end the CLI hard (it is part of
            // the tree); the reply was already finished, so that is success.
            if (backgroundTasksStopped && !abortController.signal.aborted && !watchdog.idleTimedOut) return completedResult();
            this.logClaudeSDKException(err, {
                requestedModel: options.model,
                effectiveModel: model,
                workingDirectory: options.workingDirectory,
                permissionMode: permissionOptions.permissionMode,
                mcpServerNames,
                sensitiveValues: collectClaudeRequestSensitiveValues(options),
            });
            const message = watchdog.idleTimedOut
                ? idleTimeoutErrorMessage(options.idleTimeoutMs ?? 0)
                : err instanceof Error ? err.message : String(err);
            return { success: false, error: message, sessionId: currentSessionId, effectiveModel: model };
        } finally {
            watchdog.cleanup();
            clearDrainCap();
            clearPostDrainSettle();
            midTurnUsagePoll.dispose();
            // The turn is over (stopped, aborted or failed), so no task is still its own.
            if (backgroundTasks.size > 0) {
                backgroundTasks.clear();
                agentIdle = false;
                emitBackgroundTasksChanged();
            }
            abortController.signal.removeEventListener('abort', onTurnAbort);
            // Stop reports done only once this chat's processes are gone.
            if (treeCleanup) await treeCleanup;
            const keepLive = !!live && liveTurnSettled && !live.retire && !watchdog.idleTimedOut
                && !abortController.signal.aborted && !this.disposed;
            if (live && keepLive) {
                live.busy = false;
                live.sessionId = currentSessionId;
                live.lastUsedAt = ++this.liveSeq;
            } else {
                if (live) this.closeLiveSession(live);
                // Idempotent: unblocks the streaming-input generator if the turn
                // ended via abort/throw before a settle signal closed it.
                inputGate?.close();
            }
            signalCleanup?.();
            mcpCleanup();
            this.sessions.delete(currentSessionId);
            if (currentSessionId !== sessionId) this.sessions.delete(sessionId);
        }
    }

    private formatClaudeResultFailureError(msg: ClaudeResultMessage): string {
        if (typeof msg.result === 'string' && msg.result) return msg.result;
        if (typeof msg.subtype === 'string' && msg.subtype) return `Claude returned ${msg.subtype}`;
        return 'Claude returned an unsuccessful result';
    }

    private logClaudeResultFailure(
        msg: ClaudeResultMessage,
        context: ClaudeResultFailureLogContext,
    ): void {
        getSDKLogger().warn(
            buildClaudeResultFailureLogFields(msg, context),
            'Claude SDK result message reported failure',
        );
    }

    private logClaudeSDKException(err: unknown, context: ClaudeExceptionLogContext): void {
        getSDKLogger().error(
            buildClaudeExceptionLogFields(err, context),
            'Claude SDK sendMessage threw',
        );
    }

    /**
     * Build the initial streaming-input user message(s) for a turn.
     *
     * Always returns streaming `user` messages (never a bare string) so the turn
     * runs through {@link ClaudeInputGate}: the gate yields these, then keeps the
     * SDK session open for background-work resume until the turn settles. The
     * text-only case keeps a plain string content value; images use block content.
     */
    private buildClaudeInitialMessages(options: SendMessageOptions, uuid?: string): ClaudeStreamingUserMessage[] {
        return [{
            type: 'user',
            message: { role: 'user', content: this.buildClaudeUserContent(options.prompt ?? '', options.attachments, options.workingDirectory) },
            parent_tool_use_id: null,
            ...(uuid ? { uuid } : {}),
        }];
    }

    /**
     * User message content for `text` plus its image attachments: a plain
     * string when there are no images, image blocks otherwise. Shared by a
     * turn's first message and messages steered into a running turn.
     */
    private buildClaudeUserContent(
        text: string,
        attachments: readonly Attachment[] | undefined,
        workingDirectory: string | undefined,
    ): ClaudeStreamingUserMessage['message']['content'] {
        const images: ClaudeImageSource[] = [];
        for (const attachment of attachments ?? []) {
            if (attachment.type !== 'file') continue;
            const evaluation = evaluateClaudeImageFile(attachment.path);
            if (isSupportedCodexImagePath(attachment.path)
                && resolveWorkspaceExecutionContext(workingDirectory).kind === 'wsl'
                && !evaluation?.ok) {
                throw new Error('Cannot read WSL image attachment: send the image again');
            }
            if (!evaluation) continue;
            if (evaluation.ok) {
                images.push(evaluation.source);
            } else {
                this.logClaudeImageSkipped(attachment, evaluation.skip);
            }
        }

        return images.length === 0
            ? text
            : [
                ...(text ? [{ type: 'text' as const, text }] : []),
                ...images.map(image => ({
                    type: 'image' as const,
                    source: {
                        type: 'base64' as const,
                        media_type: image.media_type,
                        data: image.data,
                    },
                })),
            ];
    }

    /**
     * Resolve the wall-clock ceiling for holding the input gate open while
     * background tasks drain. Honors a smaller caller `timeoutMs` budget when
     * given, but never exceeds the ceiling from
     * {@link resolveClaudeBackgroundDrainCapMs}.
     */
    private resolveBackgroundDrainCapMs(options: SendMessageOptions): number {
        const ceiling = resolveClaudeBackgroundDrainCapMs();
        const requested = options.timeoutMs;
        if (typeof requested === 'number' && Number.isFinite(requested) && requested > 0) {
            return Math.min(requested, ceiling);
        }
        return ceiling;
    }

    /**
     * Record a sanitized diagnostic for a Claude image attachment that was not
     * forwarded as an image block. Only safe metadata is logged — reason, byte
     * size, applied limit, extension/media type, and the attachment display name
     * or basename — never base64 payloads, prompt/system-prompt text,
     * credentials, or transcript content (AC-04).
     */
    private logClaudeImageSkipped(attachment: Attachment, skip: ClaudeImageSkip): void {
        getSDKLogger().warn(
            {
                provider: CLAUDE_PROVIDER,
                event: 'claude_image_skipped',
                reason: skip.reason,
                limitBytes: skip.limit,
                ...(typeof skip.byteSize === 'number' ? { byteSize: skip.byteSize } : {}),
                extension: skip.extension,
                ...(skip.mediaType ? { mediaType: skip.mediaType } : {}),
                ...(skip.detectedFormat ? { detectedFormat: skip.detectedFormat } : {}),
                attachmentName: claudeAttachmentDisplayName(attachment),
            },
            'Claude image attachment skipped',
        );
    }

    /**
     * Build the `mcpServers` map for the Claude Code session.
     *
     * Combines any caller-provided `options.mcpServers` (normalized from forge's
     * MCP config shape to Claude Code's) with the CoC LLM-tool bridge: when the
     * caller supplies CoC tools, a per-invocation {@link CocToolRuntime} is
     * registered on the loopback {@link cocToolBridgeServer} and reached as a
     * Streamable HTTP MCP server (`alwaysLoad: true` so the tools are not
     * deferred behind tool search; a long `timeout` so blocking tools are not
     * cut off at Claude Code's 60 s default). The returned `cleanup` disposes the runtime and unregisters
     * the bridge route after the turn — no caching.
     */
    private async buildClaudeMcpServers(
        options: SendMessageOptions,
        liveRegistration?: CocToolBridgeRegistration,
    ): Promise<{
        servers: Record<string, ClaudeMcpServerConfig>;
        allowedTools: string[];
        cleanup: () => void;
        inventoryTools: RuntimeToolDescriptor[];
        runtime?: CocToolRuntime;
        registration?: CocToolBridgeRegistration;
    }> {
        const servers: Record<string, ClaudeMcpServerConfig> = {};

        if (options.mcpServers) {
            for (const [name, cfg] of Object.entries(options.mcpServers)) {
                const mapped = mapForgeMcpServerToClaude(cfg);
                if (mapped) servers[name] = mapped;
            }
        }

        const tools = options.tools;
        if (!tools || tools.length === 0) {
            return { servers, allowedTools: [], cleanup: () => {}, inventoryTools: [] };
        }

        const runtime = new CocToolRuntime(tools, { sessionId: options.sessionId });
        // A live session keeps its MCP URL + token; point it at this turn's runtime.
        if (liveRegistration) liveRegistration.replace(runtime);
        const registration = liveRegistration ?? await cocToolBridgeServer.register(runtime);
        servers[COC_LLM_TOOLS_MCP_SERVER_NAME] = {
            type: 'http',
            ...buildCocLlmToolsHttpMcpConfig(registration),
            alwaysLoad: true,
            timeout: COC_LLM_TOOLS_CALL_TIMEOUT_MS,
        };
        // Pre-approve CoC's own first-party tools so Claude Code does not prompt
        // for (or block) them — parity with Copilot, which runs the same bundle
        // without permission prompts. Each tool is allowed under its namespaced
        // MCP name (`mcp__<server>__<tool>`).
        const inventoryTools = runtime.listTools();
        const allowedTools = inventoryTools.map(
            tool => `mcp__${COC_LLM_TOOLS_MCP_SERVER_NAME}__${tool.name}`,
        );
        return {
            servers,
            allowedTools,
            inventoryTools,
            runtime,
            registration,
            cleanup: () => {
                registration.unregister();
                runtime.dispose();
            },
        };
    }

    // ── Live sessions (pinned chats) ──────────────────────────────────────────

    /** The live-session key for a turn, or undefined when it should run as a one-shot `query()`. */
    private liveSessionKey(options: SendMessageOptions): string | undefined {
        if (!options.keepWarm || !options.pinWarm || !options.warmKey || this.maxLiveSessions <= 0) return undefined;
        return options.warmKey;
    }

    /** Track a newly opened live session, closing the least recently used idle ones past the cap. */
    private openLiveSession(session: ClaudeLiveSession): ClaudeLiveSession {
        this.liveSessions.set(session.warmKey, session);
        const idle = [...this.liveSessions.values()]
            .filter(s => !s.busy)
            .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
        for (const victim of idle) {
            if (this.liveSessions.size <= this.maxLiveSessions) break;
            this.closeLiveSession(victim);
        }
        return session;
    }

    /**
     * End the `claude` CLI's process tree after Stop: capture it now (while the
     * CLI is alive, so its children can still be found), give the CLI its
     * graceful shutdown window, then signal whatever of the tree is left.
     * Never throws; only this CLI's descendants are touched.
     */
    protected async endCliProcessTree(pid: number): Promise<void> {
        try {
            const snapshot = await captureProcessTree(pid);
            if (snapshot.members.length === 0) return;
            await new Promise(resolve => setTimeout(resolve, CLAUDE_CLI_EXIT_GRACE_MS));
            const result = await terminateProcessTree(snapshot);
            if (result.signalled.length > 0 || result.survivors.length > 0) {
                getSDKLogger().info(
                    { provider: CLAUDE_PROVIDER, event: 'claude_process_tree_ended', rootPid: pid,
                        signalled: result.signalled.length, survivors: result.survivors.length },
                    'Ended leftover processes of a stopped Claude turn',
                );
            }
        } catch (err) {
            getSDKLogger().warn(
                { provider: CLAUDE_PROVIDER, event: 'claude_process_tree_end_failed', rootPid: pid,
                    error: err instanceof Error ? err.message : String(err) },
                'Could not end the process tree of a stopped Claude turn',
            );
        }
    }

    /** End a live session's `claude` process and release its tool bridge. Idempotent. */
    private closeLiveSession(session: ClaudeLiveSession): void {
        if (this.liveSessions.get(session.warmKey) === session) this.liveSessions.delete(session.warmKey);
        session.retire = true;
        session.inputGate.close();
        session.abortController.abort();
        session.registration?.unregister();
    }

    /** Close live sessions matching `match`; a busy one closes when its turn ends. */
    private retireLiveSessions(match: (session: ClaudeLiveSession) => boolean): void {
        for (const session of [...this.liveSessions.values()]) {
            if (!match(session)) continue;
            if (session.busy) session.retire = true;
            else this.closeLiveSession(session);
        }
    }

    /**
     * Close the live session kept for a pinned chat (e.g. when the chat is
     * deleted, archived or rewound). The next turn opens a fresh one with
     * `resume`. Best-effort; a key with no live session is a no-op.
     */
    public async evictWarm(options: PrewarmOptions): Promise<void> {
        if (!options.warmKey) return;
        this.retireLiveSessions(session => session.warmKey === options.warmKey);
    }

    /** Number of live sessions kept open (test/diagnostics helper). */
    public get liveSessionCount(): number {
        return this.liveSessions.size;
    }

    private extractSessionId(msg: ClaudeSDKMessage): string | undefined {
        if (typeof msg !== 'object' || msg === null) return undefined;
        const sessionId = (msg as Record<string, unknown>).session_id;
        return typeof sessionId === 'string' && sessionId.trim() ? sessionId : undefined;
    }

    private isClaudeStreamEvent(msg: ClaudeSDKMessage): msg is { type: 'stream_event'; event?: ClaudeStreamEvent; parent_tool_use_id?: string | null } {
        return typeof msg === 'object' && msg !== null && (msg as Record<string, unknown>).type === 'stream_event';
    }

    private isAssistantMessage(msg: ClaudeSDKMessage): msg is ClaudeAssistantMessage {
        return (
            typeof msg === 'object' &&
            msg !== null &&
            (msg as Record<string, unknown>).type === 'assistant' &&
            typeof (msg as ClaudeAssistantMessage).message === 'object' &&
            Array.isArray((msg as ClaudeAssistantMessage).message.content)
        );
    }

    /**
     * Narrow to the single successful terminal condition observed in the trace:
     * an `assistant` message whose nested `message.stop_reason` is `'end_turn'`
     * (the model finished its turn with a final answer). Every other stop
     * reason — `tool_use`, `max_tokens`, a refusal, etc. — is deliberately NOT
     * a terminal-success signal and must not settle the turn on its own.
     */
    private isTerminalAssistantMessage(msg: ClaudeSDKMessage): msg is ClaudeAssistantMessage {
        return this.isAssistantMessage(msg) && msg.message.stop_reason === 'end_turn';
    }

    private isClaudeTextBlock(block: ClaudeContentBlock): block is ClaudeTextBlock {
        return (
            typeof block === 'object' &&
            block !== null &&
            (block as Record<string, unknown>).type === 'text' &&
            typeof (block as Record<string, unknown>).text === 'string'
        );
    }

    private isClaudeToolUseBlock(block: ClaudeContentBlock): block is ClaudeToolUseBlock {
        return (
            typeof block === 'object' &&
            block !== null &&
            (block as Record<string, unknown>).type === 'tool_use' &&
            typeof (block as Record<string, unknown>).id === 'string' &&
            typeof (block as Record<string, unknown>).name === 'string'
        );
    }

    private isUserMessage(msg: ClaudeSDKMessage): msg is ClaudeUserMessage {
        return (
            typeof msg === 'object' &&
            msg !== null &&
            (msg as Record<string, unknown>).type === 'user'
        );
    }

    /**
     * Pick the transcript uuid that anchors a rewind of this turn (AC-04).
     *
     * The SDK emits `type:'user'` for far more than the prompt itself — every
     * tool result comes back on the same channel, and resumed sessions replay
     * earlier turns. Forking at one of those would keep the prompt the rewind is
     * meant to drop, so only the first non-replay, non-synthetic, non-tool-result
     * frame counts. Anything else (including a frame with no uuid) leaves the
     * turn without an anchor, i.e. simply not rewindable.
     */
    private captureClaudeRewindAnchor(msg: ClaudeUserMessage, current: string | undefined): string | undefined {
        if (current) return current;
        if (typeof msg.uuid !== 'string' || msg.uuid.length === 0) return current;
        if (msg.isReplay || msg.isSynthetic) return current;
        if (msg.parent_tool_use_id) return current;
        if (containsClaudeToolResultBlock(msg.message?.content)) return current;
        return msg.uuid;
    }

    private isResultMessage(msg: ClaudeSDKMessage): msg is ClaudeResultMessage {
        return (
            typeof msg === 'object' &&
            msg !== null &&
            (msg as Record<string, unknown>).type === 'result'
        );
    }

    private isRateLimitEvent(msg: ClaudeSDKMessage): msg is ClaudeRateLimitEvent {
        return (
            typeof msg === 'object' &&
            msg !== null &&
            (msg as Record<string, unknown>).type === 'rate_limit_event' &&
            typeof (msg as ClaudeRateLimitEvent).rate_limit_info === 'object' &&
            (msg as ClaudeRateLimitEvent).rate_limit_info !== null
        );
    }

    /** Narrow an SDK `system` message by its `subtype` discriminant. */
    private isClaudeSystemSubtype<K extends keyof ClaudeSystemSubtypeMap>(
        msg: ClaudeSDKMessage,
        subtype: K,
    ): msg is ClaudeSystemSubtypeMap[K] {
        return (
            typeof msg === 'object' &&
            msg !== null &&
            (msg as Record<string, unknown>).type === 'system' &&
            (msg as Record<string, unknown>).subtype === subtype
        );
    }

    private async safeGetClaudeContextUsage(handle: ClaudeQueryHandle): Promise<ClaudeContextUsage | undefined> {
        if (!handle.getContextUsage) return undefined;
        const timeoutMs = resolveClaudeContextUsageTimeoutMs();
        const TIMED_OUT = Symbol('claude-context-usage-timeout');
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const outcome = await Promise.race([
                handle.getContextUsage(),
                new Promise<typeof TIMED_OUT>((resolve) => {
                    timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs);
                    timer.unref?.();
                }),
            ]);
            if (outcome === TIMED_OUT) {
                getSDKLogger().warn(
                    { provider: CLAUDE_PROVIDER, event: 'claude_context_usage_timeout', timeoutMs },
                    'Claude getContextUsage timed out; context-window meter unavailable for this turn',
                );
                return undefined;
            }
            return outcome;
        } catch (err) {
            getSDKLogger().warn(
                {
                    provider: CLAUDE_PROVIDER,
                    event: 'claude_context_usage_error',
                    error: err instanceof Error ? err.message : String(err),
                },
                'Claude getContextUsage failed; context-window meter unavailable for this turn',
            );
            return undefined;
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    private handleClaudeToolUse(
        block: ClaudeToolUseBlock,
        options: SendMessageOptions,
        toolCalls: Map<string, ToolCall>,
        startedToolCalls: Set<string>,
        parentToolCallId?: string,
        activeToolCalls?: Set<string>,
    ): void {
        const id = block.id ?? crypto.randomUUID();
        const toolName = normalizeClaudeToolName(block.name ?? 'unknown_tool');
        const parameters = this.normalizeClaudeToolInput(toolName, block.input);

        if (!startedToolCalls.has(id)) {
            startedToolCalls.add(id);
            activeToolCalls?.add(id);
            const now = new Date();
            toolCalls.set(id, {
                id,
                name: toolName,
                status: 'running',
                startTime: now,
                args: parameters,
                ...(parentToolCallId ? { parentToolCallId } : {}),
            });
            this.emitToolEvent(options, {
                type: 'tool-start',
                toolCallId: id,
                toolName,
                parameters,
                ...(parentToolCallId ? { parentToolCallId } : {}),
            });
        }
    }

    private handleClaudeUserToolResults(
        msg: ClaudeUserMessage,
        options: SendMessageOptions,
        toolCalls: Map<string, ToolCall>,
        activeToolCalls?: Set<string>,
    ): void {
        const handledIds = new Set<string>();
        for (const block of this.getToolResultBlocks(msg)) {
            handledIds.add(block.tool_use_id);
            activeToolCalls?.delete(block.tool_use_id);
            this.handleClaudeToolResult(block.tool_use_id, block.content, !!block.is_error, options, toolCalls);
        }

        const fallbackId = typeof msg.parent_tool_use_id === 'string' && msg.parent_tool_use_id
            ? msg.parent_tool_use_id
            : undefined;
        if (fallbackId && !handledIds.has(fallbackId) && msg.tool_use_result !== undefined) {
            activeToolCalls?.delete(fallbackId);
            this.handleClaudeToolResult(fallbackId, msg.tool_use_result, false, options, toolCalls);
        }
    }

    private getToolResultBlocks(msg: ClaudeUserMessage): ClaudeToolResultBlock[] {
        const content = msg.message?.content;
        if (!Array.isArray(content)) return [];
        return content.filter((block): block is ClaudeToolResultBlock => (
            typeof block === 'object' &&
            block !== null &&
            (block as Record<string, unknown>).type === 'tool_result' &&
            typeof (block as Record<string, unknown>).tool_use_id === 'string'
        ));
    }

    private handleClaudeToolResult(
        toolCallId: string,
        content: unknown,
        isError: boolean,
        options: SendMessageOptions,
        toolCalls: Map<string, ToolCall>,
    ): void {
        const existing = toolCalls.get(toolCallId);
        const toolName = existing?.name ?? 'unknown_tool';
        const parentToolCallId = existing?.parentToolCallId;
        const result = this.stringifyClaudeToolResult(content);
        const resultMetadata = this.extractClaudeToolResultMetadata(toolName, content, result);
        const now = new Date();

        if (existing) {
            existing.status = isError ? 'failed' : 'completed';
            existing.endTime = now;
            if (resultMetadata.parameters) {
                existing.args = { ...existing.args, ...resultMetadata.parameters };
            }
            if (isError) {
                existing.error = result || 'Claude tool failed';
            } else {
                existing.result = result;
            }
        } else {
            toolCalls.set(toolCallId, {
                id: toolCallId,
                name: toolName,
                status: isError ? 'failed' : 'completed',
                startTime: now,
                endTime: now,
                args: resultMetadata.parameters ?? {},
                ...(isError ? { error: result || 'Claude tool failed' } : { result }),
            });
        }

        const completedParameters = toolCalls.get(toolCallId)?.args;
        this.emitToolEvent(options, isError
            ? {
                type: 'tool-failed',
                toolCallId,
                toolName,
                ...(parentToolCallId ? { parentToolCallId } : {}),
                error: result || 'Claude tool failed',
            }
            : {
                type: 'tool-complete',
                toolCallId,
                toolName,
                ...(parentToolCallId ? { parentToolCallId } : {}),
                ...(completedParameters ? { parameters: completedParameters } : {}),
                result,
            });
    }

    private normalizeClaudeToolInput(toolName: string, input: unknown): Record<string, unknown> {
        const parameters = (typeof input === 'object' && input !== null && !Array.isArray(input))
            ? { ...(input as Record<string, unknown>) }
            : {};

        if (toolName === 'task') {
            const agentType = typeof parameters.subagent_type === 'string'
                ? parameters.subagent_type
                : typeof parameters.agent_type === 'string'
                    ? parameters.agent_type
                    : 'claude';
            return {
                ...parameters,
                agent_type: agentType,
            };
        }

        if (toolName === 'read_agent') {
            if (typeof parameters.agent_id !== 'string' && typeof parameters.task_id === 'string') {
                parameters.agent_id = parameters.task_id;
            }
            if (typeof parameters.block === 'boolean' && parameters.wait == null) {
                parameters.wait = parameters.block;
            }
            if (typeof parameters.timeout === 'number') {
                parameters.timeout_ms = parameters.timeout;
                parameters.timeout = Math.ceil(parameters.timeout / 1000);
            }
        }

        return parameters;
    }

    private extractClaudeToolResultMetadata(
        toolName: string,
        content: unknown,
        result: string,
    ): { parameters?: Record<string, unknown> } {
        if (toolName === 'task') {
            const parameters: Record<string, unknown> = {};
            if (typeof content === 'object' && content !== null && !Array.isArray(content)) {
                const record = content as Record<string, unknown>;
                const agentId = typeof record.agentId === 'string' ? record.agentId : undefined;
                const agentType = typeof record.agentType === 'string' ? record.agentType : undefined;
                if (agentId) {
                    parameters.agent_id = agentId;
                    parameters.agent_ids = [agentId];
                }
                if (agentType) {
                    parameters.agent_type = agentType;
                }
                if (typeof record.status === 'string') {
                    parameters.agent_status = record.status;
                }
                if (typeof record.outputFile === 'string') {
                    parameters.output_file = record.outputFile;
                }
                if (typeof record.description === 'string') {
                    parameters.description = record.description;
                }
                if (typeof record.prompt === 'string') {
                    parameters.prompt = record.prompt;
                }
            }

            const textAgentId = this.extractClaudeAgentId(result);
            if (textAgentId && typeof parameters.agent_id !== 'string') {
                parameters.agent_id = textAgentId;
                parameters.agent_ids = [textAgentId];
            }

            return Object.keys(parameters).length > 0 ? { parameters } : {};
        }

        if (toolName === 'read_agent') {
            const parameters: Record<string, unknown> = {};
            if (typeof content === 'object' && content !== null && !Array.isArray(content)) {
                const record = content as Record<string, unknown>;
                const agentId = typeof record.agentId === 'string'
                    ? record.agentId
                    : typeof record.task_id === 'string'
                        ? record.task_id
                        : undefined;
                if (agentId) parameters.agent_id = agentId;
                if (typeof record.status === 'string') parameters.agent_status = record.status;
            }
            const textAgentId = this.extractClaudeAgentId(result);
            if (textAgentId && typeof parameters.agent_id !== 'string') {
                parameters.agent_id = textAgentId;
            }
            return Object.keys(parameters).length > 0 ? { parameters } : {};
        }

        return {};
    }

    private extractClaudeAgentId(text: string): string | undefined {
        const match = /\bagentId:\s*([A-Za-z0-9._:-]+)/.exec(text)
            ?? /\bagent_id:\s*([A-Za-z0-9._:-]+)/.exec(text);
        return match?.[1];
    }

    private stringifyClaudeToolResult(content: unknown): string {
        const withImages = serializeToolResultWithImages(content);
        if (withImages !== undefined) return withImages;
        if (content == null) return '';
        if (typeof content === 'string') return content;
        if (Array.isArray(content)) {
            return content
                .map(item => this.stringifyClaudeToolResult(item))
                .filter(text => text.length > 0)
                .join('\n');
        }
        if (typeof content === 'object') {
            const record = content as Record<string, unknown>;
            if (record.type === 'text' && typeof record.text === 'string') return record.text;
            if (Array.isArray(record.content)) {
                const parts = record.content
                    .map(item => this.stringifyClaudeToolResult(item))
                    .filter(text => text.length > 0);
                if (parts.length > 0) return parts.join('\n');
            }
            if (record.status === 'async_launched' && typeof record.agentId === 'string') {
                const description = typeof record.description === 'string' ? `: ${record.description}` : '';
                return `Agent started with agent_id: ${record.agentId}${description}`;
            }
            const stdout = typeof record.stdout === 'string' ? record.stdout : '';
            const stderr = typeof record.stderr === 'string' ? record.stderr : '';
            if (stdout || stderr) return [stdout, stderr].filter(Boolean).join('\n');
            if (typeof record.output === 'string') return record.output;
            if (typeof record.result === 'string') return record.result;
        }
        try {
            return JSON.stringify(content);
        } catch {
            return String(content);
        }
    }

    private emitToolEvent(options: SendMessageOptions, event: ToolEvent): void {
        try {
            options.onToolEvent?.(event);
        } catch {
            // Tool events are observational; never fail the Claude turn because
            // a caller-side renderer/cache handler threw.
        }
    }

    /**
     * Normalize model ID for Claude Code.
     *
     * CoC's shared model registry uses dotted marketing IDs such as
     * `claude-sonnet-4.6`, while Claude Code expects the CLI model form
     * `claude-sonnet-4-6`. Translate that narrow alias shape at the provider
     * boundary so stored process metadata and UI preferences can remain
     * provider-agnostic.
     */
    private normalizeClaudeModel(model: string | undefined): string | undefined {
        if (!model) return undefined;
        const trimmed = model.trim();
        if (!trimmed) return undefined;
        const normalized = trimmed.toLowerCase();
        if (normalized === 'claude-provider-default' || normalized === 'provider-default') {
            return undefined;
        }
        const dottedMarketingId = normalized.match(/^claude-(sonnet|opus|haiku)-(\d+)\.(\d+)$/);
        if (dottedMarketingId) {
            const [, family, major, minor] = dottedMarketingId;
            return `claude-${family}-${major}-${minor}`;
        }
        // Pass through short family aliases returned by Claude Code's supportedModels().
        // Claude Code also accepts context-suffixed aliases from settings
        // (for example, "opus[1m]").
        if (/^(opus|sonnet|haiku|fable)(\[[^\]]+\])?$/.test(normalized)) return trimmed;
        // Only pass through Claude model IDs; reject Copilot/Codex model IDs.
        if (normalized.startsWith('claude')) return trimmed;
        return undefined;
    }

    /**
     * Normalize a requested reasoning effort for Claude Code's `effort` option.
     *
     * CoC's {@link ReasoningEffort} (`low`/`medium`/`high`/`xhigh`) is a subset of
     * the SDK's `EffortLevel`, so recognized values pass straight through; the SDK
     * silently downgrades a level the selected model does not support. Unknown or
     * absent values (including `max`, which CoC does not yet surface) return
     * `undefined` so no `effort` is sent and Claude's adaptive thinking decides.
     */
    private normalizeClaudeEffort(effort: string | undefined): ReasoningEffort | undefined {
        if (!effort) return undefined;
        const normalized = effort.trim().toLowerCase();
        return (CLAUDE_EFFORT_LEVELS as readonly string[]).includes(normalized)
            ? (normalized as ReasoningEffort)
            : undefined;
    }

    /**
     * Builds the list of absolute directories Claude may access beyond its
     * working directory. Always includes `~/.coc` (CoC's data/skills dir) and
     * the system temp directory so out-of-repo skill files and temp artifacts
     * are readable, plus any caller-provided directories. Paths are resolved
     * to absolute form and de-duplicated (case-insensitively on Windows).
     */
    private resolveAdditionalDirectories(options: SendMessageOptions): string[] {
        const candidates = [
            ...(options.additionalDirectories ?? []),
            ...(options.readOnlyDirectories ?? []),
            path.join(os.homedir(), '.coc'),
            os.tmpdir(),
        ];

        const seen = new Set<string>();
        const result: string[] = [];
        for (const dir of candidates) {
            if (!dir) continue;
            const resolved = path.resolve(dir);
            const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
            if (seen.has(key)) continue;
            seen.add(key);
            result.push(resolved);
        }
        return result;
    }

    private resolveWritableDirectories(options: SendMessageOptions): string[] {
        const candidates = [
            ...(options.additionalDirectories ?? []),
            ...(options.workingDirectory ? [options.workingDirectory] : []),
            path.join(os.homedir(), '.coc'),
            os.tmpdir(),
        ];
        const seen = new Set<string>();
        return candidates.flatMap(candidate => {
            const resolved = path.resolve(candidate);
            const key = process.platform === 'win32' || process.platform === 'darwin'
                ? resolved.toLowerCase()
                : resolved;
            if (seen.has(key)) return [];
            seen.add(key);
            return [resolved];
        });
    }

    private resolveClaudePermissionOptions(
        mode: SendMessageOptions['mode'],
    ): Pick<NonNullable<ClaudeQueryOptions['options']>, 'permissionMode' | 'allowDangerouslySkipPermissions'> {
        if (mode === 'autopilot') {
            return {
                permissionMode: 'bypassPermissions',
                allowDangerouslySkipPermissions: true,
            };
        }
        return { permissionMode: 'acceptEdits' };
    }

    /**
     * The ask-mode permission callback, installed only while the
     * dangerous-command guard is enabled.
     *
     * Two responsibilities, and the second one is easy to overlook:
     *
     * 1. Screen shell calls. `Bash` is off the allow list whenever this
     *    callback exists, so every shell call lands here. A command no rule
     *    matches is allowed straight through — that is the behaviour ask mode
     *    has always had, just now expressed as a callback instead of an allow
     *    rule. A match waits on the host's approval prompt.
     * 2. Reproduce the headless auto-deny for everything else. Installing a
     *    callback at all takes the SDK out of headless mode, so any tool that
     *    would previously have been auto-denied (`ask` is terminal with no
     *    prompt surface) now reaches this function instead. Returning `null`
     *    would park it forever, so it is denied explicitly, which is the same
     *    outcome the turn had before the guard existed.
     */
    private buildAskModeCanUseTool(options: SendMessageOptions): ClaudeCanUseTool {
        const guard = options.dangerousCommandGuard;
        return async (toolName, input, callbackOptions) => {
            if (!isScreenedShellTool(toolName)) {
                return {
                    behavior: 'deny',
                    message:
                        `${toolName} is not permitted in ask mode. Ask the user to switch to ` +
                        'autopilot if this tool is required.',
                };
            }
            const result = await screenDangerousCommand(toolName, input, guard, {
                signal: callbackOptions.signal,
            });
            if (result.match) {
                getSDKLogger().info(
                    {
                        provider: CLAUDE_PROVIDER,
                        event: 'claude_dangerous_command_guard',
                        toolName,
                        toolUseId: callbackOptions.toolUseID,
                        ruleId: result.match.ruleId,
                        decision: result.decision,
                        allowed: result.allowed,
                    },
                    // The command text itself is never logged — it can carry secrets.
                    'Dangerous-command guard decided a shell tool call',
                );
            }
            if (result.allowed) return { behavior: 'allow' };
            return {
                behavior: 'deny',
                message: result.denialMessage ?? 'Blocked by the CoC dangerous-command guard.',
            };
        };
    }

    public async transform(
        input: string,
        options?: TransformOptions,
    ): Promise<TransformResult> {
        const result = await this.sendMessage({
            prompt: input,
            model: options?.model,
            workingDirectory: options?.cwd,
            timeoutMs: options?.timeoutMs,
            signal: options?.signal,
            loadDefaultMcpConfig: options?.loadDefaultMcpConfig ?? false,
            onPermissionRequest: options?.onPermissionRequest ?? denyAllPermissions,
        });
        if (!result.success) {
            return {
                success: false,
                text: '',
                error: result.error ?? 'Claude transform failed',
                effectiveModel: result.effectiveModel,
                tokenUsage: result.tokenUsage,
            };
        }
        return {
            success: true,
            text: result.response ?? '',
            effectiveModel: result.effectiveModel,
            tokenUsage: result.tokenUsage,
        };
    }

    // ── Session management ────────────────────────────────────────────────────

    public async forkSession(sessionId: string): Promise<string> {
        if (this.disposed) throw new Error('ClaudeSDKService has been disposed');
        const avail = await this.isAvailable();
        if (!avail.available) throw new Error(avail.error ?? 'Claude Code SDK is not available');
        if (!this.forkSessionFn) {
            throw new Error(
                'ClaudeSDKService cannot fork sessions because the installed ' +
                `${CLAUDE_AGENT_SDK_PACKAGE} package does not export forkSession.`,
            );
        }
        const result = await this.forkSessionFn(sessionId);
        return result.sessionId;
    }

    /**
     * Rewind a Claude session's chat history to an anchor user-message UUID.
     *
     * Claude has no in-place truncate the way Copilot does — its native rewind
     * primitive is `forkSession(sessionId, { upToMessageId })`, which copies the
     * transcript chain into a BRAND-NEW session up to (and including) the given
     * entry. So rewind here is a fork: the returned {@link RewindResult} carries
     * `newSessionId`, and the caller must swap that onto the process. The
     * original session is left untouched on disk.
     *
     * `upToMessageId` is inclusive, but rewind semantics are "drop this user
     * message and everything after it" — so we read the chain with
     * `getSessionMessages()`, locate the anchor, and fork at its PREDECESSOR.
     * That is also why the anchor must not be the first entry: there would be
     * nothing left to fork from.
     *
     * Chat-only by contract (AC-05): `Query.rewindFiles()` is deliberately never
     * called, so files, git state, and edits are untouched.
     *
     * Throws {@link RewindUnsupportedError} when the installed
     * `@anthropic-ai/claude-agent-sdk` build lacks either export — the same
     * defensive capability check used for `forkSession` and compaction.
     */
    public async rewindSession(sessionId: string, eventId: string): Promise<RewindResult> {
        if (this.disposed) throw new Error('ClaudeSDKService has been disposed');
        // A live process holds the old transcript in memory; never reuse it after a rewind.
        this.retireLiveSessions(session => session.sessionId === sessionId);
        const avail = await this.isAvailable();
        if (!avail.available) throw new Error(avail.error ?? 'Claude Code SDK is not available');
        if (!this.forkSessionFn || !this.getSessionMessagesFn) {
            throw new RewindUnsupportedError(
                CLAUDE_PROVIDER,
                `Rewind is not supported: the installed ${CLAUDE_AGENT_SDK_PACKAGE} package does not ` +
                'export both forkSession and getSessionMessages.',
            );
        }

        const messages = await this.getSessionMessagesFn(sessionId);
        const anchorIndex = messages.findIndex((m) => m?.uuid === eventId);
        if (anchorIndex < 0) {
            throw new Error(
                `Claude session '${sessionId}' has no transcript entry '${eventId}' to rewind to.`,
            );
        }
        if (anchorIndex === 0) {
            throw new Error(
                `Cannot rewind Claude session '${sessionId}' to its first transcript entry — ` +
                'the fork would have no history to branch from.',
            );
        }

        const forkPoint = messages[anchorIndex - 1]?.uuid;
        if (!forkPoint) {
            throw new Error(
                `Claude session '${sessionId}' transcript entry before '${eventId}' has no uuid to fork at.`,
            );
        }

        const forked = await this.forkSessionFn(sessionId, { upToMessageId: forkPoint });
        return {
            eventsRemoved: messages.length - anchorIndex,
            upToEventId: eventId,
            newSessionId: forked.sessionId,
        };
    }

    /**
     * Compact a session via Claude Code's native `/compact` slash command.
     *
     * Unlike Copilot (which has a synchronous `rpc.history.compact()` RPC), the
     * Claude `Query` handle exposes no `compact()` control method — compaction is
     * driven by issuing `/compact` as a resumed streaming turn and reading the
     * emitted `compact_boundary` (AC-01). The user's free text becomes the slash
     * command's argument (AC-03). We register a `PostCompact` hook to capture the
     * generated summary (AC-02).
     *
     * A manual `compact_boundary` means the compaction ran: we map
     * `pre_tokens - post_tokens` to `tokensRemoved` and return `success: true`.
     * A "too few messages" no-op (no boundary) returns `success: false` WITHOUT
     * throwing — compaction is still supported, it just did nothing. Only a build
     * whose CLI does not advertise `/compact` throws {@link CompactUnsupportedError}
     * (AC-04), so the backend returns 422 and the UI shows the "unsupported" path.
     */
    public async compactSession(sessionId: string, customInstructions?: string): Promise<CompactResult> {
        if (this.disposed) throw new Error('ClaudeSDKService has been disposed');
        // Compaction runs its own resumed `query()`; a live process on the same
        // session would keep the uncompacted history, so close it first.
        this.retireLiveSessions(session => session.sessionId === sessionId);
        const avail = await this.isAvailable();
        if (!avail.available) throw new Error(avail.error ?? 'Claude Code SDK is not available');
        const queryFn = this.queryFn!;

        // AC-03: forward the user's free text as the slash command's argument; a
        // blank/omitted instruction issues a bare `/compact`.
        const instructions = customInstructions?.trim();
        const prompt = instructions ? `/compact ${instructions}` : '/compact';

        // Keep the query alive past the boundary via a streaming-input gate so the
        // native slash command runs as a proper turn. A bare string prompt would
        // tell the SDK the turn is single-shot and tear the session down before
        // the boundary is read.
        const inputGate = new ClaudeInputGate([{
            type: 'user',
            message: { role: 'user', content: prompt },
            parent_tool_use_id: null,
        }]);
        const abortController = new AbortController();

        // AC-02: the PostCompact hook delivers the clean generated summary — the
        // primary `summaryContent` source (the post-boundary user message carries
        // a "This session is being continued…" preamble and is noisier).
        let compactSummary: string | undefined;
        const hooks: NonNullable<ClaudeQueryOptions['options']>['hooks'] = {
            PostCompact: [{
                hooks: [async (input: unknown): Promise<Record<string, unknown>> => {
                    const summary = (input as { compact_summary?: unknown } | null)?.compact_summary;
                    if (typeof summary === 'string' && summary.trim()) compactSummary = summary;
                    return {};
                }],
            }],
        };

        // In a packaged desktop build the SDK's own `require.resolve` of the
        // native binary yields an unspawnable `app.asar` path; pass the unpacked
        // path explicitly (mirrors the send path).
        const claudeExecutable = this.resolveClaudeExecutablePath();
        const handle = queryFn({
            prompt: inputGate.stream(),
            abortController,
            options: {
                ...(claudeExecutable ? { pathToClaudeCodeExecutable: claudeExecutable } : {}),
                resume: sessionId,
                hooks,
            },
        });

        try {
            // AC-04: gate on the native `/compact` command being advertised.
            // Awaited before draining the stream (verified deadlock-free, ~550ms).
            await this.assertClaudeCompactSupported(handle);

            let boundary: ClaudeCompactBoundaryMessage['compact_metadata'] | undefined;
            // AC-02 fallback: the first user message after the boundary carries
            // the summary continuation ("This session is being continued…").
            // Used only if the PostCompact hook did not deliver a summary.
            let fallbackSummary: string | undefined;
            for await (const msg of handle) {
                if (abortController.signal.aborted) break;
                if (this.isClaudeSystemSubtype(msg, 'compact_boundary')) {
                    boundary = msg.compact_metadata;
                } else if (boundary && fallbackSummary === undefined && isClaudeUserMessage(msg)) {
                    const text = extractClaudeUserMessageText(msg);
                    if (text) fallbackSummary = text;
                } else if (this.isResultMessage(msg)) {
                    // Terminal signal for both the success and the no-op/failed
                    // streams (the boundary, when present, arrives before it).
                    break;
                }
            }

            // AC-02: a manual boundary means the compaction actually ran.
            if (boundary && boundary.trigger === 'manual') {
                const pre = boundary.pre_tokens ?? 0;
                const post = boundary.post_tokens ?? 0;
                const summaryContent = compactSummary ?? fallbackSummary;
                // Post-compaction usage snapshot. The probe must be issued while
                // the input gate is still open — `finally` closes it, which tears
                // the subprocess down and rejects in-flight control requests. The
                // boundary's own `post_tokens` is the fallback for handles that
                // expose no `getContextUsage` (or when the probe times out).
                const contextUsage = extractClaudeContextSnapshot(await this.safeGetClaudeContextUsage(handle))
                    ?? (post > 0 ? { currentTokens: post } : undefined);
                return {
                    success: true,
                    tokensRemoved: Math.max(0, pre - post),
                    // Not derivable from the resume stream: history is not fully
                    // replayed and the metadata reports only the KEPT count, so an
                    // exact diff is impossible — fall back to 0 while keeping
                    // tokensRemoved accurate (AC-02 [assumption]).
                    messagesRemoved: 0,
                    ...(summaryContent ? { summaryContent } : {}),
                    ...(contextUsage ? { contextUsage } : {}),
                };
            }

            // Compaction IS supported but was a no-op (e.g. "Not enough messages
            // to compact."). Report failure without throwing — only the
            // capability-absent path throws CompactUnsupportedError (AC-04).
            return { success: false, tokensRemoved: 0, messagesRemoved: 0 };
        } finally {
            inputGate.close();
            abortController.abort();
        }
    }

    /**
     * AC-04 capability gate. Throws {@link CompactUnsupportedError} when the
     * running CLI cannot enumerate its commands or does not advertise a native
     * `/compact` — i.e. a build too old to compact. A lost/timed-out probe is
     * treated as "unsupported" rather than hanging the turn.
     */
    private async assertClaudeCompactSupported(handle: ClaudeQueryHandle): Promise<void> {
        const commands = await this.safeGetClaudeSupportedCommands(handle);
        const supported = !!commands && commands.some(
            (c) => c?.name === 'compact' || (Array.isArray(c?.aliases) && c.aliases.includes('compact')),
        );
        if (!supported) throw new CompactUnsupportedError(CLAUDE_PROVIDER);
    }

    /**
     * Timeout-guarded `supportedCommands()` probe. Returns `undefined` when the
     * method is absent, times out, or rejects — the caller maps that to "compaction
     * unsupported". Mirrors {@link safeGetClaudeContextUsage}'s teardown-safe shape.
     */
    private async safeGetClaudeSupportedCommands(
        handle: ClaudeQueryHandle,
    ): Promise<Array<{ name?: string; aliases?: string[] }> | undefined> {
        if (typeof handle.supportedCommands !== 'function') return undefined;
        const TIMED_OUT = Symbol('claude-supported-commands-timeout');
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const outcome = await Promise.race([
                handle.supportedCommands(),
                new Promise<typeof TIMED_OUT>((resolve) => {
                    timer = setTimeout(() => resolve(TIMED_OUT), CLAUDE_SUPPORTED_COMMANDS_TIMEOUT_MS);
                    timer.unref?.();
                }),
            ]);
            if (outcome === TIMED_OUT) {
                getSDKLogger().warn(
                    { provider: CLAUDE_PROVIDER, event: 'claude_supported_commands_timeout', timeoutMs: CLAUDE_SUPPORTED_COMMANDS_TIMEOUT_MS },
                    'Claude supportedCommands() timed out; treating compaction as unsupported',
                );
                return undefined;
            }
            return outcome;
        } catch (err) {
            getSDKLogger().warn(
                {
                    provider: CLAUDE_PROVIDER,
                    event: 'claude_supported_commands_error',
                    error: err instanceof Error ? err.message : String(err),
                },
                'Claude supportedCommands() failed; treating compaction as unsupported',
            );
            return undefined;
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    public async abortSession(sessionId: string): Promise<boolean> {
        const session = this.sessions.get(sessionId);
        if (!session) return false;
        session.abortController.abort();
        this.sessions.delete(sessionId);
        return true;
    }

    public async softAbortSession(sessionId: string): Promise<boolean> {
        // Claude Code SDK does not distinguish soft from hard abort.
        return this.abortSession(sessionId);
    }

    public async steerSession(sessionId: string, prompt: string, attachments?: Attachment[]): Promise<boolean> {
        return this.sessions.get(sessionId)?.steer?.(prompt, attachments) ?? false;
    }

    public async stopBackgroundTasks(sessionId: string): Promise<boolean> {
        return await this.sessions.get(sessionId)?.stopBackgroundTasks?.() ?? false;
    }

    public hasActiveSession(sessionId: string): boolean {
        return this.sessions.has(sessionId);
    }

    public getActiveSessionCount(): number {
        return this.sessions.size;
    }

    // ── Lifecycle ─────────────────────────────────────────────────────────────

    public async cleanup(): Promise<void> {
        for (const controller of this.quotaRequests) controller.abort();
        this.quotaRequests.clear();
        for (const [, session] of this.sessions) {
            session.abortController.abort();
        }
        this.sessions.clear();
        for (const session of [...this.liveSessions.values()]) this.closeLiveSession(session);
        this.availabilityCache = null;
        this.queryFn = null;
        this.forkSessionFn = null;
        this.getSessionMessagesFn = null;
        this.lastRateLimitInfo = null;
        this.lastAccountInfo = null;
    }

    public dispose(): void {
        this.disposed = true;
        this.cleanup().catch(() => {});
    }
}

// ============================================================================
// Registration helper
// ============================================================================

/**
 * Register a new `ClaudeSDKService` instance under `'claude'` in the module-
 * level `sdkServiceRegistry`. Call this once during server startup, regardless
 * of whether `claude.enabled` is true — live config gates actual usage.
 */
export function registerClaudeSDKService(): ClaudeSDKService {
    const svc = new ClaudeSDKService();
    sdkServiceRegistry.register(CLAUDE_PROVIDER, svc);
    return svc;
}

/** True when a user message's content carries any `tool_result` block. */
function containsClaudeToolResultBlock(content: unknown): boolean {
    if (!Array.isArray(content)) return false;
    return content.some(
        (block) =>
            typeof block === 'object' &&
            block !== null &&
            (block as Record<string, unknown>).type === 'tool_result',
    );
}

/** True for an SDK `type: 'user'` message (used by the compaction summary fallback). */
function isClaudeUserMessage(msg: ClaudeSDKMessage): msg is ClaudeUserMessage {
    return typeof msg === 'object' && msg !== null && (msg as Record<string, unknown>).type === 'user';
}

/**
 * Best-effort text of a user message's content, handling both the plain-string
 * shape and a block array (joining `text` blocks). Returns an empty string when
 * no text is present. Used only as the AC-02 summary fallback.
 */
function extractClaudeUserMessageText(msg: ClaudeUserMessage): string {
    const content = msg.message?.content;
    if (typeof content === 'string') return content.trim();
    if (Array.isArray(content)) {
        return content
            .map((block) => {
                if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text') {
                    const text = (block as { text?: unknown }).text;
                    return typeof text === 'string' ? text : '';
                }
                return '';
            })
            .join('')
            .trim();
    }
    return '';
}

/**
 * Strip the `mcp__<server>__` prefix Claude Code prepends to MCP tool names so
 * CoC's bridged tools (e.g. `mcp__coc_llm_tools__ask_user`) surface to
 * `onToolEvent`, tool-call capture, and the process timeline as their bare names
 * (`ask_user`) — matching how Copilot and Codex report the same tools.
 */
function normalizeBridgedToolName(name: string): string {
    const prefix = `mcp__${COC_LLM_TOOLS_MCP_SERVER_NAME}__`;
    return name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

/**
 * True when a tool_use block requests background execution
 * (`run_in_background: true`) — e.g. background Bash or a backgrounded subagent.
 * Such tools return immediately and keep running after the turn's `result`, so
 * the keep-alive loop must not settle until they report back.
 */
function isClaudeBackgroundToolUse(block: ClaudeToolUseBlock): boolean {
    const input = block.input;
    return (
        typeof input === 'object' &&
        input !== null &&
        !Array.isArray(input) &&
        (input as Record<string, unknown>).run_in_background === true
    );
}

function isClaudeThinkingBlock(block: ClaudeContentBlock): block is { type: 'thinking'; thinking: string } {
    return (
        typeof block === 'object' &&
        block !== null &&
        (block as Record<string, unknown>).type === 'thinking' &&
        typeof (block as Record<string, unknown>).thinking === 'string'
    );
}

/**
 * `PostToolUse` hook that ends the turn once the main agent calls
 * `suggest_follow_ups`. That tool is the last step and allows no text after
 * it, but Claude Code nudges a final step with no visible text ("Your previous
 * response had no visible output…"), and the model then writes its answer a
 * second time. Stopping here skips that extra model call.
 */
export async function stopAfterClaudeFollowUps(input: unknown): Promise<Record<string, unknown>> {
    const hookInput = input as { tool_name?: unknown; agent_id?: unknown } | null;
    if (hookInput?.agent_id || typeof hookInput?.tool_name !== 'string') return {};
    return normalizeClaudeToolName(hookInput.tool_name) === 'suggest_follow_ups'
        ? { continue: false, stopReason: 'Follow-up suggestions sent.' }
        : {};
}

function normalizeClaudeToolName(name: string): string {
    const normalized = normalizeBridgedToolName(name);
    switch (normalized) {
        case 'Agent':
        case 'Task':
            return 'task';
        case 'TaskOutput':
            return 'read_agent';
        default:
            return normalized;
    }
}

/**
 * Normalize a forge `MCPServerConfig` into the Claude Code `mcpServers` shape.
 * Returns `undefined` for configs missing the fields Claude requires.
 */
function mapForgeMcpServerToClaude(cfg: MCPServerConfig): ClaudeMcpServerConfig | undefined {
    if (cfg.type === 'http' || cfg.type === 'sse') {
        if (!cfg.url) return undefined;
        return { type: cfg.type, url: cfg.url, ...(cfg.headers ? { headers: cfg.headers } : {}) };
    }
    const local = cfg as MCPLocalServerConfig;
    if (!local.command) return undefined;
    return {
        type: 'stdio',
        command: local.command,
        args: local.args ?? [],
        ...(local.env ? { env: local.env } : {}),
    };
}

function buildClaudeResultFailureLogFields(
    msg: ClaudeResultMessage,
    context: ClaudeResultFailureLogContext,
): Record<string, unknown> {
    const fields: Record<string, unknown> = {
        provider: CLAUDE_PROVIDER,
        event: 'claude_result_failure',
        mcpConfigured: context.mcpConfigured ?? context.mcpServerNames.length > 0,
        mcpServerNames: context.mcpServerNames,
    };

    addStringField(fields, 'subtype', msg.subtype);
    addBooleanField(fields, 'is_error', msg.is_error);
    addStringField(fields, 'session_id', msg.session_id);
    addNumberField(fields, 'duration_ms', msg.duration_ms);
    addNumberField(fields, 'num_turns', msg.num_turns);
    addStatusField(fields, 'api_error_status', msg.api_error_status);
    addStringField(fields, 'terminal_reason', msg.terminal_reason);
    addStringField(fields, 'stop_reason', msg.stop_reason);
    addStringField(fields, 'requestedModel', context.requestedModel);
    addStringField(fields, 'effectiveModel', context.effectiveModel);
    addStringField(fields, 'workingDirectory', context.workingDirectory);
    addStringField(fields, 'permissionMode', context.permissionMode);

    const rateLimitInfo = context.latestRateLimitInfo;
    if (rateLimitInfo) {
        addStringField(fields, 'rateLimitType', rateLimitInfo.rateLimitType);
        addStringField(fields, 'rateLimitStatus', rateLimitInfo.status);
        addNumberField(fields, 'rateLimitUtilization', rateLimitInfo.utilization);
        addNumberField(fields, 'rateLimitSurpassedThreshold', rateLimitInfo.surpassedThreshold);
        addNumberField(fields, 'rateLimitResetsAt', rateLimitInfo.resetsAt);
        addStringField(fields, 'rateLimitResetDate', toResetDate(rateLimitInfo.resetsAt));
        addStringField(fields, 'rateLimitOverageStatus', rateLimitInfo.overageStatus);
        addNumberField(fields, 'rateLimitOverageResetsAt', rateLimitInfo.overageResetsAt);
        addStringField(fields, 'rateLimitOverageResetDate', toResetDate(rateLimitInfo.overageResetsAt));
        addBooleanField(fields, 'rateLimitIsUsingOverage', rateLimitInfo.isUsingOverage);
    }

    return fields;
}

function buildClaudeExceptionLogFields(
    err: unknown,
    context: ClaudeExceptionLogContext,
): Record<string, unknown> {
    const fields: Record<string, unknown> = {
        provider: CLAUDE_PROVIDER,
        event: 'claude_sdk_exception',
        mcpConfigured: context.mcpConfigured ?? context.mcpServerNames.length > 0,
        mcpServerNames: context.mcpServerNames,
    };

    addStringField(fields, 'requestedModel', context.requestedModel);
    addStringField(fields, 'effectiveModel', context.effectiveModel);
    addStringField(fields, 'workingDirectory', context.workingDirectory);
    addStringField(fields, 'permissionMode', context.permissionMode);

    const exceptionSummary = buildClaudeExceptionSummary(err, context.sensitiveValues);
    Object.assign(fields, exceptionSummary);

    const stack = buildClaudeSafeStackTrace(err, context.sensitiveValues);
    if (stack) fields.stack = stack;

    const cause = err instanceof Error ? (err as Error & { cause?: unknown }).cause : undefined;
    const causeSummary = cause === undefined
        ? undefined
        : buildClaudeExceptionSummary(cause, context.sensitiveValues);
    if (causeSummary && Object.keys(causeSummary).length > 0) {
        fields.cause = causeSummary;
    }

    return fields;
}

function inferClaudeMcpServerNamesFromOptions(options: SendMessageOptions): string[] {
    const names = new Set<string>();
    for (const name of Object.keys(options.mcpServers ?? {})) {
        const trimmed = name.trim();
        if (trimmed) names.add(trimmed);
    }
    if (options.tools && options.tools.length > 0) {
        names.add(COC_LLM_TOOLS_MCP_SERVER_NAME);
    }
    return Array.from(names).sort();
}

/**
 * Native Claude Code built-in for posing multiple-choice questions to the user.
 * CoC supersedes it with its own `ask_user` tool, but the two have different
 * names, so the SDK's `overridesBuiltInTool` flag — which only overrides a
 * built-in of the SAME name — cannot suppress it. CoC also wires none of the
 * host callbacks (`onUserDialog`, `onElicitation`, `canUseTool`) the native tool
 * needs, so if the model ever calls it the SDK auto-fails the call before the
 * user can answer. We disable it explicitly so the model is steered to `ask_user`.
 */
export const NATIVE_ASK_USER_BUILT_IN_TOOL = 'AskUserQuestion';

/**
 * Built-in tool names to block on the Claude Code session. We block the native
 * `AskUserQuestion` whenever CoC's own `ask_user` replacement is present, since
 * CoC can service `ask_user` but not the native built-in, plus every name in the
 * turn's `excludedTools`.
 *
 * This derives purely from the tool array, so CoC registering `ask_user` in
 * every chat mode is what keeps the emitted `disallowedTools` constant across a
 * mid-chat mode switch. Exported for unit tests.
 */
export function resolveClaudeDisallowedTools(options: SendMessageOptions): string[] {
    const disallowed: string[] = [];
    if (options.tools?.some(tool => tool.name === 'ask_user')) {
        disallowed.push(NATIVE_ASK_USER_BUILT_IN_TOOL);
    }
    // Turns that take tools away (a project orchestrator, a PR-outcome review)
    // name Claude's built-ins here; the session must not offer them either.
    for (const name of options.excludedTools ?? []) {
        if (!disallowed.includes(name)) disallowed.push(name);
    }
    return disallowed;
}

/**
 * Safe display label for a skipped-image diagnostic: the attachment's display
 * name when present, else the path basename. Both are filename-level metadata
 * (never image bytes or prompt content).
 */
function claudeAttachmentDisplayName(attachment: Attachment): string {
    const displayName = attachment.displayName?.trim();
    if (displayName) return displayName;
    return path.basename(attachment.path);
}

function resolveClaudeSystemPromptOptions(
    systemMessage: SystemMessageConfig | undefined,
): Pick<NonNullable<ClaudeQueryOptions['options']>, 'systemPrompt'> {
    const content = systemMessage?.content;
    if (!content || content.trim().length === 0) return {};
    return systemMessage.mode === 'replace'
        ? { systemPrompt: content }
        : { systemPrompt: { type: 'preset', preset: 'claude_code', append: content } };
}

function collectClaudeRequestSensitiveValues(options: SendMessageOptions): string[] {
    const values: string[] = [];
    addSensitiveValue(values, options.prompt);
    addSensitiveValue(values, options.systemMessage?.content);

    for (const cfg of Object.values(options.mcpServers ?? {})) {
        const record = cfg as unknown as Record<string, unknown>;
        addSensitiveValue(values, record.url);
        if (Array.isArray(record.args)) {
            for (const arg of record.args) addSensitiveValue(values, arg);
        }
        addSensitiveObjectValues(values, record.env);
        addSensitiveObjectValues(values, record.headers);
    }

    return Array.from(new Set(values)).sort((a, b) => b.length - a.length);
}

function addSensitiveObjectValues(values: string[], record: unknown): void {
    if (typeof record !== 'object' || record === null || Array.isArray(record)) return;
    for (const value of Object.values(record)) {
        addSensitiveValue(values, value);
    }
}

function addSensitiveValue(values: string[], value: unknown): void {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (trimmed) values.push(trimmed);
}

function buildClaudeExceptionSummary(
    err: unknown,
    sensitiveValues: readonly string[],
): Record<string, unknown> {
    const fields: Record<string, unknown> = {};
    if (err instanceof Error) {
        addSanitizedStringField(fields, 'name', err.name, sensitiveValues);
        addSanitizedStringField(fields, 'message', err.message, sensitiveValues);
        addExceptionProperty(fields, 'code', (err as Error & { code?: unknown }).code, sensitiveValues);
        addExceptionProperty(fields, 'status', (err as Error & { status?: unknown }).status, sensitiveValues);
        addExceptionProperty(fields, 'statusCode', (err as Error & { statusCode?: unknown }).statusCode, sensitiveValues);
        addExceptionProperty(fields, 'type', (err as Error & { type?: unknown }).type, sensitiveValues);
        return fields;
    }

    if (typeof err === 'object' && err !== null) {
        const record = err as Record<string, unknown>;
        addSanitizedStringField(fields, 'name', record.name, sensitiveValues);
        addSanitizedStringField(fields, 'message', record.message, sensitiveValues);
        addExceptionProperty(fields, 'code', record.code, sensitiveValues);
        addExceptionProperty(fields, 'status', record.status, sensitiveValues);
        addExceptionProperty(fields, 'statusCode', record.statusCode, sensitiveValues);
        addExceptionProperty(fields, 'type', record.type, sensitiveValues);
        return fields;
    }

    addSanitizedStringField(fields, 'message', String(err), sensitiveValues);
    return fields;
}

function addExceptionProperty(
    fields: Record<string, unknown>,
    key: string,
    value: unknown,
    sensitiveValues: readonly string[],
): void {
    if (typeof value === 'number' && Number.isFinite(value)) {
        fields[key] = value;
        return;
    }
    addSanitizedStringField(fields, key, value, sensitiveValues);
}

function buildClaudeSafeStackTrace(err: unknown, sensitiveValues: readonly string[]): string | undefined {
    if (!(err instanceof Error) || typeof err.stack !== 'string') return undefined;
    const frames = err.stack
        .split(/\r?\n/)
        .slice(1)
        .map(line => line.trim())
        .filter(line => line.startsWith('at '))
        .slice(0, 20)
        .map(line => sanitizeDiagnosticString(line, sensitiveValues, 500))
        .filter((line): line is string => Boolean(line));
    return frames.length > 0 ? frames.join('\n') : undefined;
}

function addSanitizedStringField(
    fields: Record<string, unknown>,
    key: string,
    value: unknown,
    sensitiveValues: readonly string[],
): void {
    if (typeof value !== 'string') return;
    const sanitized = sanitizeDiagnosticString(value, sensitiveValues, 1000);
    if (sanitized) fields[key] = sanitized;
}

function sanitizeDiagnosticString(
    value: string,
    sensitiveValues: readonly string[],
    maxLength: number,
): string | undefined {
    let sanitized = value.trim();
    if (!sanitized) return undefined;
    for (const sensitive of sensitiveValues) {
        sanitized = sanitized.split(sensitive).join('[redacted]');
    }
    if (sanitized.length > maxLength) {
        sanitized = `${sanitized.slice(0, maxLength)}...`;
    }
    return sanitized;
}

function addStringField(fields: Record<string, unknown>, key: string, value: unknown): void {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (trimmed) fields[key] = trimmed;
}

function addBooleanField(fields: Record<string, unknown>, key: string, value: unknown): void {
    if (typeof value === 'boolean') fields[key] = value;
}

function addNumberField(fields: Record<string, unknown>, key: string, value: unknown): void {
    if (typeof value === 'number' && Number.isFinite(value)) fields[key] = value;
}

function addStatusField(fields: Record<string, unknown>, key: string, value: unknown): void {
    if (typeof value === 'number' && Number.isFinite(value)) {
        fields[key] = value;
        return;
    }
    addStringField(fields, key, value);
}

function emptyClaudeTokenUsage(): TokenUsage {
    return {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
        turnCount: 0,
    };
}

function claudeUsageNumber(value: number | undefined): number {
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function positiveClaudeUsageNumber(value: number | undefined): number | undefined {
    const normalized = claudeUsageNumber(value);
    return normalized > 0 ? normalized : undefined;
}

function addClaudeUsage(current: TokenUsage | undefined, msg: Pick<ClaudeResultMessage, 'usage' | 'total_cost_usd' | 'duration_ms' | 'num_turns'>): TokenUsage | undefined {
    if (!msg.usage) return current;

    const result = current ? { ...current } : emptyClaudeTokenUsage();
    // Claude's `input_tokens` counts only the uncached part of the prompt.
    // TokenUsage.inputTokens is the whole prompt (cache reads and writes
    // included), as the other providers report it and as the usage views and
    // cost estimates read it, so add the cache counts in.
    const cacheRead = claudeUsageNumber(msg.usage.cache_read_input_tokens);
    const cacheWrite = claudeUsageNumber(msg.usage.cache_creation_input_tokens);
    result.inputTokens += claudeUsageNumber(msg.usage.input_tokens) + cacheRead + cacheWrite;
    result.outputTokens += claudeUsageNumber(msg.usage.output_tokens);
    result.cacheReadTokens += cacheRead;
    result.cacheWriteTokens += cacheWrite;
    result.totalTokens = result.inputTokens + result.outputTokens;
    result.turnCount += Math.max(1, claudeUsageNumber(msg.num_turns));
    if (msg.total_cost_usd != null && Number.isFinite(msg.total_cost_usd)) {
        result.actualUsdCost = (result.actualUsdCost ?? 0) + msg.total_cost_usd;
    }
    if (msg.duration_ms != null && Number.isFinite(msg.duration_ms)) {
        result.duration = (result.duration ?? 0) + msg.duration_ms;
    }
    return result;
}

/**
 * Apply a `type:'system'` task-lifecycle message to an in-flight background-task
 * set. `task_started` marks a task in flight; terminal `task_notification`
 * messages clear it. `task_updated`/`task_progress` are informational pings and
 * intentionally have no effect so they cannot double-count a single task.
 */
export function applyClaudeTaskInflight(inflight: Set<string>, msg: ClaudeTaskSystemMessage): void {
    const taskId = typeof msg.task_id === 'string' && msg.task_id ? msg.task_id : undefined;
    if (!taskId) return;
    if (msg.subtype === 'task_started') {
        inflight.add(taskId);
    } else if (msg.subtype === 'task_notification') {
        inflight.delete(taskId);
    }
}

function sumClaudeTokenEntries(entries: ClaudeTokenEntry[] | undefined): number | undefined {
    if (!entries) return undefined;
    let total = 0;
    let seen = false;
    for (const entry of entries) {
        if (typeof entry.tokens === 'number' && Number.isFinite(entry.tokens)) {
            total += entry.tokens;
            seen = true;
        }
    }
    return seen ? total : undefined;
}

function sumClaudeOptionalNumbers(values: Array<number | undefined>): number | undefined {
    let total = 0;
    let seen = false;
    for (const value of values) {
        if (typeof value === 'number' && Number.isFinite(value)) {
            total += value;
            seen = true;
        }
    }
    return seen ? total : undefined;
}

function sumClaudeMessageBreakdown(breakdown: ClaudeMessageBreakdown | undefined): number | undefined {
    if (!breakdown) return undefined;
    return sumClaudeOptionalNumbers([
        breakdown.toolCallTokens,
        breakdown.toolResultTokens,
        breakdown.attachmentTokens,
        breakdown.assistantMessageTokens,
        breakdown.userMessageTokens,
        breakdown.redirectedContextTokens,
        breakdown.unattributedTokens,
    ]);
}

/**
 * Map a `getContextUsage()` reply onto the context fields of {@link TokenUsage},
 * keeping only the fields the reply actually carries.
 *
 * Shared by the turn-end merge ({@link addClaudeContextUsage}) and the mid-turn
 * poll, so a mid-turn snapshot is computed exactly the way the final one is.
 * Returns `undefined` when the reply carries no context numbers at all.
 */
export function extractClaudeContextSnapshot(
    context: ClaudeContextUsage | undefined,
): MidTurnTokenUsage | undefined {
    if (!context) return undefined;
    const tokenLimit = positiveClaudeUsageNumber(context.maxTokens);
    const currentTokens = positiveClaudeUsageNumber(context.totalTokens);
    const systemTokens = sumClaudeTokenEntries(context.systemPromptSections);
    const toolDefinitionsTokens = sumClaudeOptionalNumbers([
        sumClaudeTokenEntries(context.systemTools),
        sumClaudeTokenEntries(context.mcpTools),
        sumClaudeTokenEntries(context.deferredBuiltinTools),
    ]);
    const conversationTokens = sumClaudeMessageBreakdown(context.messageBreakdown);
    const snapshot: MidTurnTokenUsage = {
        ...(tokenLimit != null ? { tokenLimit } : {}),
        ...(currentTokens != null ? { currentTokens } : {}),
        ...(systemTokens != null ? { systemTokens } : {}),
        ...(toolDefinitionsTokens != null ? { toolDefinitionsTokens } : {}),
        ...(conversationTokens != null ? { conversationTokens } : {}),
    };
    return Object.keys(snapshot).length > 0 ? snapshot : undefined;
}

export function addClaudeContextUsage(current: TokenUsage | undefined, context: ClaudeContextUsage | undefined): TokenUsage | undefined {
    if (!context) return current;

    let result = current;
    if (!result && context.apiUsage) {
        result = addClaudeUsage(undefined, { usage: context.apiUsage, num_turns: 1 });
    }
    const snapshot = extractClaudeContextSnapshot(context);

    if (!result && snapshot) {
        result = emptyClaudeTokenUsage();
    }
    if (!result) return undefined;

    return snapshot ? Object.assign(result, snapshot) : result;
}

export function mapClaudeRateLimitInfoToQuota(info: ClaudeRateLimitInfo): IAccountQuotaResult {
    const quotaType = info.rateLimitType && info.rateLimitType.trim() ? info.rateLimitType : 'claude';
    return {
        quotaSnapshots: {
            [quotaType]: mapClaudeRateLimitSnapshot(info),
        },
    };
}

/**
 * Build a synthetic "subscription active, well under all thresholds" snapshot
 * from Claude's `accountInfo()`. Used as a fallback when no `rate_limit_event`
 * has been observed yet (i.e. the user is comfortably under every utilisation
 * threshold), so the UI still shows Claude as a real provider instead of
 * hiding it entirely.
 *
 * The snapshot key is derived from `subscriptionType` (e.g. `pro`, `max`,
 * `team`, `enterprise`, `claude_pro`, `claude_max`, `free`) and falls back to
 * the API provider for 3P-auth setups (`bedrock`, `vertex`, etc.). When
 * neither is known the generic `subscription` key is used.
 *
 * The numeric fields encode "0 of 100 used, 100% remaining" so the UI shows a
 * full-green bar — accurate, since the absence of a `rate_limit_event`
 * implies utilisation is below every warning threshold.
 */
export function mapClaudeAccountInfoToQuota(info: ClaudeAccountInfo): IAccountQuotaResult {
    const subscription = info.subscriptionType?.trim();
    const provider = info.apiProvider?.trim();
    const quotaType = subscription && subscription.length > 0
        ? subscription
        : provider && provider.length > 0 && provider !== 'firstParty'
            ? provider
            : 'subscription';
    return {
        quotaSnapshots: {
            [quotaType]: {
                isUnlimitedEntitlement: false,
                entitlementRequests: 100,
                usedRequests: 0,
                usageAllowedWithExhaustedQuota: false,
                remainingPercentage: 1,
                overage: 0,
            },
        },
    };
}

function mapClaudeRateLimitSnapshot(info: ClaudeRateLimitInfo): IAccountQuotaSnapshot {
    const utilization = normalizeUtilization(info.utilization ?? info.surpassedThreshold, info.status);
    const entitlementRequests = 100;
    const usedRequests = Math.round(utilization * entitlementRequests);
    const resetDate = toResetDate(info.resetsAt);
    const usageAllowedWithExhaustedQuota = info.isUsingOverage === true
        || info.overageStatus === 'allowed'
        || info.overageStatus === 'allowed_warning';
    return {
        isUnlimitedEntitlement: false,
        entitlementRequests,
        usedRequests,
        usageAllowedWithExhaustedQuota,
        remainingPercentage: clamp01(1 - utilization),
        overage: Math.max(0, usedRequests - entitlementRequests),
        ...(resetDate ? { resetDate } : {}),
    };
}

function normalizeUtilization(value: number | undefined, status: ClaudeRateLimitInfo['status']): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return status === 'rejected' ? 1 : 0;
    }
    return clamp01(value > 1 ? value / 100 : value);
}

function clamp01(value: number): number {
    if (value < 0) return 0;
    if (value > 1) return 1;
    return value;
}

function toResetDate(value: number | undefined): string | undefined {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
    const millis = value < 10_000_000_000 ? value * 1000 : value;
    const date = new Date(millis);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/**
 * Maps the raw JSON response from `https://api.anthropic.com/api/oauth/usage`
 * into `IAccountQuotaResult`. Iterates `five_hour` and `seven_day` windows only.
 * Any window with missing or non-numeric utilization is silently skipped.
 */
export function mapOAuthUsageToQuota(data: Record<string, unknown>): IAccountQuotaResult {
    const quotaSnapshots: Record<string, IAccountQuotaSnapshot> = {};

    for (const key of ['five_hour', 'seven_day'] as const) {
        const window = data[key];
        if (!window || typeof window !== 'object') continue;
        const w = window as Record<string, unknown>;
        const utilization = typeof w.utilization === 'number' ? w.utilization : undefined;
        if (utilization === undefined) continue;

        const entitlementRequests = 100;
        const normalizedUtil = clamp01(utilization / 100);
        const usedRequests = Math.round(utilization);
        const resetDate = typeof w.resets_at === 'string' && w.resets_at ? w.resets_at : undefined;

        quotaSnapshots[key] = {
            isUnlimitedEntitlement: false,
            entitlementRequests,
            usedRequests,
            usageAllowedWithExhaustedQuota: false,
            remainingPercentage: clamp01(1 - normalizedUtil),
            overage: Math.max(0, usedRequests - entitlementRequests),
            ...(resetDate ? { resetDate } : {}),
        };
    }

    return { quotaSnapshots };
}

/**
 * Acquires credentials through native auth, then requests live OAuth usage.
 * A 401 permits one forced native renewal and one retry with a changed token.
 * Credential, HTTP and parse failures yield no snapshots so SDK-event fallbacks
 * remain available. No credential JSON or refresh secret enters TypeScript.
 */
export async function fetchClaudeOAuthQuota(deps: {
    acquireCredential?: typeof acquireClaudeCredential;
    homeDir?: string;
    signal?: AbortSignal;
} = {}): Promise<IAccountQuotaResult> {
    const timeout = AbortSignal.timeout(CLAUDE_QUOTA_TIMEOUT_MS);
    const signal = deps.signal ? AbortSignal.any([deps.signal, timeout]) : timeout;
    try {
        if (signal.aborted) return { quotaSnapshots: {} };
        const homeDir = path.resolve(deps.homeDir ?? os.homedir());
        // Credentials are user-wide, so every workspace shares this private lock
        // directory. It contains lock files only, never tokens or per-repo data.
        const coordinationDirectory = path.join(homeDir, '.coc', 'auth', 'claude', 'locks');
        await fs.promises.mkdir(coordinationDirectory, { recursive: true, mode: 0o700 });
        if (signal.aborted) return { quotaSnapshots: {} };
        const override = process.env['CLAUDE_CREDENTIALS_FILE'];
        const options = {
            homeDir, coordinationDirectory,
            ...(override ? { credentialsFile: path.resolve(override) } : {}),
            timeoutMs: CLAUDE_QUOTA_TIMEOUT_MS,
        };
        const acquire = deps.acquireCredential ?? acquireClaudeCredential;
        let token = await acquire(options, signal);
        if (signal.aborted) return { quotaSnapshots: {} };
        const requestUsage = (accessToken: string): Promise<Response> => fetch(
            'https://api.anthropic.com/api/oauth/usage', {
                headers: { Authorization: `Bearer ${accessToken}` },
                redirect: 'error', signal,
            },
        );
        let response = await requestUsage(token.accessToken);
        if (response.status === 401 && !signal.aborted) {
            const next = await acquire({ ...options, forceRefresh: true }, signal);
            if (signal.aborted || next.accessToken === token.accessToken) return { quotaSnapshots: {} };
            token = next;
            response = await requestUsage(token.accessToken);
        }
        if (!response.ok || signal.aborted) return { quotaSnapshots: {} };
        const data: unknown = await response.json();
        if (!data || typeof data !== 'object' || signal.aborted) return { quotaSnapshots: {} };
        return mapOAuthUsageToQuota(data as Record<string, unknown>);
    } catch {
        return { quotaSnapshots: {} };
    }
}

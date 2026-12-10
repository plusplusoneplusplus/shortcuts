/**
 * Unified task type model with mode-based AI dispatch for chat tasks.
 *
 *   CocTaskKind = 'chat' | 'run-workflow' | 'run-script' | 'pr-classification' | 'dream-run'
 *   ChatMode = 'ask' | 'autopilot' | 'ralph' | 'sentinel'
 *
 * All former AI task types (follow-prompt, ai-clarification, code-review,
 * resolve-comments, task-generation, replicate-template, custom) are now
 * expressed as `type: 'chat'` with the appropriate mode and context.
 *
 * ----------------------------------------------------------------------------
 * Ralph orchestration context lives in three places by design:
 *   - payload.context.ralph  : authoritative on queue tasks (grilling + execution)
 *   - payload.mode==='ralph' : execution-phase routing flag (mode='ask' for grilling)
 *   - metadata.ralph         : denormalized projection for AIProcess history items
 * ALWAYS read context via getRalphContext() — never combine these inline.
 * The payload→metadata projection is centralized in serializeRalphMetadata().
 * ----------------------------------------------------------------------------
 */

import type { Attachment, MCPServerConfig } from '@plusplusoneplusplus/coc-agent-sdk';
import type { ChatStyle, ForEachItem, MapReduceChildMode, MapReduceItem } from '@plusplusoneplusplus/coc-client';
import type { RalphGrillSetup } from '../ralph/grill-planning';
import type { RalphHumanInput } from '../ralph/types';
import type { MessagingJobOrigin } from '../messaging/job-notices';

// ============================================================================
// Target Type
// ============================================================================

export type TargetType = 'prompt' | 'script';

// ============================================================================
// Task Type Definitions (Single Source of Truth)
// ============================================================================

/** Metadata for a single task type. */
export interface TaskTypeDef {
    /** The wire-format string used in QueuedTask.type and payload.kind */
    readonly kind: string;
    /** Human-readable label for UI display */
    readonly label: string;
    /** Whether this task type runs in the exclusive (serial) queue slot */
    readonly exclusive: boolean;
    /** Whether this task type appears in the activity list / filter UI */
    readonly visible: boolean;
}

/**
 * Single source of truth for all CoC task types.
 *
 * Usage:
 *   TaskDefs.chat.kind              // 'chat'
 *   TaskDefs.backgroundReview.kind  // 'background-review'
 *   TaskDefs.runWorkflow.label      // 'Run Workflow'
 */
export const TaskDefs = {
    chat: {
        kind: 'chat',
        label: 'Chat',
        exclusive: false,
        visible: true,
    },
    runWorkflow: {
        kind: 'run-workflow',
        label: 'Run Workflow',
        exclusive: true,
        visible: true,
    },
    runScript: {
        kind: 'run-script',
        label: 'Run Script',
        exclusive: true,
        visible: true,
    },
    prClassification: {
        kind: 'pr-classification',
        label: 'PR Classification',
        exclusive: false,
        visible: false,
    },
    dreamRun: {
        kind: 'dream-run',
        label: 'Dream Run',
        exclusive: false,
        visible: true,
    },
} as const satisfies Record<string, TaskTypeDef>;

/** Union of all task type kind strings, derived from TaskDefs. */
export type CocTaskKind = typeof TaskDefs[keyof typeof TaskDefs]['kind'];

/** Lookup a TaskTypeDef by its wire-format kind string. */
export function getTaskDef(kind: string): TaskTypeDef | undefined {
    return Object.values(TaskDefs).find(d => d.kind === kind);
}

/** Labels for visible task types (used by ActivityListPane, queue-shared). */
export const VISIBLE_TASK_TYPE_LABELS: Record<string, string> = Object.fromEntries(
    Object.values(TaskDefs).filter(d => d.visible).map(d => [d.kind, d.label]),
);

/** Set of task kinds accepted by the public enqueue API. */
export const VALID_ENQUEUE_TYPES: ReadonlySet<string> = new Set(
    Object.values(TaskDefs).filter(d => d.visible).map(d => d.kind),
);

// ============================================================================
// Task Type Union
// ============================================================================

export type TaskType = 'chat' | 'run-workflow' | 'run-script' | 'dream-run';

// ============================================================================
// Chat Mode
// ============================================================================

/** Controls permissions and concurrency for chat tasks. */
export type ChatMode = 'ask' | 'autopilot' | 'ralph' | 'sentinel';

export interface InheritedLensChatMode {
    inherited: true;
    source: 'features.commitChatLens';
}

/**
 * Legacy chat-mode wire values accepted for runtime compatibility only.
 * `plan` is normalized to `ask` before execution or persistence.
 */
export type LegacyChatMode = ChatMode | 'plan';

/** User-facing schedule modes. Ralph scheduling is handled by server internals only. */
export type ScheduleMode = 'ask' | 'autopilot';

/** Instruction folder names that loadInstructions accepts (no ralph — it aliases autopilot). */
export type InstructionMode = 'ask' | 'autopilot';

const CHAT_MODE_NORMALIZATION: Record<LegacyChatMode, ChatMode> = {
    ask: 'ask',
    plan: 'ask',
    autopilot: 'autopilot',
    ralph: 'ralph',
    sentinel: 'sentinel',
};

/** Normalize chat-mode values from persisted legacy data or older clients. */
export function normalizeChatMode(value: unknown): ChatMode | undefined {
    if (typeof value !== 'string') return undefined;
    return CHAT_MODE_NORMALIZATION[value as LegacyChatMode];
}

/** Normalize a chat-mode value, falling back when the value is absent or invalid. */
export function normalizeChatModeOrDefault(value: unknown, fallback: ChatMode = 'ask'): ChatMode {
    return normalizeChatMode(value) ?? fallback;
}

/**
 * Modes a conversation can never leave once set.
 *
 * `sentinel` stores its workflow identity in `metadata.mode` itself (unlike
 * ralph / for-each / map-reduce, which keep identity in a separate context
 * object). A per-turn mode switch would therefore silently turn the
 * dispatcher into an ordinary chat, so it is refused.
 */
const TERMINAL_CHAT_MODES: ReadonlySet<ChatMode> = new Set(['sentinel']);

/** True when the mode, once persisted on a conversation, must never change. */
export function isTerminalChatMode(value: unknown): boolean {
    const mode = normalizeChatMode(value);
    return mode !== undefined && TERMINAL_CHAT_MODES.has(mode);
}

/** Maps each ChatMode to the instruction folder used by loadInstructions. */
const INSTRUCTION_MODE_MAP: Record<ChatMode, InstructionMode> = {
    ask: 'ask',
    autopilot: 'autopilot',
    ralph: 'autopilot',
    sentinel: 'ask',
};

/** Returns the instruction folder name for a chat mode; legacy `plan` uses Ask instructions. */
export function resolveInstructionMode(mode: LegacyChatMode): InstructionMode {
    return INSTRUCTION_MODE_MAP[normalizeChatModeOrDefault(mode)];
}

// ============================================================================
// Commit Chat
// ============================================================================

/**
 * The commit a conversation is anchored to. Carried on `ChatPayload.context`
 * when the chat is created and denormalized onto `AIProcess.metadata.commitChat`
 * so the association survives HEAD moves, restarts, and archived bindings.
 */
export interface CommitChatContext {
    commitHash: string;
    commitMessage?: string;
}

/**
 * The pull request a conversation is anchored to. Carried on
 * `ChatPayload.context` when the chat is created and denormalized onto
 * `AIProcess.metadata.pullRequestChat` so follow-up turns can recognise a PR
 * chat without re-reading the queue payload.
 */
export interface PullRequestChatContext {
    /** Stable per-provider PR identifier (numeric for GitHub/ADO). */
    prId: string;
    /** Optional repo identifier (workspace ID) the PR belongs to. */
    repoId?: string;
    /** Human-readable PR number (typically equal to prId for GitHub/ADO). */
    prNumber?: number;
    /** PR title - used to enrich the AI prompt. */
    prTitle?: string;
    /** Optional PR origin (remote) identifier for multi-origin workspaces. */
    originId?: string;
}

/**
 * Validate an arbitrary value as pull-request-chat context. Returns a fresh
 * object carrying only the known fields, or undefined when `prId` is missing or
 * not a non-empty string.
 */
export function readPullRequestChatContext(value: unknown): PullRequestChatContext | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const candidate = value as Record<string, unknown>;
    const prId = typeof candidate.prId === 'string'
        ? candidate.prId.trim()
        : typeof candidate.prId === 'number' ? String(candidate.prId) : '';
    if (!prId) return undefined;
    const result: PullRequestChatContext = { prId };
    if (typeof candidate.repoId === 'string' && candidate.repoId.trim()) result.repoId = candidate.repoId;
    if (typeof candidate.prNumber === 'number' && Number.isFinite(candidate.prNumber)) result.prNumber = candidate.prNumber;
    if (typeof candidate.prTitle === 'string' && candidate.prTitle.trim()) result.prTitle = candidate.prTitle;
    if (typeof candidate.originId === 'string' && candidate.originId.trim()) result.originId = candidate.originId;
    return result;
}

/**
 * Validate an arbitrary value as commit-chat context. Returns a fresh object
 * carrying only the two known fields, or undefined when the hash is missing or
 * not a non-empty string — malformed values never reach the popover.
 */
export function readCommitChatContext(value: unknown): CommitChatContext | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const candidate = value as Record<string, unknown>;
    const commitHash = typeof candidate.commitHash === 'string' ? candidate.commitHash.trim() : '';
    if (!commitHash) return undefined;
    const rawMessage = candidate.commitMessage;
    const commitMessage = typeof rawMessage === 'string' && rawMessage.trim() ? rawMessage : undefined;
    return commitMessage === undefined ? { commitHash } : { commitHash, commitMessage };
}

// ============================================================================
// Chat Context
// ============================================================================

/** Contextual information injected into the prompt before sending to AI. */
export interface ChatContext {
    /** Native review admission markers, never caller-granted execution authority. */
    sentinelPrOutcomeReview?: true;
    sentinelPrOutcomeStopped?: true;
    browserMode?: boolean;
    /** Files/folders to include as context (replaces promptFilePath, planFilePath). */
    files?: string[];
    /** Inline text blocks to inject. */
    blocks?: Array<{ label: string; content: string }>;
    /** Skill names to activate. */
    skills?: string[];
    /** Task generation preset (FS introspection config). */
    taskGeneration?: {
        targetFolder?: string;
        name?: string;
        depth?: 'simple' | 'normal' | 'deep';
        mode?: 'from-feature';
        images?: string[];
    };
    /** Commit replication preset. */
    replication?: {
        commitHash: string;
        templateName: string;
        hints?: string[];
        model?: string;
    };
    /** Resolve-comments preset (server-side comment resolution data). */
    resolveComments?: {
        documentUri: string;
        commentIds: string[];
        documentContent: string;
        filePath: string;
        wsId?: string;
    };
    /** Resolve-diff-comments-multi preset (multi-file, ref-based, no diff content). */
    resolveDiffCommentsMulti?: {
        files: Array<{
            storageKey: string;
            commentIds: string[];
            filePath: string;
        }>;
        wsId: string;
        oldRef: string;
        newRef: string;
    };
    /** Commit-chat preset (side-by-side chat anchored to a specific commit). */
    commitChat?: CommitChatContext;
    /** Pull-request-chat preset (side-by-side chat anchored to a specific PR). */
    pullRequestChat?: PullRequestChatContext;
    /** Work Item chat preset (side-by-side chat anchored to a local Work Item/Goal). */
    workItemChat?: {
        workspaceId: string;
        workItemId: string;
        workItemNumber?: number;
        status?: string;
        type?: string;
    };
    /** Local Goal grilling chat; final spec is intended for the Work Item store, not Notes. */
    workItemGoalGrilling?: {
        workspaceId: string;
        workItemId: string;
        title?: string;
        contentVersion?: number | null;
    };
    /** Note-chat preset (side-by-side chat anchored to a specific note). */
    noteChat?: {
        notePath: string;
        noteTitle?: string;
        /**
         * Declared Notes chat scope. `per-workspace` means the note path travels
         * only as first-message context for a workspace-level chat and must NOT
         * create a per-note binding; `per-section` binds the note's nearest parent
         * folder so every note under it shares one chat; `per-note` (or omitted,
         * the legacy default) binds the chat to this note. Consumed by
         * `maybeBindNoteChat` at enqueue.
         */
        scope?: 'per-note' | 'per-section' | 'per-workspace';
    };
    /** Note-create preset (AI-generated title + placement for a new note). */
    noteCreate?: {
        prompt: string;
        chatTaskId?: string;
    };
    /** Inherited Lens Chat mode marker for note-producing AI flows. */
    lensChat?: InheritedLensChatMode;
    /** Schedule-specific metadata. */
    scheduleId?: string;
    /** Schedule run record ID that originated this task chain. */
    scheduleRunId?: string;
    scheduleParams?: Record<string, string>;
    /** Ralph-mode orchestration metadata. */
    ralph?: RalphContext;
    /** For Each generation or parent-run linkage. */
    forEach?: ForEachContext;
    /** Map Reduce generation or parent-run linkage. */
    mapReduce?: MapReduceContext;
    /**
     * Generic task-group membership tag (mirrored into
     * AIProcess.metadata.taskGroup). Carried by every child task of a
     * registered task group, alongside the feature-specific context above —
     * the feature context carries execution inputs, this tag carries only
     * the relationship.
     */
    taskGroup?: TaskGroupRef;
    /**
     * The originating chat's processId for a conversation spawned via the
     * `send_to_conversation` tool. Persisted onto the spawned process's
     * top-level `AIProcess.parentProcessId` (NOT a TaskGroupRef) so spawned
     * conversations form a parent→child tree in the chat list.
     */
    spawnedFromProcessId?: string;
    /**
     * WhatsApp/Teams origin of the turn that handed this chat off via
     * `send_to_conversation`; denormalized onto `metadata.messagingOrigin`.
     */
    messagingOrigin?: MessagingJobOrigin;
    /** Auto provider selection details captured before execution. */
    autoProviderRouting?: {
        requested?: boolean;
        selectedByAuto?: boolean;
        provider?: ChatProvider;
        fallbackUsed?: boolean;
        warnings?: string[];
        decisions?: unknown[];
        fallback?: unknown;
    };
    /** PR diff classification context — dispatches to ClassificationExecutor. */
    classifyDiff?: {
        repoId: string;
        prId: string;
        headSha: string;
    };
    /**
     * Marks a follow-up task as an ask_user resume: instead of running the
     * payload prompt, the runner rebuilds the synthesized answer message from
     * the process's persisted `pendingAskUserAnswer` and resumes the SDK
     * session. Set when an answer arrives after a restart tore down the live
     * ask_user resolver, and re-set on startup re-enqueue.
     */
    askUserResume?: boolean;
}

// ============================================================================
// Task Group Tag (generic parent/child relationship)
// ============================================================================

/** Known task-group types. The registry is open — future types are plain strings. */
export type TaskGroupType = 'for-each' | 'map-reduce' | 'ralph' | 'dream' | (string & {});

/**
 * Generic membership tag linking a child task to its task group.
 * The canonical group record lives in the task-group registry; this tag is
 * the child-side linkage that survives independently of the registry.
 */
export interface TaskGroupRef {
    groupId: string;
    groupType: TaskGroupType;
    /** Child role within the group ('generation' | 'item' | 'reduce' | 'iteration' | 'grilling' | 'analyzer' | 'critic' | ...). */
    role: string;
    /** Stable per-item key (For Each/Map Reduce item ID, Ralph iteration index, ...). */
    itemKey?: string;
    workspaceId: string;
}

export type ForEachChildMode = 'ask' | 'autopilot';

export interface ForEachGenerationLatestPlan {
    turnIndex: number;
    items: ForEachItem[];
    childMode: ForEachChildMode;
    sharedInstructions?: string;
    rawJson?: string;
    updatedAt?: string;
}

/** For Each child chat linkage (mirrored verbatim into AIProcess.metadata.forEach). */
export interface ForEachChildContext {
    /** Legacy child contexts omitted kind; keep that shape valid. */
    kind?: 'child';
    workspaceId: string;
    runId: string;
    itemId: string;
    childMode: ForEachChildMode;
}

/** Visible For Each item-plan generation chat metadata. */
export interface ForEachGenerationContext {
    kind: 'generation';
    workspaceId: string;
    generationId: string;
    childMode: ForEachChildMode;
    originalRequest: string;
    status: 'draft' | 'approved';
    runId?: string;
    latestItemCount?: number;
    latestPlanTurnIndex?: number;
    latestPlan?: ForEachGenerationLatestPlan;
    lastPlanError?: string;
    lastPlanErrorTurnIndex?: number;
}

export type ForEachContext = ForEachChildContext | ForEachGenerationContext;

export interface MapReduceGenerationLatestPlan {
    turnIndex: number;
    items: MapReduceItem[];
    childMode: MapReduceChildMode;
    sharedInstructions?: string;
    reduceInstructions: string;
    maxParallel: number;
    rawJson?: string;
    updatedAt?: string;
}

/** Visible Map Reduce plan-generation chat metadata. */
export interface MapReduceGenerationContext {
    kind: 'generation';
    workspaceId: string;
    generationId: string;
    childMode: MapReduceChildMode;
    originalRequest: string;
    status: 'draft' | 'approved';
    runId?: string;
    latestItemCount?: number;
    latestPlanTurnIndex?: number;
    latestPlan?: MapReduceGenerationLatestPlan;
    lastPlanError?: string;
    lastPlanErrorTurnIndex?: number;
}

/** Map Reduce map child chat linkage (mirrored verbatim into AIProcess.metadata.mapReduce). */
export interface MapReduceMapChildContext {
    workspaceId: string;
    runId: string;
    phase: 'map';
    itemId: string;
    childMode: MapReduceChildMode;
}

/** Map Reduce reduce-step child chat linkage (mirrored verbatim into AIProcess.metadata.mapReduce). */
export interface MapReduceReduceChildContext {
    workspaceId: string;
    runId: string;
    phase: 'reduce';
    childMode: MapReduceChildMode;
}

export type MapReduceContext = MapReduceMapChildContext | MapReduceReduceChildContext | MapReduceGenerationContext;

/** Ralph-mode orchestration context (mirrored verbatim into AIProcess.metadata.ralph). */
export interface RalphContext {
    /** Confirmed goal spec (plain text or structured Markdown). */
    originalGoal: string;
    /** Maximum iterations before the loop stops (default: 10). */
    maxIterations?: number;
    /** 1-based iteration counter, incremented on each re-enqueue. */
    currentIteration?: number;
    /** Links the grill-me task and all iteration tasks in the UI. */
    sessionId?: string;
    /** 1-based loop index for multi-loop Ralph sessions. */
    loopIndex?: number;
    /** Current stage of the Ralph session. */
    phase?: 'grilling' | 'executing' | 'complete';
    /** Optional multi-agent grilling setup. Honored only when the server feature flag is enabled. */
    grill?: RalphGrillSetup;
    /**
     * Iteration tasks only: the user's answers to the previous
     * RALPH_NEEDS_INPUT batch, rendered as a "Human answers" prompt block.
     */
    humanInput?: RalphHumanInput;
    /**
     * Present on final-check tasks only (AC-01/02). Identifies this as a
     * read-only goal-gap checker task. When set, `enqueueRalphNextIteration`
     * routes to the final-check orchestration path instead of the normal
     * iteration continuation path.
     */
    finalCheck?: {
        kind: 'goal-gap-check';
        /** 1-based index of this check within the session. */
        checkIndex: number;
        /** Last iteration number of the loop that triggered this check. */
        sourceIteration: number;
        /** The loop index that triggered this check. */
        loopIndex: number;
    };
    /**
     * Present on PR-submit tasks only (ralph-submit-pr AC-02). Identifies this
     * as a submit job attached to the session. When set,
     * `enqueueRalphNextIteration` routes to the submit completion path instead
     * of the normal iteration continuation path.
     */
    submit?: {
        kind: 'submit-pr';
        /** 1-based index of this submit within the session. */
        submitIndex: number;
    };
}

// ============================================================================
// Post-Action Types
// ============================================================================

/** A single post-action to run after the AI task completes. */
export type PostAction =
    | { type: 'script'; script: string }
    | { type: 'skill'; skillName: string; prompt?: string };

// ============================================================================
// Payload Interfaces
// ============================================================================

/** Supported AI provider IDs for per-chat routing. */
export type ChatProvider = 'copilot' | 'codex' | 'claude' | 'opencode' | 'freehand';

export const VALID_CHAT_PROVIDERS: ReadonlySet<ChatProvider> = new Set(['copilot', 'codex', 'claude', 'opencode', 'freehand']);

/** Narrow an unknown value (e.g. `process.metadata.provider`) to a concrete provider. */
export function resolveChatProvider(value: unknown): ChatProvider | undefined {
    return typeof value === 'string' && VALID_CHAT_PROVIDERS.has(value as ChatProvider)
        ? value as ChatProvider
        : undefined;
}

/**
 * Resolve a conversation's active provider, falling back for processes created
 * before per-chat provider routing existed. Use this instead of hand-rolled
 * equality chains — one of those silently omitted `opencode` and so treated an
 * OpenCode conversation as Copilot.
 */
export function resolveChatProviderOrDefault(value: unknown, fallback: ChatProvider = 'copilot'): ChatProvider {
    return resolveChatProvider(value) ?? fallback;
}

export type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh';

export const VALID_REASONING_EFFORTS: ReadonlySet<ReasoningEffort> = new Set(['low', 'medium', 'high', 'xhigh']);

export const STOPPED_CHAT_STRICT_RESUME_FAILED_REASON = 'strict-resume-failed' as const;
export const STOPPED_CHAT_STRICT_RESUME_FAILED_MESSAGE =
    'This stopped chat cannot be continued because the saved SDK session could not be resumed. Start a new chat manually.';

export interface StoppedChatResumeState {
    resumable: boolean;
    reason?: typeof STOPPED_CHAT_STRICT_RESUME_FAILED_REASON;
    message?: string;
    failedAt?: string;
    sdkSessionId?: string;
}

export function getStoppedChatResumeState(
    source: { metadata?: unknown } | null | undefined,
): StoppedChatResumeState | null {
    if (!source) return null;
    const metadata = source.metadata as { stoppedChatResume?: unknown } | undefined;
    const state = metadata?.stoppedChatResume;
    if (!state || typeof state !== 'object' || Array.isArray(state)) return null;
    return state as StoppedChatResumeState;
}

export function getStoppedChatResumeUnavailableMessage(
    source: { metadata?: unknown } | null | undefined,
): string | null {
    const state = getStoppedChatResumeState(source);
    if (state?.resumable !== false || state.reason !== STOPPED_CHAT_STRICT_RESUME_FAILED_REASON) {
        return null;
    }
    return typeof state.message === 'string' && state.message.trim().length > 0
        ? state.message.trim()
        : STOPPED_CHAT_STRICT_RESUME_FAILED_MESSAGE;
}

export interface ChatPayload {
    readonly kind: 'chat';
    mode: ChatMode;
    prompt: string;
    /** Validated custom title to seed on a newly created conversation. */
    customTitle?: string;
    /** Opaque inbound request correlation carried through queued follow-up execution. */
    relayRequestId?: string;
    context?: ChatContext;
    /** Additional tools to inject (e.g., 'resolve-comments'). */
    tools?: string[];
    /** For follow-ups: the process ID of the existing conversation. */
    processId?: string;
    /** Internal strict-resume target captured when continuing a stopped chat. */
    resumeSessionId?: string;
    attachments?: Attachment[];
    imageTempDir?: string;
    workspaceId?: string;
    folderPath?: string;
    workingDirectory?: string;
    /** Model override for this task. */
    model?: string;
    /** Shell command/path to run before the AI task. */
    beforeScript?: string;
    /** Shell command/path to run after the AI task (always runs, even if AI fails). */
    afterScript?: string;
    /** Ordered list of post-actions (scripts or skills) to run after the AI task. */
    postActions?: PostAction[];
    /** Base64 data-URLs to persist in the user conversation turn. */
    images?: string[];
    /**
     * AI provider to use for this chat task.
     * Defaults to the server-level default provider when omitted.
     * Supported values: 'copilot' | 'codex' | 'claude' | 'opencode' | 'freehand'.
     */
    provider?: ChatProvider;
    /**
     * For follow-ups: turn index the accepted user message occupies. Captured
     * when the message was accepted so a reconstructed continuation quotes only
     * the turns strictly before it, and the message itself is sent once — as
     * the prompt rather than as quoted history.
     */
    historyCutoffTurnIndex?: number;
    /** Per-turn reasoning-effort override, normalized to task config by queue validation. */
    reasoningEffort?: ReasoningEffort;
    /**
     * Style selected for this turn, retained through queued follow-ups. Presentation only — never affects
     * provider, model, effort, tools, or permissions. Validated at the queue
     * boundary; omission on a new task uses the configured server default.
     */
    chatStyle?: ChatStyle;
    /** Process ID of the failed chat this task restarts (`POST /api/queue/:id/retry`). */
    restartedFrom?: string;
}

export interface RunWorkflowPayload {
    readonly kind: 'run-workflow';
    workflowPath: string;
    workingDirectory: string;
    model?: string;
    params?: Record<string, string>;
    workspaceId?: string;
    /** Pre-filtered MCP server map to pass to the AI SDK for this pipeline run. */
    mcpServers?: Record<string, MCPServerConfig>;
}

export interface RunScriptPayload {
    readonly kind: 'run-script';
    script: string;
    workingDirectory?: string;
    scheduleId?: string;
}

export interface PrClassificationPayload {
    readonly kind: 'pr-classification';
    workspaceId: string;
    repoId: string;
    /** Canonical origin directory key used for durable classification state. */
    classificationStorageOriginId?: string;
    prId: string;
    headSha: string;
    prompt: string;
    workingDirectory?: string;
    skills?: string[];
    /** AI provider to use (optional; falls back to server default). */
    provider?: ChatProvider;
    /** Reasoning effort override for models that support it. */
    reasoningEffort?: ReasoningEffort;
}

export type DreamRunTrigger = 'manual' | 'idle';

export interface DreamRunPayload {
    readonly kind: 'dream-run';
    context?: Pick<ChatContext, 'autoProviderRouting'>;
    workspaceId: string;
    trigger: DreamRunTrigger;
    confidenceThreshold?: number;
    maxCandidates?: number;
    conversationLimit?: number;
    minIdleMs?: number;
    timeoutMs?: number;
    /** AI provider to use (optional; falls back to server default). */
    provider?: ChatProvider;
    /** Model override for this dream run. */
    model?: string;
    /** Reasoning effort override for models that support it. */
    reasoningEffort?: ReasoningEffort;
    workingDirectory?: string;
}

// ============================================================================
// Payload Union
// ============================================================================

export type TaskPayload = ChatPayload | RunWorkflowPayload | RunScriptPayload | PrClassificationPayload | DreamRunPayload;

// ============================================================================
// Type Guards
// ============================================================================

export function isChatPayload(payload: Record<string, unknown>): payload is Record<string, unknown> & ChatPayload {
    return payload.kind === 'chat';
}

export function isChatFollowUp(payload: Record<string, unknown>): payload is Record<string, unknown> & ChatPayload {
    return isChatPayload(payload) && !!payload.processId;
}

/**
 * Check whether a chat payload is an ask_user resume follow-up — the task the
 * answer-submit / startup re-enqueue paths schedule to resume a process whose
 * durable `pendingAskUserAnswer` was persisted after a restart.
 */
export function isAskUserResumePayload(payload: Record<string, unknown>): boolean {
    return isChatFollowUp(payload) && payload.context?.askUserResume === true;
}

export function isRunWorkflowPayload(payload: Record<string, unknown>): payload is Record<string, unknown> & RunWorkflowPayload {
    return payload.kind === 'run-workflow';
}

export function isRunScriptPayload(payload: Record<string, unknown>): payload is Record<string, unknown> & RunScriptPayload {
    return payload.kind === 'run-script';
}

export function isPrClassificationPayload(payload: Record<string, unknown>): payload is Record<string, unknown> & PrClassificationPayload {
    return payload.kind === 'pr-classification';
}

export function isDreamRunPayload(payload: Record<string, unknown>): payload is Record<string, unknown> & DreamRunPayload {
    return payload.kind === 'dream-run';
}

export function hasTaskGenerationContext(payload: Record<string, unknown>): boolean {
    return isChatPayload(payload) && !!payload.context?.taskGeneration;
}

export function hasResolveCommentsContext(payload: Record<string, unknown>): boolean {
    return isChatPayload(payload) && !!payload.context?.resolveComments;
}

export function hasResolveDiffCommentsMultiContext(payload: Record<string, unknown>): boolean {
    return isChatPayload(payload) && !!payload.context?.resolveDiffCommentsMulti;
}

export function hasReplicationContext(payload: Record<string, unknown>): boolean {
    return isChatPayload(payload) && !!payload.context?.replication;
}

export function hasCommitChatContext(payload: Record<string, unknown>): boolean {
    return isChatPayload(payload) && !!payload.context?.commitChat;
}

export function hasPullRequestChatContext(payload: Record<string, unknown>): boolean {
    return isChatPayload(payload) && !!payload.context?.pullRequestChat;
}

export function hasNoteChatContext(payload: Record<string, unknown>): boolean {
    return isChatPayload(payload) && !!payload.context?.noteChat;
}

export function hasNoteCreateContext(payload: Record<string, unknown>): boolean {
    return isChatPayload(payload) && !!payload.context?.noteCreate;
}

/** Check whether a value is the inherited Lens Chat mode marker. */
export function isInheritedLensChatMode(value: unknown): value is InheritedLensChatMode {
    if (!value || typeof value !== 'object') return false;
    const candidate = value as Record<string, unknown>;
    return candidate.inherited === true && candidate.source === 'features.commitChatLens';
}

export function hasRalphContext(payload: Record<string, unknown>): boolean {
    return isChatPayload(payload) && !!payload.context?.ralph;
}

export function hasClassifyDiffContext(payload: Record<string, unknown>): boolean {
    if (!isChatPayload(payload)) return false;
    const ctx = payload.context?.classifyDiff;
    return !!ctx && typeof ctx.repoId === 'string' && typeof ctx.prId === 'string' && typeof ctx.headSha === 'string';
}

export function isRalphMode(payload: Record<string, unknown>): boolean {
    return isChatPayload(payload) && payload.mode === 'ralph';
}

/**
 * True for the follow-up turn Ralph sends when a final check completed but its
 * RALPH_FINAL_CHECK_RESULT block could not be parsed.
 *
 * Repair turns run as chat follow-ups so the checker's findings stay in
 * context; this flag is what lets the follow-up path route their completion
 * back into final-check handling without doing the same for ordinary
 * ralph-mode follow-ups.
 */
export function isRalphFinalCheckRepairTurn(payload: Record<string, unknown>): boolean {
    if (!isRalphMode(payload)) return false;
    const finalCheck = (payload as unknown as ChatPayload).context?.ralph?.finalCheck as
        Record<string, unknown> | undefined;
    return finalCheck?.repairTurn === true;
}

// ============================================================================
// Ralph Context Accessors (single source of truth)
// ============================================================================

/**
 * Resolves Ralph orchestration context from any task-or-process shape, or null.
 *
 * Precedence:
 *   1. `payload.context.ralph` (authoritative for live queue tasks)
 *   2. `metadata.ralph`        (denormalized projection on AIProcess history)
 *   3. `null`
 *
 * `payload.mode === 'ralph'` is intentionally NOT consulted — it is a routing
 * flag, not a context source.
 */
export function getRalphContext(
    source: { payload?: unknown; metadata?: unknown } | null | undefined,
): RalphContext | null {
    if (!source) return null;
    const payload = source.payload as { context?: { ralph?: unknown } } | undefined;
    const fromPayload = payload?.context?.ralph;
    if (fromPayload && typeof fromPayload === 'object') {
        return fromPayload as RalphContext;
    }
    const metadata = source.metadata as { ralph?: unknown } | undefined;
    const fromMetadata = metadata?.ralph;
    if (fromMetadata && typeof fromMetadata === 'object') {
        return fromMetadata as RalphContext;
    }
    return null;
}

/** True iff the source carries any Ralph orchestration context (any phase). */
export function isRalphTask(
    source: { payload?: unknown; metadata?: unknown } | null | undefined,
): boolean {
    return getRalphContext(source) !== null;
}

export function getForEachContext(
    source: { payload?: unknown; metadata?: unknown } | null | undefined,
): ForEachContext | null {
    if (!source) return null;
    const payload = source.payload as { context?: { forEach?: unknown } } | undefined;
    const fromPayload = payload?.context?.forEach;
    if (fromPayload && typeof fromPayload === 'object') {
        return fromPayload as ForEachContext;
    }
    const metadata = source.metadata as { forEach?: unknown } | undefined;
    const fromMetadata = metadata?.forEach;
    if (fromMetadata && typeof fromMetadata === 'object') {
        return fromMetadata as ForEachContext;
    }
    return null;
}

export function getMapReduceContext(
    source: { payload?: unknown; metadata?: unknown } | null | undefined,
): MapReduceContext | null {
    if (!source) {
        return null;
    }
    const payload = source.payload as { context?: { mapReduce?: unknown } } | undefined;
    const fromPayload = payload?.context?.mapReduce;
    if (fromPayload && typeof fromPayload === 'object') {
        return fromPayload as MapReduceContext;
    }
    const metadata = source.metadata as { mapReduce?: unknown } | undefined;
    const fromMetadata = metadata?.mapReduce;
    if (fromMetadata && typeof fromMetadata === 'object') {
        return fromMetadata as MapReduceContext;
    }
    return null;
}

/**
 * Resolves the generic task-group tag from any task-or-process shape, or null.
 *
 * Precedence:
 *   1. `payload.context.taskGroup` (authoritative for live queue tasks)
 *   2. `metadata.taskGroup`        (denormalized projection on AIProcess history)
 *   3. `null`
 */
export function getTaskGroupRef(
    source: { payload?: unknown; metadata?: unknown } | null | undefined,
): TaskGroupRef | null {
    if (!source) return null;
    const payload = source.payload as { context?: { taskGroup?: unknown } } | undefined;
    const fromPayload = payload?.context?.taskGroup;
    if (isTaskGroupRef(fromPayload)) {
        return fromPayload;
    }
    const metadata = source.metadata as { taskGroup?: unknown } | undefined;
    const fromMetadata = metadata?.taskGroup;
    if (isTaskGroupRef(fromMetadata)) {
        return fromMetadata;
    }
    return null;
}

/** Structural validation for persisted/transported task-group tags. */
export function isTaskGroupRef(value: unknown): value is TaskGroupRef {
    if (!value || typeof value !== 'object') return false;
    const candidate = value as Partial<TaskGroupRef>;
    return typeof candidate.groupId === 'string' && candidate.groupId.trim().length > 0
        && typeof candidate.groupType === 'string' && candidate.groupType.trim().length > 0
        && typeof candidate.role === 'string' && candidate.role.trim().length > 0
        && typeof candidate.workspaceId === 'string' && candidate.workspaceId.trim().length > 0;
}

export function isForEachGenerationContext(context: ForEachContext | null | undefined): context is ForEachGenerationContext {
    return context?.kind === 'generation';
}

export function isMapReduceGenerationContext(context: MapReduceContext | null | undefined): context is MapReduceGenerationContext {
    return (context as { kind?: unknown } | null | undefined)?.kind === 'generation';
}

/**
 * Computes the value to assign to `AIProcess.metadata.ralph` from a queued task
 * payload. Returns `undefined` for non-chat payloads or chat payloads without
 * ralph context. This is the single payload→metadata projection point.
 */
export function serializeRalphMetadata(payload: unknown): RalphContext | undefined {
    if (!payload || typeof payload !== 'object') return undefined;
    if (!isChatPayload(payload as Record<string, unknown>)) return undefined;
    const ralph = (payload as ChatPayload).context?.ralph;
    return ralph ?? undefined;
}

export function serializeForEachMetadata(payload: unknown): ForEachContext | undefined {
    if (!payload || typeof payload !== 'object') return undefined;
    if (!isChatPayload(payload as Record<string, unknown>)) return undefined;
    const forEach = (payload as ChatPayload).context?.forEach;
    return forEach ?? undefined;
}

export function serializeMapReduceMetadata(payload: unknown): MapReduceContext | undefined {
    if (!payload || typeof payload !== 'object') {
        return undefined;
    }
    if (!isChatPayload(payload as Record<string, unknown>)) {
        return undefined;
    }
    const mapReduce = (payload as ChatPayload).context?.mapReduce;
    return mapReduce ?? undefined;
}

/**
 * Computes `AIProcess.metadata.commitChat` from a queued task payload. Returns
 * undefined for non-chat payloads and for chat payloads without commit context,
 * so normal/PR/Work Item chats, workflows, and scripts store nothing.
 */
export function serializeCommitChatMetadata(payload: unknown): CommitChatContext | undefined {
    if (!payload || typeof payload !== 'object') return undefined;
    if (!isChatPayload(payload as Record<string, unknown>)) return undefined;
    return readCommitChatContext((payload as ChatPayload).context?.commitChat);
}

/**
 * Computes `AIProcess.metadata.pullRequestChat` from a queued task payload.
 * Returns undefined for non-chat payloads and for chat payloads without PR
 * context, so normal/commit/note chats, workflows, and scripts store nothing.
 */
export function serializePullRequestChatMetadata(payload: unknown): PullRequestChatContext | undefined {
    if (!payload || typeof payload !== 'object') return undefined;
    if (!isChatPayload(payload as Record<string, unknown>)) return undefined;
    return readPullRequestChatContext((payload as ChatPayload).context?.pullRequestChat);
}

export function serializeTaskGroupMetadata(payload: unknown): TaskGroupRef | undefined {
    if (!payload || typeof payload !== 'object') return undefined;
    if (!isChatPayload(payload as Record<string, unknown>)) return undefined;
    const taskGroup = (payload as ChatPayload).context?.taskGroup;
    return isTaskGroupRef(taskGroup) ? taskGroup : undefined;
}

/**
 * Task kinds and task metadata readers shared by the coc server and the
 * dashboard: the task type table, post-action shape, commit and pull-request
 * chat anchors, and the stopped-chat resume rule. Browser-safe, no imports.
 */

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
    /** Retired: diff classification was removed; stored records of this kind stay hidden. */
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
// Post-Action Types
// ============================================================================

/** A single post-action to run after the AI task completes. */
export type PostAction =
    | { type: 'script'; script: string }
    | { type: 'skill'; skillName: string; prompt?: string };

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

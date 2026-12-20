import type { TaskTypeDef, CommitChatContext, PullRequestChatContext, StoppedChatResumeState } from './generated-runtime-types';
export type { TaskTypeDef, CommitChatContext, PullRequestChatContext, StoppedChatResumeState } from './generated-runtime-types';
import { TaskDefs, STOPPED_CHAT_STRICT_RESUME_FAILED_REASON, STOPPED_CHAT_STRICT_RESUME_FAILED_MESSAGE } from './generated-runtime-types';
export { TaskDefs, STOPPED_CHAT_STRICT_RESUME_FAILED_REASON, STOPPED_CHAT_STRICT_RESUME_FAILED_MESSAGE } from './generated-runtime-types';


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

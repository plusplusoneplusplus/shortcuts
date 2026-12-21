/** Shapes of the PR rows a chat shows, filled in by `usePrChatStatusItems`. */
import type { PrStatus, PrIdentity, PullRequestDiffStats, Reviewer } from '../../pull-requests/pr-utils';
import type { PrCheckRow } from '../../pull-requests/pr-derived-data';
import type { PrAssociationSource } from './prChatAssociation';

/** Per-PR fetch lifecycle for a card row. */
export type PrStatusCardItemState = 'loading' | 'ready' | 'error';
export type PrReviewerStatusState = 'loading' | 'ready' | 'error';

/**
 * Provider-agnostic auto-merge / auto-complete status (AC-04). A read-only,
 * UI-side mirror of the canonical forge `PullRequestAutoMerge` shape surfaced via
 * the PR-detail endpoint. GitHub maps it from REST `pulls.get`; ADO from
 * `autoCompleteSetBy` / `completionOptions` / `mergeStatus`.
 */
export interface PrAutoMergeInfo {
    /** Whether auto-merge (GitHub) / auto-complete (ADO) is enabled. */
    enabled: boolean;
    /** Unified lifecycle state. */
    state: 'not-enabled' | 'armed' | 'queued' | 'blocked' | string;
    /** Identity that enabled it, when known. */
    enabledBy?: { displayName?: string };
    /** Normalized merge method the provider will use ('squash' | 'merge' | …). */
    mergeMethod?: string;
    /** Reason the merge is blocked — only meaningful when `state` is 'blocked'. */
    blockedReason?: 'failing-checks' | 'pending-review' | 'conflicts' | 'blocked' | string;
}

/**
 * Minimal PR detail the card renders. Intentionally a subset of the canonical
 * `PullRequest` (pr-utils) so a fetched detail object can be passed directly.
 */
export interface PrStatusCardPr {
    number?: number;
    title: string;
    status: PrStatus | string;
    sourceBranch: string;
    targetBranch: string;
    mergedAt?: string;
    closedAt?: string;
    url?: string;
    /** PR author identity, when surfaced by the detail (rendered as `by <alias>` in the composer chip). */
    author?: PrIdentity;
    /** Auto-merge / auto-complete status (AC-04), when surfaced by the detail. */
    autoMerge?: PrAutoMergeInfo;
    /** Real diff stats (additions / deletions / changed files), when the detail carries them. */
    diffStats?: PullRequestDiffStats;
}

export interface PrStatusCardItem {
    /** Stable React key and retry id (e.g. `${originId}:${prId}`). */
    key: string;
    /** Workspace/repo id used to deep-link into PullRequestDetail. */
    repoId: string;
    /** Canonical origin id scoping the PR (used to arm CI auto-fix triggers). */
    originId?: string;
    /** PR id (number as a string) used by the REST + trigger endpoints. */
    prId?: string;
    /** PR number for display + deep-link (falls back to `pr.number`). */
    number: number;
    /** Per-PR fetch state. */
    state: PrStatusCardItemState;
    /** Loaded PR detail (present when `state === 'ready'`). */
    pr?: PrStatusCardPr;
    /** Error message shown when `state === 'error'`. */
    error?: string;
    /** Web URL from detection — fallback external "open" link before detail loads. */
    url?: string;
    /** Sort key — newer sorts first. ISO string or epoch number. */
    createdAt?: string | number;
    /** Per-PR CI-checks fetch lifecycle (AC-03) — undefined until first expanded. */
    checksState?: PrStatusCardItemState;
    /** Loaded check rows (present when `checksState === 'ready'`). */
    checks?: PrCheckRow[];
    /** Error message shown when `checksState === 'error'`. */
    checksError?: string;
    /** Per-PR reviewer fetch lifecycle — undefined until the eager reviewer fetch starts. */
    reviewersState?: PrReviewerStatusState;
    /** Loaded reviewers (present when `reviewersState === 'ready'`). */
    reviewers?: Reviewer[];
    /** Error message kept for diagnostics when `reviewersState === 'error'`. */
    reviewersError?: string;
    /**
     * Where the association came from. An item sourced only from `authored` has
     * no binding row of its own, so dismissing it must not issue a binding
     * DELETE (that would unbind the chat that actually opened the PR).
     */
    sources?: PrAssociationSource[];
    /**
     * This chat asked `create_pull_request` for auto-merge and it did not turn
     * on: the tool's reason. Shown while the PR is open without auto-merge.
     */
    autoMergeNotice?: { warning: string; reason?: string };
}

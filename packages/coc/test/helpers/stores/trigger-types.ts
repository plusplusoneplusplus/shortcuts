/**
 * A generic `event → action` framework. A `Trigger` binds an **event** (the
 * thing that is watched / fires) to an **action** (the thing that happens when
 * the event fires), scoped to a conversation `processId` and a `workspaceId`.
 *
 * This is intentionally shaped as a small, extensible abstraction:
 *  - `event` is a discriminated union of server-side condition monitors for
 *    CI failures and PR merges, and absolute Sentinel dates.
 *  - `action` is a discriminated union with one variant: `send-message`.
 *
 * The framework reuses existing plumbing rather than inventing new plumbing:
 *  - coc-server's pull request watches for timing (see `front-pr-watches.ts`)
 *  - `TaskQueueManager` to enqueue and `FollowUpExecutor` to deliver actions
 *  - the `cron-store.ts` SQLite persistence pattern (see `trigger-store.ts`)
 *
 * This file holds the types only.
 */

import type { PrAutoFixSource } from '@plusplusoneplusplus/forge';

// ============================================================================
// Status
// ============================================================================

/**
 * Lifecycle status of a trigger.
 * - `active`   — armed; the manager evaluates its event on each tick.
 * - `paused`   — temporarily disabled (manual or automatic pause); timer disarmed.
 * - `disarmed` — terminally stopped (PR merged/closed or manual delete).
 * - `expired`  — terminally stopped because the TTL elapsed.
 */
export type TriggerStatus = 'active' | 'paused' | 'disarmed' | 'expired';

// ============================================================================
// Event
// ============================================================================

/** The kind of condition a `condition-monitor` event watches. */
export type ConditionMonitorKind = 'ci-failure' | 'pr-merged';

/**
 * A server-side polling monitor. While the owning trigger is `active`, the
 * manager polls the watched condition on a steady cadence (`pollIntervalMs`)
 * and fires the action ONLY on a meaningful state transition. `lastSeenChecks`
 * carries the per-check last-seen conclusion so transitions can be detected
 * across ticks.
 */
export interface ConditionMonitorEvent {
    type: 'condition-monitor';
    monitor: 'ci-failure';
    /** Origin (provider account/repo) that owns the PR. */
    originId: string;
    /** Pull-request identifier (provider-specific id/number as string). */
    prId: string;
    /** Steady poll cadence in milliseconds. */
    pollIntervalMs: number;
    /** checkId → last-seen conclusion (e.g. `success`, `failure`, `pending`). */
    lastSeenChecks: Record<string, string>;
    /** Absence is CI-only; expanding authority requires explicit reauthorization. */
    repairScope?: 'ci' | 'ci-and-conflicts';
    /** Provider/host/repository/PR identity from the authoritative detail read. */
    prKey?: string;
    repairStatus?: string;
    conflictAttempts?: Record<string, number>;
    conflictAttemptKey?: string;
    conflictAwaitingHead?: string;
    conflictBlocked?: string;
    /** Conflict attempt key whose "gave up" notice was delivered to the owner thread. */
    conflictNoticeKey?: string;
    /**
     * Conflict attempt key the owner thread already knows about: a repair
     * fired for it, or a heads-up was steered into the thread's running turn.
     */
    conflictSteerKey?: string;
    repairDelivery?: {
        id: string; prompt: string; state: 'pending' | 'admitted' | 'blocked'; attempts: number; retryAt?: number;
        /** Stored on the repair turn's `turnSource`; never part of the prompt. */
        prAutoFix?: PrAutoFixSource;
        /**
         * PR head the failure was seen on. A request still waiting when the
         * head has moved on is outdated: the newer push gets its own CI verdict.
         */
        headSha?: string;
    };
    /**
     * Head commit SHA the retry counter is currently keyed to (AC-05). The empty
     * string is used as a stable sentinel when the provider snapshot omits a head
     * SHA, so the cap still accumulates. Reset (along with `attemptCount` /
     * `attemptNotified`) when a new commit changes the SHA.
     */
    attemptSha?: string;
    /**
     * Number of auto-fix attempts already FIRED for `attemptSha`. Gated at
     * `MAX_CI_FIX_ATTEMPTS`; once reached, no further fixes fire until a new
     * commit (new SHA) resets the count.
     */
    attemptCount?: number;
    /**
     * Whether the human has already been notified that the retry cap was hit for
     * `attemptSha`, so the notice surfaces once (not on every subsequent poll).
     */
    attemptNotified?: boolean;
    /**
     * When (epoch ms) a new CI failure on `attemptSha` was first seen while
     * other checks of that head were still running. The repair waits for them
     * (up to `CI_FAILURE_SETTLE_MAX_WAIT_MS`) so one turn sees every failure.
     */
    ciFailureWaitSince?: number;
    /**
     * Workflow runs CoC re-ran itself because every failure of the head was a
     * CI infrastructure failure (coc-native's `classifyCiInfraFailure`). `runs` maps a run
     * key (`host/owner/repo/runId`) to the run attempt that was re-run. Reset
     * when the head SHA changes; caps: one rerun per run,
     * `MAX_INFRA_RERUNS_PER_HEAD` per head.
     */
    infraReruns?: { sha: string; runs: Record<string, number>; note?: string };
}

/**
 * A provider-qualified pull request, watched by URL with this server's own
 * credentials (no clone or workspace needed). `workspaceId`/`originId` are
 * recorded only when the PR was picked from a local workspace.
 */
export interface PrIdentity {
    provider: 'github' | 'ado';
    /** `github.com`, `dev.azure.com`, or `<org>.visualstudio.com`. */
    host: string;
    /** `owner/repo` (GitHub) or `org/project/repo` (ADO). */
    repoPath: string;
    number: number;
    /** Canonical web URL of the PR. */
    url: string;
    workspaceId?: string;
    originId?: string;
}

/** Last PR state the merge watch observed. */
export type WatchedPrStatus = 'open' | 'draft' | 'merged' | 'closed';

/**
 * One-shot watch that wakes the owning Sentinel when a PR merges. Read and
 * login failures never fire: they are recorded in `lastError` and retried with
 * backoff (`consecutiveErrors`) while the trigger stays active.
 */
export interface PrMergedMonitorEvent {
    type: 'condition-monitor';
    monitor: 'pr-merged';
    pr: PrIdentity;
    pollIntervalMs: number;
    lastSeenStatus?: WatchedPrStatus;
    /** PR title last read from the provider (untrusted display data). */
    lastSeenTitle?: string;
    /** Merge commit recorded when the watch saw `merged` (untrusted display data). */
    mergeCommit?: string;
    lastError?: { message: string; at: string };
    consecutiveErrors: number;
    /** First terminal observation is immutable, even if the PR is reopened. */
    terminalObservation?: { status: 'merged' | 'closed'; observedAt: string };
}

/** Discriminated union of all event variants. */
export interface DateTimeTriggerEvent {
    type: 'date-time';
    monitor?: never;
    firesAt: string;
    timeZone: string;
}

export type TriggerEvent = ConditionMonitorEvent | PrMergedMonitorEvent | DateTimeTriggerEvent;

// ============================================================================
// Action (discriminated union — only `send-message` built this iteration)
// ============================================================================

/**
 * Mode a `send-message` action delivers its prompt in. `inherit` runs the
 * follow-up in the target conversation's own mode (e.g. a Sentinel chat).
 */
export type TriggerActionMode = 'autopilot' | 'inherit';

/**
 * Deliver a message (follow-up) into a conversation. The `processId` is the
 * conversation the message lands in (usually the same conversation the trigger
 * is bound to — i.e. the process the PR banner is rendered in).
 */
export interface SendMessageAction {
    type: 'send-message';
    processId: string;
    prompt: string;
    mode: TriggerActionMode;
}

/** Discriminated union of all action variants. */
export type TriggerAction = SendMessageAction;

// ============================================================================
// Sentinel To-do binding
// ============================================================================

/**
 * Binds a trigger to an item of its owning Sentinel's to-do ledger.
 * The Sentinel chat is `trigger.processId`; the trigger never writes the item.
 */
export interface SentinelOvertureBinding {
    kind: 'sentinel-todo';
    itemId: string;
    /** Optional "When it fires" guidance passed to the Sentinel verbatim. */
    instruction?: string;
    armedBy: 'user' | 'sentinel';
    armedAt: string;
    /** Presentation cleared; retained delivery receipts preserve dedupe. */
    removedAt?: string;
    /** Owner-scoped authoring receipt for safe create retries. */
    idempotencyKey?: string;
    delegatedPr?: { jobId: string; receiptId: string };
}

/**
 * Terminal result of a one-shot trigger. `fired` posted (or is posting) the
 * wake message; `closed-unmerged` and `skipped` posted nothing; `error` is a
 * terminal failure such as a missing Sentinel chat.
 */
export type TriggerOutcome = 'fired' | 'closed-unmerged' | 'skipped' | 'error';

/**
 * Durable record of a wake message, saved before queue work with the one-shot
 * outcome or repeating result. Recovery replays pending wakes; `deliveryId`
 * rides on queued/buffered messages and persisted turns for dedupe.
 */
export interface TriggerDelivery {
    deliveryId: string;
    firedAt: string;
    reason: 'merged' | 'closed' | 'run-now' | 'due';
    state: 'pending' | 'delivered' | 'failed';
    deliveredAt?: string;
    /** Item revision captured when the fire committed. */
    itemRevision?: number;
    /** Delivery admission failures, independent of provider-read errors. */
    consecutiveErrors?: number;
}

// ============================================================================
// Trigger
// ============================================================================

export interface Trigger {
    /** Unique trigger identifier (e.g. `trigger_<random>`). */
    id: string;

    /** Workspace (repo) this trigger belongs to. */
    workspaceId: string;

    /** Conversation (process) the action targets. */
    processId: string;

    /** Current status. */
    status: TriggerStatus;

    /** The watched event. */
    event: TriggerEvent;

    /** The action fired when the event fires. */
    action: TriggerAction;

    /**
     * Suppression guard: while a fire is in flight (action delivered but not
     * yet complete), further fires are suppressed so only one fix runs at a
     * time. Cleared when the action completes.
     */
    inFlight: boolean;

    /** ISO timestamp of creation. */
    createdAt: string;

    /**
     * ISO timestamp when the trigger auto-expires (createdAt + TTL), or `null`
     * for rules that never expire (one-shot wake rules).
     */
    expiresAt: string | null;

    /** ISO timestamp of last tick (null if never ticked). */
    lastTickAt: string | null;

    /**
     * ISO timestamp of the next watch tick or pending-delivery retry. Persisted
     * so watching and delivery can be re-armed across server restarts.
     */
    nextTickAt: string | null;

    /** Optimistic-concurrency revision for edits and lifecycle changes, not poll bookkeeping. */
    revision: number;

    /** Present on Sentinel To-do wake rules. */
    binding?: SentinelOvertureBinding;

    /** Terminal one-shot result (set together with a terminal status). */
    outcome?: TriggerOutcome;
    outcomeReason?: string;

    /** Durable wake-message delivery; repeating rules retain their latest receipt. */
    delivery?: TriggerDelivery;
}

// ============================================================================
// Change events (for WebSocket/SSE broadcasting)
// ============================================================================

export interface TriggerChangeEvent {
    type:
        | 'trigger-created'
        | 'trigger-updated'
        | 'trigger-fired'
        | 'trigger-disarmed'
        | 'trigger-expired'
        | 'trigger-paused';
    trigger: Trigger;
}

// Runtime constants and helpers (TTL, poll cadences, repair limits,
// `isTriggerExpired`) live in coc-native's `trigger-lifecycle`.

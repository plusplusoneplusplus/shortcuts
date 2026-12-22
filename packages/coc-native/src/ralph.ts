/**
 * The Ralph loop's pure logic, run natively (`rust/core/src/ralph/`): the
 * progress.md journal grammar, every Ralph prompt, the submit-result parser,
 * and the decisions after an iteration and after a final check (which parse
 * the loop signal, the RALPH_NEEDS_INPUT question batch and the final-check
 * result). Was coc `server/ralph/portable/` and `server/ralph/synthesis-prompt.ts`.
 *
 * This file keeps those names and shapes, and the session record contracts
 * persisted in `session.json`. AI calls, queue enqueue, timers and file IO
 * stay in coc. Agent JSON the native parser rejects is reported with this
 * engine's own `JSON.parse` message, as before.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

/** The slice of the addon this capability needs. */
export interface NativeRalphAddon {
    ralphParseProgressSections: typeof Bindings.ralphParseProgressSections;
    ralphFormatProgressSection: typeof Bindings.ralphFormatProgressSection;
    ralphFormatHumanInputSection: typeof Bindings.ralphFormatHumanInputSection;
    ralphBuildIterationPrompt: typeof Bindings.ralphBuildIterationPrompt;
    ralphBuildFinalCheckPrompt: typeof Bindings.ralphBuildFinalCheckPrompt;
    ralphBuildSubmitPrompt: typeof Bindings.ralphBuildSubmitPrompt;
    ralphBuildSynthesisPrompt: typeof Bindings.ralphBuildSynthesisPrompt;
    ralphSynthesisHintMaxLength: typeof Bindings.ralphSynthesisHintMaxLength;
    ralphParseSubmitResult: typeof Bindings.ralphParseSubmitResult;
    ralphDecideIterationActions: typeof Bindings.ralphDecideIterationActions;
    ralphDecideFinalCheckActions: typeof Bindings.ralphDecideFinalCheckActions;
}

const ADDON_FUNCTIONS: readonly (keyof NativeRalphAddon)[] = [
    'ralphParseProgressSections',
    'ralphFormatProgressSection',
    'ralphFormatHumanInputSection',
    'ralphBuildIterationPrompt',
    'ralphBuildFinalCheckPrompt',
    'ralphBuildSubmitPrompt',
    'ralphBuildSynthesisPrompt',
    'ralphSynthesisHintMaxLength',
    'ralphParseSubmitResult',
    'ralphDecideIterationActions',
    'ralphDecideFinalCheckActions',
];

function isRalphAddon(addon: unknown): addon is NativeRalphAddon {
    const candidate = addon as Record<string, unknown> | null;
    return !!candidate && ADDON_FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

let cached: NativeRalphAddon | undefined;

/** Required Ralph capability; a missing or stale addon is a hard error. */
export function loadNativeRalph(): NativeRalphAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isRalphAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the Ralph capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** `JSON.parse`'s message for agent JSON the native parser rejected. */
function jsonParseError(raw: string): string {
    try {
        JSON.parse(raw);
        return 'Unsupported JSON value';
    } catch (err) {
        return err instanceof Error ? err.message : String(err);
    }
}

/** Parse native JSON, turning `{"$undefined":true}` markers back into `undefined` keys. */
function fromNativeJson<T>(json: string): T {
    return restoreUndefined(JSON.parse(json)) as T;
}

function restoreUndefined(value: unknown): unknown {
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) value[i] = restoreUndefined(value[i]);
        return value;
    }
    if (value && typeof value === 'object') {
        const record = value as Record<string, unknown>;
        const keys = Object.keys(record);
        if (keys.length === 1 && record['$undefined'] === true) return undefined;
        for (const key of keys) record[key] = restoreUndefined(record[key]);
    }
    return value;
}

// ============================================================================
// Session records and parse results
// ============================================================================

export type RalphExitSignal = 'RALPH_NEXT' | 'RALPH_COMPLETE' | 'RALPH_NEEDS_INPUT' | 'NONE';

export type RalphSessionPhase = 'grilling' | 'executing' | 'awaiting-input' | 'complete';

export type RalphTerminalReason =
    | 'RALPH_COMPLETE'
    | 'MANUAL_VERIFICATION_ONLY'
    | 'CAP_REACHED'
    | 'CANCELLED'
    | 'NO_SIGNAL'
    | 'USER_STOPPED';

export type RalphSessionCompleteReason =
    | 'signal'
    | 'manual-verification-only'
    | 'cap'
    | 'no-signal'
    | 'iteration-enqueue-failed'
    | 'iteration-failed'
    | 'user-stopped'
    | 'final-check-failed'
    | 'final-check-enqueue-failed'
    | 'final-check-session-missing'
    | 'final-check-gap-loop-start-failed'
    | 'final-check-gap-enqueue-failed';

export interface RalphIterationRecord {
    iteration: number;
    /** 1-based index of the loop this iteration belongs to. */
    loopIndex: number;
    taskId: string;
    processId: string;
    startedAt: string;
    endedAt?: string;
    status: 'running' | 'completed' | 'failed' | 'cancelled';
    exitSignal?: RalphExitSignal;
    /**
     * HEAD SHA of the checkout after this iteration completed; absent on
     * legacy sessions and when git could not be read.
     */
    headSha?: string;
}

/**
 * Portable mirror of the CoC-server `WorktreeMetadata` contract (which lives in
 * `@plusplusoneplusplus/coc-shared/coc`). Duplicated here so the dependency-free
 * portable Ralph record can carry the worktree that backs a session without
 * importing coc-shared. Structurally compatible: the
 * server assigns its `WorktreeMetadata` straight into this field.
 */
export interface RalphWorktreeMetadata {
    /** Stable id for this worktree run (usually the Ralph session id). */
    id: string;
    /** Workspace whose checkout this worktree was branched from. */
    workspaceId: string;
    /** Absolute path to the isolated worktree checkout on the target server. */
    path: string;
    /** Dedicated branch created for this run, e.g. `coc/<slug>-<short-id>`. */
    branch: string;
    /** Requested base ref/branch/SHA, if any; omitted when based on `HEAD`. */
    baseRef?: string;
    /** Resolved commit SHA the worktree branch was created from. */
    baseSha: string;
    /** ISO timestamp when the worktree was created. */
    createdAt: string;
    /** Whether the source checkout had uncommitted changes at creation time. */
    sourceDirty: boolean;
    /** Human-facing warning surfaced when `sourceDirty` is true. */
    sourceDirtyWarning?: string;
    /** Linked queued process id, when known. */
    processId?: string;
    /** Linked Ralph session id, when the worktree backs a Ralph session. */
    ralphSessionId?: string;
    /** Lifecycle status; `cleaned` once the checkout has been removed. */
    status: 'active' | 'cleaned';
    /** ISO timestamp when the checkout was removed via cleanup, if cleaned. */
    cleanedAt?: string;
}

/** Metadata for a single goal-phase (loop) within a Ralph session. */
export interface RalphLoopRecord {
    /** 1-based loop index. */
    loopIndex: number;
    goal: string;
    startIteration: number;
    endIteration?: number;
    terminalReason?: RalphTerminalReason;
    startedAt: string;
    completedAt?: string;
}

export interface RalphSessionRecord {
    sessionId: string;
    workspaceId: string;
    originalGoal: string;
    maxIterations: number;
    currentIteration: number;
    phase: RalphSessionPhase;
    /**
     * HEAD SHA of the workspace checkout at session creation (non-worktree
     * sessions). Gives later automation (e.g. PR submit) the exact
     * `baselineSha..HEAD` commit range this session produced. Absent on
     * legacy sessions and when the SHA could not be resolved at creation.
     */
    baselineSha?: string;
    startedAt: string;
    completedAt?: string;
    terminalReason?: RalphTerminalReason;
    /** Whole-session outcome persisted before terminal publication; absent during checks/repair/gap loops. */
    completion?: {
        reason: RalphSessionCompleteReason;
        processId: string;
        totalIterations: number;
        completedAt: string;
    };
    iterations: RalphIterationRecord[];
    /** Multi-loop history. Absent on pre-existing single-loop sessions. */
    loops?: RalphLoopRecord[];
    /** Final-check automation records. Absent on legacy sessions. */
    finalChecks?: RalphFinalCheckRecord[];
    /** PR-submit automation records. Absent on legacy sessions. */
    submits?: RalphSubmitRecord[];
    /**
     * The isolated Git worktree backing this session, when the session was
     * launched with opt-in worktree execution. Lets resume/continue/final-check
     * and the dashboard chip recover the worktree without re-deriving it.
     * Absent on non-worktree sessions.
     */
    worktree?: RalphWorktreeMetadata;
    /**
     * The question batch the session is waiting on while
     * `phase === 'awaiting-input'`. Cleared when the user answers or stops
     * the session. Absent on sessions that never asked.
     */
    pendingInput?: RalphPendingInput;
    /** Answers the user gave to earlier RALPH_NEEDS_INPUT batches, oldest first. */
    humanInputs?: RalphHumanInput[];
}

/** A RALPH_NEEDS_INPUT request persisted on the session until answered. */
export interface RalphPendingInput {
    /** The iteration that asked. */
    iteration: number;
    taskId: string;
    processId: string;
    requestedAt: string;
    request: RalphInputRequest;
}

/** One answered question from a RALPH_NEEDS_INPUT batch. */
export interface RalphHumanAnswer {
    question: string;
    answer: string | string[];
}

/** The user's reply to a RALPH_NEEDS_INPUT batch, carried into the next iteration. */
export interface RalphHumanInput {
    /** The iteration that asked. */
    iteration: number;
    answeredAt: string;
    answers: RalphHumanAnswer[];
    note?: string;
}

export interface ParsedProgressSection {
    iteration: number;
    signal: RalphExitSignal;
    timestamp: string;
    body: string;
}

export type RalphFinalCheckStatus = 'queued' | 'running' | 'completed' | 'failed';

/** Metadata record for one final-check run within a Ralph session. */
export interface RalphFinalCheckRecord {
    /** 1-based index of this check within the session. */
    checkIndex: number;
    /** The loop index that triggered this check (the loop that just completed). */
    loopIndex: number;
    /** The iteration number of the last iteration in the triggering loop. */
    sourceIteration: number;
    taskId?: string;
    processId?: string;
    startedAt: string;
    completedAt?: string;
    status: RalphFinalCheckStatus;
    /** Undefined while running; set on completion or failure. */
    hasGaps?: boolean;
    gapCount?: number;
    /** True if a gap-fix loop was started after this check. */
    gapLoopStarted?: boolean;
    /** The loopIndex of the gap-fix loop started, if any. */
    gapLoopIndex?: number;
    /** True when the gap-fix-loop cap was reached and no new loop was started. */
    capReached?: boolean;
    /** True when gapFixGoal was absent but synthesized server-side. */
    goalSynthesized?: boolean;
    /**
     * Set once a format-repair turn has been requested for this check.
     * Bounds the repair to exactly one attempt, across restarts.
     */
    repairAttempted?: boolean;
}

export type RalphSubmitStatus = 'queued' | 'running' | 'completed' | 'failed';

/** Metadata record for one PR-submit run within a Ralph session. */
export interface RalphSubmitRecord {
    /** 1-based index of this submit within the session. */
    submitIndex: number;
    taskId?: string;
    processId?: string;
    startedAt: string;
    completedAt?: string;
    status: RalphSubmitStatus;
    /** URL of the created pull request; set on successful completion. */
    prUrl?: string;
    prNumber?: number;
    /** Commit SHAs included in the pull request, oldest first. */
    commitShas?: string[];
    /** Failure reason; set when status is 'failed'. */
    error?: string;
}

export type RalphSubmitParseStatus = 'submitted' | 'failed' | 'unparseable';

/**
 * Parsed outcome of a PR-submit agent response (the RALPH_SUBMIT_RESULT
 * JSON block the submit prompt instructs the agent to end with).
 */
export interface RalphSubmitResult {
    status: RalphSubmitParseStatus;
    /** URL of the created pull request; present when status is 'submitted'. */
    prUrl?: string;
    prNumber?: number;
    /** Commit SHAs included in the pull request, oldest first. */
    commitShas?: string[];
    /**
     * Failure reason reported by the agent when status is 'failed', or the
     * parse-error detail when status is 'unparseable'.
     */
    error?: string;
}

export interface FinalCheckGap {
    id: string;
    title: string;
    evidence: string;
    recommendedAction: string;
    validation?: string;
}

export type FinalCheckParseStatus =
    | 'clean'
    | 'gaps'
    | 'invalid'
    | 'unparseable';

export interface FinalCheckResult {
    status: FinalCheckParseStatus;
    hasGaps: boolean;
    summary: string;
    gaps: FinalCheckGap[];
    /**
     * Focused gap-fix goal. Present when hasGaps is true.
     * When the AI omitted it but hasGaps is true, this field contains a
     * synthesized goal and `goalSynthesized` is true.
     */
    gapFixGoal?: string;
    /** True when gapFixGoal was absent in the AI response and was synthesized. */
    goalSynthesized?: boolean;
    /** Raw error message when status is 'unparseable' or 'invalid'. */
    error?: string;
}

/** Answer types a RALPH_NEEDS_INPUT question may use (mirrors `ask_user`). */
export type RalphInputQuestionType = 'select' | 'multi-select' | 'yes-no' | 'confirm' | 'text';

export interface RalphInputOption {
    value: string;
    label: string;
    description?: string;
}

/** One question in a RALPH_NEEDS_INPUT batch; `ask_user` shape plus a recommendation. */
export interface RalphInputQuestion {
    question: string;
    type: RalphInputQuestionType;
    options?: RalphInputOption[];
    defaultValue?: string | string[];
    /** The agent's recommended answer, used by "Use recommendation". */
    recommendation: string | string[];
}

/** The single question batch an iteration may raise with RALPH_NEEDS_INPUT. */
export interface RalphInputRequest {
    /** What the agent found and why it is blocked. */
    context: string;
    questions: RalphInputQuestion[];
}


// ============================================================================
// Journal, prompts and parsers
// ============================================================================

export interface FormatProgressSectionInput {
    iteration: number;
    signal: RalphExitSignal;
    timestamp: string;
    body?: string;
}

/** Format one Ralph progress.md iteration block using the canonical heading. */
export function formatProgressSection(input: FormatProgressSectionInput): string {
    return loadNativeRalph().ralphFormatProgressSection(input.iteration, input.signal, input.timestamp, input.body ?? undefined);
}

/** Parse the iteration sections of a progress.md journal (em dash or legacy hyphen headings). */
export function parseProgressSections(progressMd: string): ParsedProgressSection[] {
    return JSON.parse(loadNativeRalph().ralphParseProgressSections(progressMd)) as ParsedProgressSection[];
}

/**
 * Format the `## Human input — <ts>` progress.md section appended when the
 * user answers a RALPH_NEEDS_INPUT batch. Its header does not match the
 * iteration grammar, so journal signal recovery ignores it.
 */
export function formatHumanInputSection(input: RalphHumanInput, request?: RalphInputRequest): string {
    return loadNativeRalph().ralphFormatHumanInputSection(JSON.stringify(input), request?.context);
}

export interface BuildRalphIterationPromptInput {
    /** The user's original goal text from the grilling phase. */
    originalGoal?: string;
    /** Absolute path to the per-session progress.md. */
    progressPath?: string;
    /** Absolute path to the per-session context.md. */
    contextPath?: string;
    /** Current iteration number (1-based). Defaults to 1 when omitted. */
    currentIteration?: number;
    /** Maximum iterations allowed in this loop. Defaults to 20 when omitted. */
    maxIterations?: number;
    /** The user's answers to the previous RALPH_NEEDS_INPUT batch, if resuming from one. */
    humanInput?: RalphHumanInput;
}

/** The user prompt of each Ralph iteration: skill pointer, session state, then the goal block. */
export function buildRalphIterationPrompt(input: BuildRalphIterationPromptInput = {}): string {
    return loadNativeRalph().ralphBuildIterationPrompt(JSON.stringify(input));
}

export interface BuildFinalCheckPromptInput {
    /** The original goal text or a path to goal.md. */
    originalGoal: string;
    /** Path to progress.md for this session. */
    progressPath: string;
    sessionId: string;
    workspaceId: string;
    /** 1-based loop index that just completed. */
    loopIndex: number;
    /** The last iteration number of the completed loop. */
    sourceIteration: number;
}

/** The user-message prompt for one read-only final-check task. */
export function buildFinalCheckPrompt(input: BuildFinalCheckPromptInput): string {
    return loadNativeRalph().ralphBuildFinalCheckPrompt(JSON.stringify(input));
}

export interface BuildRalphSubmitPromptInput {
    /** The original goal text or a path to goal.md. */
    originalGoal: string;
    /** Path to progress.md for this session. */
    progressPath: string;
    sessionId: string;
    /** 1-based index of this submit within the session. */
    submitIndex: number;
    /** HEAD SHA recorded at session creation; absent on legacy sessions. */
    baselineSha?: string;
    /** HEAD SHA after the session's last completed iteration; closes the commit range. */
    endSha?: string;
    /** Commit SHAs already submitted by earlier submits of this session. */
    excludeShas?: string[];
    /** ISO timestamp of session creation (legacy commit-window fallback). */
    sessionStartedAt: string;
    /** ISO timestamp of session completion, if recorded. */
    sessionCompletedAt?: string;
}

/** The user-message prompt for one Ralph PR-submit task. */
export function buildRalphSubmitPrompt(input: BuildRalphSubmitPromptInput): string {
    return loadNativeRalph().ralphBuildSubmitPrompt(JSON.stringify(input));
}

/**
 * Parse the RALPH_SUBMIT_RESULT block of a PR-submit response. A missing
 * marker or JSON, malformed JSON or an unknown status yields `unparseable`
 * with the detail in `error`.
 */
export function parseRalphSubmitResult(response: string): RalphSubmitResult {
    return fromNativeJson(loadNativeRalph().ralphParseSubmitResult(response, jsonParseError));
}

/** Hard cap for the user-supplied synthesis hint, in UTF-16 units. Mirrors the route validator. */
export const RALPH_SYNTHESIS_HINT_MAX_LENGTH = 2000;

export interface BuildRalphSynthesisPromptInput {
    /** Optional one-line hint typed by the user into the message box. */
    extraGuidance?: string;
    /**
     * Pre-existing `## Goal` block from the last assistant turn; the model is
     * told to treat it as authoritative and keep its `[decision]` tags.
     */
    seedGoal?: string;
}

/**
 * The prompt enqueued when an ask-mode chat is promoted to a Ralph session:
 * load the `ultra-ralph` synthesis section and emit one `## Goal` block.
 */
export function buildRalphSynthesisPrompt(input: BuildRalphSynthesisPromptInput = {}): string {
    return loadNativeRalph().ralphBuildSynthesisPrompt(input.extraGuidance ?? undefined, input.seedGoal ?? undefined);
}

// ============================================================================
// Decisions
// ============================================================================

export type RalphProgressStagnationClassification = 'continue' | 'warn' | 'manualVerificationOnly';

export type RalphIterationCompletionReason = 'signal' | 'manual-verification-only' | 'cap';

export interface DecideRalphIterationActionsInput<TAdapterContext = Record<string, unknown>> {
    /** Raw assistant response from one completed Ralph execution iteration. */
    responseText: string;
    /** Queue/task identifier of the completed iteration in the host adapter. */
    taskId: string;
    /** Process/conversation identifier associated with the completed iteration. */
    processId: string;
    /** Workspace/session fields are opaque to this pure helper and passed through for adapters. */
    workspaceId?: string;
    sessionId?: string;
    originalGoal?: string;
    /** 1-based iteration counter. Defaults match the CoC Ralph adapter. */
    currentIteration?: number;
    maxIterations?: number;
    /**
     * Optional host-owned context that should be carried to follow-on intents
     * (for example schedule metadata). This module does not inspect it.
     */
    adapterContext?: TAdapterContext;
    /**
     * Optional host-provided recent journal sections for conservative stagnation
     * classification and inline-signal recovery. Must carry `iteration` so a
     * dropped inline signal can be recovered from the section the agent wrote for
     * the current iteration.
     */
    recentProgressSections?: Pick<ParsedProgressSection, 'iteration' | 'signal' | 'body'>[];
    /** Optional iteration-start timestamp to pass through to the record intent. */
    iterationStartMs?: number;
}

export interface RalphIterationDecision<TAdapterContext = Record<string, unknown>> {
    signal: RalphExitSignal;
    progress: string;
    currentIteration: number;
    maxIterations: number;
    shouldContinue: boolean;
    terminalReason?: RalphTerminalReason;
    completionReason?: RalphIterationCompletionReason;
    progressClassification: RalphProgressStagnationClassification;
    /** Parsed question batch when the iteration ended with a valid RALPH_NEEDS_INPUT block. */
    inputRequest?: RalphInputRequest;
    actions: RalphIterationAction<TAdapterContext>[];
}

interface RalphActionBase<TAdapterContext> {
    workspaceId?: string;
    sessionId?: string;
    adapterContext?: TAdapterContext;
}

export interface RalphRecordIterationAction<TAdapterContext = Record<string, unknown>>
    extends RalphActionBase<TAdapterContext> {
    type: 'recordIteration';
    iteration: number;
    maxIterations: number;
    signal: RalphExitSignal;
    progressBody: string;
    taskId: string;
    processId: string;
    shouldContinue: boolean;
    originalGoal?: string;
    terminalReason?: RalphTerminalReason;
    iterationStartMs?: number;
    /** Where the recorded signal came from: the inline response token or the journal fallback. */
    signalSource?: 'response' | 'journal';
}

export interface RalphEnqueueNextIterationAction<TAdapterContext = Record<string, unknown>>
    extends RalphActionBase<TAdapterContext> {
    type: 'enqueueNextIteration';
    iteration: number;
    maxIterations: number;
    originalGoal: string;
    continuationOfSessionId: string;
    displayName: string;
}

export interface RalphEnqueueFinalCheckAction<TAdapterContext = Record<string, unknown>>
    extends RalphActionBase<TAdapterContext> {
    type: 'enqueueFinalCheck';
    sourceIteration: number;
    maxIterations: number;
    originalGoal: string;
    continuationOfSessionId: string;
    terminalReason: Extract<RalphTerminalReason, 'RALPH_COMPLETE' | 'MANUAL_VERIFICATION_ONLY'>;
    completionReason: Extract<RalphIterationCompletionReason, 'signal' | 'manual-verification-only'>;
}

export interface RalphCompleteSessionAction<TAdapterContext = Record<string, unknown>>
    extends RalphActionBase<TAdapterContext> {
    type: 'completeSession';
    processId: string;
    totalIterations: number;
    terminalReason: Exclude<RalphTerminalReason, 'RALPH_COMPLETE' | 'MANUAL_VERIFICATION_ONLY'>;
    completionReason: 'cap';
}

export interface RalphSurfaceTerminalReasonAction<TAdapterContext = Record<string, unknown>>
    extends RalphActionBase<TAdapterContext> {
    type: 'surfaceTerminalReason';
    iteration: number;
    signal: RalphExitSignal;
    terminalReason: RalphTerminalReason;
    completionReason: RalphIterationCompletionReason;
    /** Where the signal came from: the inline response token or the journal fallback. */
    signalSource?: 'response' | 'journal';
}

/**
 * Pause the session until the user answers. The host persists the request,
 * moves the session to `awaiting-input`, and enqueues nothing.
 */
export interface RalphAwaitInputAction<TAdapterContext = Record<string, unknown>>
    extends RalphActionBase<TAdapterContext> {
    type: 'awaitInput';
    iteration: number;
    taskId: string;
    processId: string;
    request: RalphInputRequest;
}

export type RalphIterationAction<TAdapterContext = Record<string, unknown>> =
    | RalphRecordIterationAction<TAdapterContext>
    | RalphEnqueueNextIterationAction<TAdapterContext>
    | RalphEnqueueFinalCheckAction<TAdapterContext>
    | RalphCompleteSessionAction<TAdapterContext>
    | RalphSurfaceTerminalReasonAction<TAdapterContext>
    | RalphAwaitInputAction<TAdapterContext>;


export interface DecideRalphFinalCheckActionsInput<TAdapterContext = Record<string, unknown>> {
    /** Raw assistant response from the completed read-only final-check task. */
    responseText: string;
    taskId: string;
    processId: string;
    workspaceId?: string;
    sessionId?: string;
    checkIndex: number;
    loopIndex: number;
    sourceIteration: number;
    /** Explicit host-resolved cap for automated gap-fix loops. */
    maxGapFixLoops: number;
    /** Explicit session snapshot supplied by the host adapter. */
    session?: Pick<RalphSessionRecord, 'finalChecks'> | null;
    /** Optional final-check start timestamp; falls back to session metadata or nowIso. */
    startedAt?: string;
    /** Optional deterministic clock value for tests/adapters. */
    nowIso?: string;
    /** Host-owned context passed through without inspection. */
    adapterContext?: TAdapterContext;
}

export interface RalphFinalCheckDecision<TAdapterContext = Record<string, unknown>> {
    result: FinalCheckResult;
    progressSection: string;
    existingGapFixLoops: number;
    maxGapFixLoops: number;
    actions: RalphFinalCheckAction<TAdapterContext>[];
}

export type RalphFinalCheckRecordPatch =
    Partial<RalphFinalCheckRecord> & Pick<RalphFinalCheckRecord, 'status'>;

interface RalphFinalCheckActionBase<TAdapterContext> {
    workspaceId?: string;
    sessionId?: string;
    adapterContext?: TAdapterContext;
    checkIndex: number;
    loopIndex: number;
    sourceIteration: number;
    taskId: string;
    processId: string;
}

export interface RalphAppendFinalCheckSectionAction<TAdapterContext = Record<string, unknown>>
    extends RalphFinalCheckActionBase<TAdapterContext> {
    type: 'appendFinalCheckSection';
    section: string;
}

export interface RalphUpsertFinalCheckRecordAction<TAdapterContext = Record<string, unknown>>
    extends RalphFinalCheckActionBase<TAdapterContext> {
    type: 'upsertFinalCheckRecord';
    record: RalphFinalCheckRecordPatch;
}

export interface RalphBroadcastSessionCompleteAction<TAdapterContext = Record<string, unknown>>
    extends RalphFinalCheckActionBase<TAdapterContext> {
    type: 'broadcastSessionComplete';
    totalIterations: number;
    reason: RalphSessionCompleteReason;
}

export interface RalphStartGapFixLoopAction<TAdapterContext = Record<string, unknown>>
    extends RalphFinalCheckActionBase<TAdapterContext> {
    type: 'startGapFixLoop';
    gapFixGoal: string;
    gapCount: number;
    goalSynthesized: boolean;
    existingGapFixLoops: number;
    maxGapFixLoops: number;
    startFailureReason: Extract<RalphSessionCompleteReason, 'final-check-gap-loop-start-failed'>;
    enqueueFailureReason: Extract<RalphSessionCompleteReason, 'final-check-gap-enqueue-failed'>;
    /** Record patch to use if starting the gap loop or enqueueing its task fails. */
    failureRecord: RalphFinalCheckRecordPatch;
    /** Record patch to use after the adapter fills in the host-created gapLoopIndex. */
    successRecordBase: RalphFinalCheckRecordPatch;
}

export interface RalphRequestFinalCheckRepairAction<TAdapterContext = Record<string, unknown>>
    extends RalphFinalCheckActionBase<TAdapterContext> {
    type: 'requestFinalCheckRepair';
    /** Follow-up prompt asking only for the missing result block. */
    repairPrompt: string;
    /** Parser error that triggered the repair, for logging. */
    parseError?: string;
    /** Record patch to persist *before* the repair turn is requested. */
    pendingRecord: RalphFinalCheckRecordPatch;
    /** Record patch to use if the repair turn cannot be requested. */
    failureRecord: RalphFinalCheckRecordPatch;
    /** Progress section to append if the repair turn cannot be requested. */
    failureSection: string;
    /** Broadcast reason to use if the repair turn cannot be requested. */
    failureReason: Extract<RalphSessionCompleteReason, 'final-check-failed'>;
}

export type RalphFinalCheckAction<TAdapterContext = Record<string, unknown>> =
    | RalphAppendFinalCheckSectionAction<TAdapterContext>
    | RalphUpsertFinalCheckRecordAction<TAdapterContext>
    | RalphBroadcastSessionCompleteAction<TAdapterContext>
    | RalphStartGapFixLoopAction<TAdapterContext>
    | RalphRequestFinalCheckRepairAction<TAdapterContext>;


/**
 * Decide what follows one completed Ralph iteration: record it, then enqueue
 * the next one, wait for the user's answers, run the final check, or
 * complete the session. `adapterContext` is passed through untouched.
 */
export function decideRalphIterationActions<TAdapterContext = Record<string, unknown>>(
    input: DecideRalphIterationActionsInput<TAdapterContext>,
): RalphIterationDecision<TAdapterContext> {
    const { adapterContext, ...rest } = input;
    const decision = fromNativeJson<RalphIterationDecision<TAdapterContext>>(
        loadNativeRalph().ralphDecideIterationActions(JSON.stringify(rest), jsonParseError),
    );
    for (const action of decision.actions) action.adapterContext = adapterContext;
    return decision;
}

/**
 * Decide what follows a completed final check: append its progress section,
 * upsert its record, then finish, request one format repair, or start a
 * gap-fix loop. `adapterContext` is passed through untouched.
 */
export function decideRalphFinalCheckActions<TAdapterContext = Record<string, unknown>>(
    input: DecideRalphFinalCheckActionsInput<TAdapterContext>,
): RalphFinalCheckDecision<TAdapterContext> {
    const { adapterContext, ...rest } = input;
    const decision = fromNativeJson<RalphFinalCheckDecision<TAdapterContext>>(
        loadNativeRalph().ralphDecideFinalCheckActions(
            JSON.stringify({ ...rest, nowIso: rest.nowIso ?? new Date().toISOString() }),
            jsonParseError,
        ),
    );
    for (const action of decision.actions) action.adapterContext = adapterContext;
    return decision;
}

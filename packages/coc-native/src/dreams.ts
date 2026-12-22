/**
 * Dreams: the non-AI half of coc's dream runs (`rust/core/src/dreams`).
 *
 * - {@link DreamStore}: each workspace's dream `cards` and `runs` lists in the
 *   shared `documents` table (collection `dreams`), with every transition,
 *   its validation and its error texts. Operations run synchronously on the
 *   database's writer connection, each read-change-write in one transaction,
 *   and keep stored records' key order and unknown fields.
 * - The candidate prefilter and dedup fingerprint, the analyzer and critic
 *   prompts, the parsing of their answers, the conversation selection
 *   decisions and the idle check.
 *
 * coc keeps the AI steps, the queue and the process-store reads. Values cross
 * as JSON. `rust/core/tests/fixtures/dreams/golden.json` pins the TypeScript
 * this replaced. There is no JavaScript fallback.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { observed } from './observe';
import { type NativeDatabase, nativeDatabaseHandle, withSqliteError } from './sqlite';

// ============================================================================
// Records
// ============================================================================

export const DREAM_CARD_CATEGORIES = [
    'skill-or-prompt-improvement',
    'user-workflow-suggestion',
    'product-improvement',
] as const;

export type DreamCardCategory = typeof DREAM_CARD_CATEGORIES[number];

export const DREAM_CARD_STATUSES = [
    'candidate',
    'visible',
    'approved',
    'dismissed',
    'converted',
    'superseded',
] as const;

export type DreamCardStatus = typeof DREAM_CARD_STATUSES[number];

export const DREAM_REVIEW_VISIBLE_STATUSES = ['visible'] as const satisfies readonly DreamCardStatus[];

export const DREAM_RUN_STATUSES = ['running', 'completed', 'failed'] as const;

export type DreamRunStatus = typeof DREAM_RUN_STATUSES[number];

export type DreamRunTrigger = 'manual' | 'idle';

/** The agent provider a dream run's steps use. */
export type DreamRunProvider = 'copilot' | 'codex' | 'claude' | 'freehand';

export type DreamRunReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh';

export interface DreamSourceRange {
    processId: string;
    startTurnIndex: number;
    endTurnIndex: number;
}

export const DREAM_CONVERSION_ARTIFACT_TYPES = [
    'skill-hardening-task',
    'note',
    'memory',
    'work-item',
    'other',
] as const;

export type DreamConversionArtifactType = typeof DREAM_CONVERSION_ARTIFACT_TYPES[number];

export interface DreamConversionLink {
    artifactType: DreamConversionArtifactType;
    artifactId: string;
    artifactUrl?: string;
    createdAt: string;
}

export interface DreamCard {
    id: string;
    workspaceId: string;
    runId?: string;
    category: DreamCardCategory;
    status: DreamCardStatus;
    sourceRanges: DreamSourceRange[];
    observedPattern: string;
    whyItMatters: string;
    recommendation: string;
    expectedImpact: string;
    confidence: number;
    dedupFingerprint: string;
    notAlreadyCoveredRationale: string;
    criticRationale?: string;
    dedupRationale?: string;
    supersededByCardId?: string;
    conversion?: DreamConversionLink;
    createdAt: string;
    updatedAt: string;
    visibleAt?: string;
    approvedAt?: string;
    dismissedAt?: string;
    convertedAt?: string;
    supersededAt?: string;
}

export interface DreamRunRecord {
    id: string;
    workspaceId: string;
    trigger: DreamRunTrigger;
    status: DreamRunStatus;
    provider?: DreamRunProvider;
    model?: string;
    reasoningEffort?: DreamRunReasoningEffort;
    timeoutMs?: number;
    sourceRanges: DreamSourceRange[];
    candidateCardIds: string[];
    analyzerProcessId?: string;
    criticProcessId?: string;
    startedAt: string;
    completedAt?: string;
    failedAt?: string;
    error?: string;
}

export interface CreateDreamCandidateInput {
    workspaceId: string;
    runId?: string;
    category: DreamCardCategory;
    sourceRanges: DreamSourceRange[];
    observedPattern: string;
    whyItMatters: string;
    recommendation: string;
    expectedImpact: string;
    confidence: number;
    dedupFingerprint?: string;
    notAlreadyCoveredRationale: string;
    criticRationale?: string;
    dedupRationale?: string;
}

export interface DreamCardListOptions {
    includeHidden?: boolean;
    statuses?: DreamCardStatus | readonly DreamCardStatus[];
}

export interface DreamPromotionOptions {
    criticRationale?: string;
    dedupRationale?: string;
}

export interface DreamSupersedeOptions {
    supersededByCardId?: string;
    dedupRationale: string;
}

export interface DreamDismissOptions {
    dedupRationale?: string;
}

export interface CreateDreamRunInput {
    workspaceId: string;
    trigger: DreamRunTrigger;
    provider?: DreamRunProvider;
    model?: string;
    reasoningEffort?: DreamRunReasoningEffort;
    timeoutMs?: number;
}

export interface CompleteDreamRunInput {
    sourceRanges: DreamSourceRange[];
    candidateCardIds?: string[];
    analyzerProcessId?: string;
    criticProcessId?: string;
}

export interface FailDreamRunInput {
    error: string;
    sourceRanges?: DreamSourceRange[];
    candidateCardIds?: string[];
    analyzerProcessId?: string;
    criticProcessId?: string;
}

// ============================================================================
// Addon
// ============================================================================

const REQUIRED = [
    'NativeDreamStoreHandle', 'dreamsPrefilterCandidate', 'dreamsBuildDedupFingerprint', 'dreamsBuildAnalysisPrompt',
    'dreamsBuildCriticPrompt', 'dreamsNormalizeAnalysisCandidates', 'dreamsParseCriticResponse',
    'dreamsApplyCriticResponse', 'dreamsPlanSelection', 'dreamsScreenEntry', 'dreamsBuildConversation',
    'dreamsCheckIdleReadiness', 'dreamsResolveLimits',
] as const;

/** The exact addon slice the dreams wrappers require. */
export type NativeDreamsAddon = Pick<typeof Bindings, typeof REQUIRED[number]>;

function isDreamsAddon(addon: unknown): addon is NativeDreamsAddon {
    const candidate = addon as Record<string, unknown> | null;
    return !!candidate && REQUIRED.every(name => typeof candidate[name] === 'function');
}

let cached: NativeDreamsAddon | undefined;

/** Required dreams capability; a missing or stale addon is a hard error. */
export function loadNativeDreams(): NativeDreamsAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isDreamsAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the dreams capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

type Envelope<T> = { ok: T } | { error: string; reasons?: string[] };

/** The envelope's value, or its failure thrown as the old error. */
function unwrap<T>(json: string): T {
    const envelope = JSON.parse(json) as Envelope<T>;
    if ('ok' in envelope) return envelope.ok;
    if (envelope.reasons) throw new DreamCandidatePrefilterError(envelope.reasons);
    throw new Error(envelope.error);
}

// ============================================================================
// Candidates
// ============================================================================

/** {@link CreateDreamCandidateInput} after the prefilter: trimmed, fingerprinted. */
export interface NormalizedDreamCandidate extends Omit<CreateDreamCandidateInput, 'dedupFingerprint'> {
    dedupFingerprint: string;
}

export type DreamCandidatePrefilterResult =
    | { accepted: true; candidate: NormalizedDreamCandidate }
    | { accepted: false; reasons: string[] };

export class DreamCandidatePrefilterError extends Error {
    readonly reasons: string[];

    constructor(reasons: string[]) {
        super(`Dream candidate rejected: ${reasons.join('; ')}`);
        this.name = 'DreamCandidatePrefilterError';
        this.reasons = reasons;
    }
}

/** The deterministic checks a candidate must pass before it becomes a card. */
export function prefilterDreamCandidate(input: CreateDreamCandidateInput): DreamCandidatePrefilterResult {
    return JSON.parse(loadNativeDreams().dreamsPrefilterCandidate(JSON.stringify(input))) as DreamCandidatePrefilterResult;
}

/** `dream:<category>:<hash>` over the category and the normalized pattern and recommendation. */
export function buildDreamDedupFingerprint(
    input: Pick<CreateDreamCandidateInput, 'category' | 'observedPattern' | 'recommendation'>,
): string {
    return loadNativeDreams().dreamsBuildDedupFingerprint(input.category, input.observedPattern, input.recommendation);
}

// ============================================================================
// Store
// ============================================================================

/** SQLite `documents` collection holding each workspace's `cards` and `runs` lists. */
export const DREAMS_COLLECTION = 'dreams';

export interface DreamStoreOptions {
    /** The process store's database, which holds the cards and runs. */
    db: NativeDatabase;
    /**
     * Invoked after every successful dream-run write with the fresh run record.
     * Used to keep the generic task-group registry in sync. Errors thrown by
     * the hook are swallowed — registry sync must never break dream runs.
     */
    onRunChanged?: (run: DreamRunRecord) => void;
}

/**
 * Dream cards and runs, one record per list per workspace in the `dreams`
 * documents collection.
 */
export class DreamStore {
    private readonly handle: Bindings.NativeDreamStoreHandle;
    private readonly onRunChanged?: (run: DreamRunRecord) => void;

    constructor(options: DreamStoreOptions) {
        const { NativeDreamStoreHandle } = loadNativeDreams();
        this.handle = observed(withSqliteError(() => new NativeDreamStoreHandle(nativeDatabaseHandle(options.db))), 'dreams');
        this.onRunChanged = options.onRunChanged;
    }

    /** Pins `Date.now()` and the next id suffixes (golden replays); `undefined` restores the clock. */
    setClockForTesting(nowMs: number | undefined, suffixes: string[] = []): void {
        this.handle.setClockForTesting(nowMs, suffixes);
    }

    private call<T>(op: string, ...args: unknown[]): T {
        return unwrap<T>(withSqliteError(() => this.handle.callJson(op, JSON.stringify(args))));
    }

    private notifyRunChanged(run: DreamRunRecord): DreamRunRecord {
        try {
            this.onRunChanged?.(run);
        } catch {
            // Registry sync must never break dream-run persistence.
        }
        return run;
    }

    async createRun(input: CreateDreamRunInput): Promise<DreamRunRecord> {
        return this.notifyRunChanged(this.call('createRun', input));
    }

    async listRuns(workspaceId: string): Promise<DreamRunRecord[]> {
        return this.call('listRuns', workspaceId);
    }

    async getRun(workspaceId: string, runId: string): Promise<DreamRunRecord | undefined> {
        return this.call<DreamRunRecord | null>('getRun', workspaceId, runId) ?? undefined;
    }

    async completeRun(workspaceId: string, runId: string, input: CompleteDreamRunInput): Promise<DreamRunRecord> {
        return this.notifyRunChanged(this.call('completeRun', workspaceId, runId, input));
    }

    async failRun(workspaceId: string, runId: string, input: FailDreamRunInput): Promise<DreamRunRecord> {
        return this.notifyRunChanged(this.call('failRun', workspaceId, runId, input));
    }

    /** Ranges already read: those of completed runs and of every card. */
    async listCoveredSourceRanges(workspaceId: string): Promise<DreamSourceRange[]> {
        return this.call('listCoveredSourceRanges', workspaceId);
    }

    /** @throws DreamCandidatePrefilterError when the prefilter rejects the input. */
    async createCandidate(input: CreateDreamCandidateInput): Promise<DreamCard> {
        return this.call('createCandidate', input);
    }

    async listCards(workspaceId: string, options: DreamCardListOptions = {}): Promise<DreamCard[]> {
        return this.call('listCards', workspaceId, options);
    }

    async getCard(workspaceId: string, cardId: string): Promise<DreamCard | undefined> {
        return this.call<DreamCard | null>('getCard', workspaceId, cardId) ?? undefined;
    }

    async findCardsByFingerprint(workspaceId: string, dedupFingerprint: string): Promise<DreamCard[]> {
        return this.call('findCardsByFingerprint', workspaceId, dedupFingerprint);
    }

    async promoteCandidate(workspaceId: string, cardId: string, options: DreamPromotionOptions = {}): Promise<DreamCard> {
        return this.call('promoteCandidate', workspaceId, cardId, options);
    }

    async approveCard(workspaceId: string, cardId: string): Promise<DreamCard> {
        return this.call('approveCard', workspaceId, cardId);
    }

    async dismissCard(workspaceId: string, cardId: string, options: DreamDismissOptions = {}): Promise<DreamCard> {
        return this.call('dismissCard', workspaceId, cardId, options);
    }

    async convertCard(workspaceId: string, cardId: string, conversion: Omit<DreamConversionLink, 'createdAt'>): Promise<DreamCard> {
        return this.call('convertCard', workspaceId, cardId, conversion);
    }

    async markSuperseded(workspaceId: string, cardId: string, options: DreamSupersedeOptions): Promise<DreamCard> {
        return this.call('markSuperseded', workspaceId, cardId, options);
    }
}

// ============================================================================
// Selection
// ============================================================================

export interface DreamEligibleTurn {
    turnIndex: number;
    role: 'user' | 'assistant';
    content: string;
    timestamp: string;
}

export interface DreamEligibleConversation {
    processId: string;
    workspaceId: string;
    title?: string;
    promptPreview: string;
    startTime: string;
    endTime?: string;
    activityAt: string;
    sourceRanges: DreamSourceRange[];
    turns: DreamEligibleTurn[];
    uncoveredTurnCount: number;
    visibleTurnCount: number;
}

export type DreamSelectionSkip =
    | 'wrongWorkspace' | 'nonCompleted' | 'archived' | 'missingProcess' | 'noVisibleTurns' | 'fullyCovered';

export interface DreamConversationSelection {
    workspaceId: string;
    conversations: DreamEligibleConversation[];
    scannedProcessCount: number;
    skipped: Record<DreamSelectionSkip, number>;
}

export interface DreamSelectionPlan {
    /** The trimmed workspace id. */
    workspaceId: string;
    /** Most conversations to select. */
    limit: number;
    /** Most process entries to read. */
    fetchLimit: number;
    /** The covered ranges, validated and grouped by process id. */
    coveredRanges: Map<string, DreamSourceRange[]>;
}

/**
 * Validates the selection options and the covered ranges.
 *
 * @throws Error `workspaceId is required` or a covered-range message.
 */
export function planDreamSelection(options: {
    workspaceId: string;
    limit?: number;
    coveredRanges?: readonly DreamSourceRange[];
}): DreamSelectionPlan {
    const plan = unwrap<Omit<DreamSelectionPlan, 'coveredRanges'> & { coveredRanges: [string, DreamSourceRange[]][] }>(
        loadNativeDreams().dreamsPlanSelection(JSON.stringify(options)),
    );
    return { ...plan, coveredRanges: new Map(plan.coveredRanges) };
}

/** Why a process entry is skipped before its turns are read, if it is. */
export function screenDreamEntry(workspaceId: string, entry: object): DreamSelectionSkip | undefined {
    return (loadNativeDreams().dreamsScreenEntry(workspaceId, JSON.stringify(entry)) as DreamSelectionSkip | null) ?? undefined;
}

/**
 * The eligible conversation of a screened entry from its turns (`Date`
 * timestamps cross as ISO strings), or why it is skipped.
 */
export function buildDreamConversation(
    workspaceId: string,
    entry: object,
    turns: readonly object[],
    coveredRanges: readonly DreamSourceRange[],
): { skip: DreamSelectionSkip } | { conversation: DreamEligibleConversation } {
    return unwrap(loadNativeDreams().dreamsBuildConversation(
        workspaceId, JSON.stringify(entry), JSON.stringify(turns), JSON.stringify(coveredRanges),
    ));
}

// ============================================================================
// Analysis
// ============================================================================

export interface DreamAnalysisPolicy {
    confidenceThreshold?: number;
    maxCandidates?: number;
}

export interface DreamRelatedRecord {
    kind: 'dream-card' | 'work-item' | 'skill-hardening-record';
    id: string;
    status?: string;
    title?: string;
    summary: string;
    recommendation?: string;
    dedupFingerprint?: string;
}

export interface NormalizedDreamAnalysisCandidate {
    candidate: CreateDreamCandidateInput & { dedupFingerprint: string };
    originalIndex: number;
}

export interface DreamAnalysisRejection {
    stage: 'prefilter' | 'critic';
    candidateIndex: number;
    reason: string;
    dedupFingerprint?: string;
    duplicateOfCardId?: string;
}

export interface DreamCriticDecision {
    candidateIndex: number;
    verdict: 'accept' | 'reject' | 'duplicate';
    rationale: string;
    dedupRationale?: string;
    duplicateOfCardId?: string;
}

export interface DreamValidatedCandidate extends NormalizedDreamAnalysisCandidate {
    criticRationale: string;
    dedupRationale?: string;
}

export interface DreamCandidateNormalizationResult {
    candidates: NormalizedDreamAnalysisCandidate[];
    rejected: DreamAnalysisRejection[];
    rawCandidateCount: number;
}

/** The analyzer step's prompt: the policy, the selection counts and the eligible turns. */
export function buildDreamAnalysisPrompt(options: {
    workspaceId: string;
    runId?: string;
    selection: DreamConversationSelection;
    policy?: DreamAnalysisPolicy;
}): string {
    return loadNativeDreams().dreamsBuildAnalysisPrompt(JSON.stringify(options));
}

/** The critic step's prompt: the candidates and the records to deduplicate against. */
export function buildDreamCriticPrompt(options: {
    candidates: readonly NormalizedDreamAnalysisCandidate[];
    existingCards?: readonly DreamCard[];
    relatedRecords?: readonly DreamRelatedRecord[];
}): string {
    return loadNativeDreams().dreamsBuildCriticPrompt(JSON.stringify(options));
}

/**
 * The analyzer's answer as prefiltered candidates and rejections.
 *
 * @throws Error when the answer is not a JSON object with a candidates array.
 */
export function normalizeDreamAnalysisCandidates(
    raw: string,
    options: DreamAnalysisPolicy & { workspaceId: string; runId?: string; allowedSourceRanges: readonly DreamSourceRange[] },
): DreamCandidateNormalizationResult {
    return unwrap(loadNativeDreams().dreamsNormalizeAnalysisCandidates(raw, JSON.stringify(options)));
}

/**
 * The critic's decisions.
 *
 * @throws Error when the answer or a decision is malformed.
 */
export function parseDreamCriticResponse(raw: string): DreamCriticDecision[] {
    return unwrap(loadNativeDreams().dreamsParseCriticResponse(raw));
}

/**
 * The critic's answer applied to the candidates: accepted ones carry its
 * rationale; rejected, duplicate and undecided ones become rejections.
 *
 * @throws Error when the answer or a decision is malformed.
 */
export function applyDreamCriticResponse(
    candidates: readonly NormalizedDreamAnalysisCandidate[],
    raw: string,
): { accepted: DreamValidatedCandidate[]; rejected: DreamAnalysisRejection[] } {
    return unwrap(loadNativeDreams().dreamsApplyCriticResponse(JSON.stringify(candidates), raw));
}

// ============================================================================
// Idle check and limits
// ============================================================================

export interface DreamIdleCheckResult {
    isIdle: boolean;
    reasons: string[];
    queuedTaskCount: number;
    runningTaskCount: number;
    activeStreamingChatProcessIds: string[];
    minIdleMs: number;
    latestActivityAt?: string;
    idleForMs?: number;
}

/** What the idle check reads about a workspace. */
export interface DreamIdleFacts {
    /** The trimmed workspace id. */
    workspaceId: string;
    minIdleMs?: number;
    /** The executor's default; 15 minutes when absent. */
    defaultMinIdleMs?: number;
    nowMs: number;
    tasks: readonly { status: string; repoId?: string; payloadWorkspaceId?: unknown }[];
    runningChats: readonly { processId: string; turns: readonly { role: string; streaming?: boolean }[] }[];
    latestActivityAt?: string;
}

/** Whether a workspace is idle enough for an idle dream run, and why not. */
export function checkDreamIdleReadiness(facts: DreamIdleFacts): DreamIdleCheckResult {
    return JSON.parse(loadNativeDreams().dreamsCheckIdleReadiness(JSON.stringify(facts))) as DreamIdleCheckResult;
}

/**
 * The conversation limit of a run (at least 1, 20 by default) and the idle
 * scheduler's interval (at least a second, five minutes by default).
 */
export function resolveDreamLimits(input: {
    conversationLimit?: number;
    defaultConversationLimit?: number;
    idleCheckIntervalMs?: number;
}): { conversationLimit: number; idleCheckIntervalMs: number } {
    return JSON.parse(loadNativeDreams().dreamsResolveLimits(JSON.stringify(input))) as {
        conversationLimit: number;
        idleCheckIntervalMs: number;
    };
}

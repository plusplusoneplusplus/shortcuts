/**
 * Process recovery and cleanup decisions, run natively
 * (`rust/core/src/processes/`). Was coc's `server/processes/restart-intent`,
 * and the logic of `auto-compact`, `stale-task-detector` and `output-pruner`.
 *
 * - Restart intent: the `<dataDir>/restart-intent.json` a shutdown writes
 *   (the runs it is about to cut off), and how startup classifies each run
 *   against its stored process. The file IO is in Rust; the store reads and
 *   writes of {@link classifyRestartIntent} stay here.
 * - Auto-compact: settings validation, provider-native options and plans for
 *   every `metadata.autoCompact` change. coc holds the admission lock, reads
 *   the process and writes the returned metadata.
 * - Stale tasks: the verdict for each running queue task.
 * - Output pruner: orphaned output files and stale `queue.json` entries.
 *
 * Records whose key order matters cross as JSON. Returned metadata keeps the
 * caller's own object for every field but `autoCompact`, as
 * `{ ...metadata, autoCompact }` did.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

/** The slice of the addon this capability needs. */
export interface NativeProcessesAddon {
    restartIntentIsStaleError: typeof Bindings.restartIntentIsStaleError;
    restartIntentCollectRuns: typeof Bindings.restartIntentCollectRuns;
    restartIntentRead: typeof Bindings.restartIntentRead;
    restartIntentWrite: typeof Bindings.restartIntentWrite;
    restartIntentRecord: typeof Bindings.restartIntentRecord;
    restartIntentRecordStartup: typeof Bindings.restartIntentRecordStartup;
    restartIntentMergeCandidates: typeof Bindings.restartIntentMergeCandidates;
    restartIntentClear: typeof Bindings.restartIntentClear;
    restartIntentFailedByShutdown: typeof Bindings.restartIntentFailedByShutdown;
    restartIntentClassifyRun: typeof Bindings.restartIntentClassifyRun;
    autoCompactParseSettings: typeof Bindings.autoCompactParseSettings;
    autoCompactCompactsNatively: typeof Bindings.autoCompactCompactsNatively;
    autoCompactNativeOptions: typeof Bindings.autoCompactNativeOptions;
    autoCompactContextUsageTokens: typeof Bindings.autoCompactContextUsageTokens;
    autoCompactSettleState: typeof Bindings.autoCompactSettleState;
    autoCompactCancelledMetadata: typeof Bindings.autoCompactCancelledMetadata;
    autoCompactPlanSave: typeof Bindings.autoCompactPlanSave;
    autoCompactPlanResume: typeof Bindings.autoCompactPlanResume;
    autoCompactPlanOrchestrator: typeof Bindings.autoCompactPlanOrchestrator;
    autoCompactPlanCheck: typeof Bindings.autoCompactPlanCheck;
    autoCompactPlanSettle: typeof Bindings.autoCompactPlanSettle;
    staleTaskVerdicts: typeof Bindings.staleTaskVerdicts;
    cleanupOrphanOutputs: typeof Bindings.cleanupOrphanOutputs;
    cleanupStaleQueueEntries: typeof Bindings.cleanupStaleQueueEntries;
}

const METHODS: Array<keyof NativeProcessesAddon> = [
    'restartIntentIsStaleError', 'restartIntentCollectRuns', 'restartIntentRead', 'restartIntentWrite', 'restartIntentRecord',
    'restartIntentRecordStartup', 'restartIntentMergeCandidates', 'restartIntentClear', 'restartIntentFailedByShutdown',
    'restartIntentClassifyRun', 'autoCompactParseSettings', 'autoCompactCompactsNatively', 'autoCompactNativeOptions',
    'autoCompactContextUsageTokens', 'autoCompactSettleState', 'autoCompactCancelledMetadata', 'autoCompactPlanSave',
    'autoCompactPlanResume', 'autoCompactPlanOrchestrator', 'autoCompactPlanCheck', 'autoCompactPlanSettle',
    'staleTaskVerdicts', 'cleanupOrphanOutputs', 'cleanupStaleQueueEntries',
];

function isProcessesAddon(addon: unknown): addon is NativeProcessesAddon {
    const candidate = addon as Record<string, unknown> | null;
    return !!candidate && METHODS.every(name => typeof candidate[name] === 'function');
}

let cached: NativeProcessesAddon | undefined;

/** Required process recovery capability; a missing or stale addon is a hard error. */
export function loadNativeProcesses(): NativeProcessesAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isProcessesAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the process recovery capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** JSON text of a value, `undefined` as `null`. */
function json(value: unknown): string {
    return JSON.stringify(value) ?? 'null';
}

/** JSON text of an optional value; `undefined` stays absent. */
function optJson(value: unknown): string | undefined {
    return value === undefined ? undefined : JSON.stringify(value);
}

// ============================================================================
// Restart intent
// ============================================================================

export const RESTART_INTENT_FILE = 'restart-intent.json';
/** Error recorded on a run the restart cut off. */
export const RESTART_INTERRUPTED_ERROR = 'Interrupted by server restart';
/** A run that failed this long before the intent was written still counts. */
export const RESTART_INTENT_EARLY_MS = 5_000;
/**
 * Failures this soon after the intent are the shutdown's own kills, whatever
 * the provider said. Later failures count only with a termination error.
 */
export const RESTART_INTENT_KILL_WINDOW_MS = 15_000;

export type RestartIntentReason = 'restart' | 'shutdown';

export interface RestartIntentRun {
    processId: string;
    taskId: string;
    workspaceId?: string;
    provider?: string;
    /** When this run was found running (ISO); runs kept from an earlier intent keep theirs. */
    interruptedAt: string;
}

export interface RestartIntent {
    version: 1;
    id: string;
    reason: RestartIntentReason;
    requestedAt: string;
    pid: number;
    runs: RestartIntentRun[];
}

export type RestartIntentSkip =
    | 'deleted' | 'archived' | 'workspace-moved' | 'workspace-removed'
    | 'cancelled' | 'completed' | 'queued' | 'provider-failure' | 'not-interrupted';

export interface RestartIntentClassification {
    /** Chats to hand to restart resume, in intent order. */
    interrupted: string[];
    skipped: Array<{ processId: string; reason: RestartIntentSkip }>;
}

/** A chat with a provider turn running now. */
export interface RestartIntentLiveTurn {
    processId: string;
    provider?: string;
}

/** The fields of a queue task the intent reads. */
export interface RestartIntentTask {
    id: string;
    processId?: string;
    status?: string;
    completedAt?: number;
    repoId?: string;
    payload?: object;
}

/** A process as classification reads it (forge's `AIProcess` fits). */
export interface RestartIntentProcess {
    id: string;
    status: string;
    archived?: boolean;
    endTime?: Date | string | null;
    error?: string | null;
    metadata?: { workspaceId?: unknown } | null;
}

export interface ClassifyRestartIntentDeps {
    store: {
        getProcess(id: string): Promise<RestartIntentProcess | undefined>;
        updateProcess(id: string, updates: { error: string }): Promise<unknown>;
    };
    /** False when the run's workspace is gone (a removed sandbox). */
    workspaceExists: (workspaceId: string) => boolean | Promise<boolean>;
}

/**
 * The update that drops a stale {@link RESTART_INTERRUPTED_ERROR} once a later
 * turn of the chat completes. Other errors are left alone. `null` (not
 * `undefined`) so the store writes the column instead of skipping it.
 */
export function clearStaleRestartError(error: string | null | undefined): { error: string } | Record<string, never> {
    return loadNativeProcesses().restartIntentIsStaleError(typeof error === 'string' ? error : undefined)
        ? { error: null as unknown as string }
        : {};
}

function pickTask(task: RestartIntentTask): object {
    const payload = (task.payload ?? {}) as Record<string, unknown>;
    return {
        id: task.id, processId: task.processId, status: task.status, completedAt: task.completedAt, repoId: task.repoId,
        provider: (task as { provider?: unknown }).provider,
        payload: { processId: payload.processId, workspaceId: payload.workspaceId, provider: payload.provider },
    };
}

function pickLive(turns: readonly RestartIntentLiveTurn[]): string {
    return json(turns.map(t => ({ processId: t.processId, provider: t.provider })));
}

function intentOf(text: string | null | undefined): RestartIntent | undefined {
    return text == null ? undefined : JSON.parse(text) as RestartIntent;
}

/**
 * The runs a shutdown would cut off: running queue tasks, tasks that failed in
 * the last {@link RESTART_INTENT_EARLY_MS}, and every chat with a live
 * provider turn (such as one continued after Stop). One entry per chat.
 */
export function collectRestartIntentRuns(
    running: readonly RestartIntentTask[],
    recentHistory: readonly RestartIntentTask[] = [],
    now: number = Date.now(),
    liveTurns: readonly RestartIntentLiveTurn[] = [],
): RestartIntentRun[] {
    return JSON.parse(loadNativeProcesses().restartIntentCollectRuns(
        json(running.map(pickTask)), json(recentHistory.map(pickTask)), now, pickLive(liveTurns))) as RestartIntentRun[];
}

/** The unconsumed intent, if a valid one is on disk. */
export function readRestartIntent(dataDir: string): RestartIntent | undefined {
    return intentOf(loadNativeProcesses().restartIntentRead(dataDir));
}

/**
 * Record the intent. Synchronous on purpose: it runs from a signal handler or
 * just before `process.exit`. An unconsumed intent is merged. Never throws.
 */
export function writeRestartIntent(
    dataDir: string,
    reason: RestartIntentReason,
    runs: readonly RestartIntentRun[],
    now: number = Date.now(),
): RestartIntent | undefined {
    try {
        return intentOf(loadNativeProcesses().restartIntentWrite(dataDir, reason, json(runs), now));
    } catch {
        return undefined;
    }
}

/**
 * Record the runs `queue` is running now, plus every chat in `liveTurns`.
 * Synchronous and never throws; each source failing on its own leaves the
 * others in.
 */
export function recordRestartIntent(
    dataDir: string,
    queue: { getRunning(): RestartIntentTask[]; getHistory(): RestartIntentTask[] } | undefined,
    reason: RestartIntentReason,
    now: number = Date.now(),
    liveTurns?: () => readonly RestartIntentLiveTurn[],
): RestartIntent | undefined {
    let running: RestartIntentTask[] = [];
    let history: RestartIntentTask[] = [];
    let live: readonly RestartIntentLiveTurn[] = [];
    try { if (queue) {running = queue.getRunning();} } catch { /* other sources still count */ }
    try { if (queue) {history = queue.getHistory();} } catch { /* other sources still count */ }
    try { live = liveTurns?.() ?? []; } catch { /* other sources still count */ }
    try {
        return intentOf(loadNativeProcesses().restartIntentRecord(
            dataDir, json(running.map(pickTask)), json(history.map(pickTask)), pickLive(live), reason, now));
    } catch {
        return undefined;
    }
}

/**
 * Save the chats this startup's sweep failed into the intent before any resume
 * is scheduled. Runs already listed keep their entry. Returns the intent now
 * on disk (undefined only when the write failed).
 */
export function recordStartupRecovery(dataDir: string, sweptProcessIds: readonly string[], now: number = Date.now()): RestartIntent | undefined {
    return intentOf(loadNativeProcesses().restartIntentRecordStartup(dataDir, [...sweptProcessIds], now));
}

/** Chats to resume, each once, in order: the sweep's first, then the intent's. */
export function mergeRestartCandidates(...lists: ReadonlyArray<readonly string[]>): string[] {
    return loadNativeProcesses().restartIntentMergeCandidates(lists.map(list => [...list]));
}

/** Remove the intent once its resumes are scheduled. Only the intent read at startup is removed. */
export function clearRestartIntent(dataDir: string, intentId: string): void {
    loadNativeProcesses().restartIntentClear(dataDir, intentId);
}

function endTimeOf(value: Date | string | null | undefined): Bindings.NativeRestartEndTime | undefined {
    if (value instanceof Date) return { ms: value.getTime() };
    return typeof value === 'string' ? { text: value } : undefined;
}

/** Whether a failed run ended because the shutdown stopped it. */
export function failedByShutdown(
    process: { endTime?: Date | string | null; error?: string | null },
    run: Pick<RestartIntentRun, 'interruptedAt'>,
    requestedAt: string,
): boolean {
    return loadNativeProcesses().restartIntentFailedByShutdown(
        endTimeOf(process.endTime), process.error ?? undefined, run.interruptedAt, requestedAt);
}

/**
 * Sort the intent's runs into restart-interrupted chats and the rest. Call
 * after the orphan sweep. Failed-by-shutdown chats get
 * {@link RESTART_INTERRUPTED_ERROR}. Idempotent.
 */
export async function classifyRestartIntent(intent: RestartIntent, deps: ClassifyRestartIntentDeps): Promise<RestartIntentClassification> {
    const native = loadNativeProcesses();
    const interrupted: string[] = [];
    const skipped: RestartIntentClassification['skipped'] = [];
    for (const run of intent.runs) {
        let proc: RestartIntentProcess | undefined;
        try {
            proc = await deps.store.getProcess(run.processId);
        } catch {
            proc = undefined;
        }
        const view: Bindings.NativeRestartProcess | undefined = proc ? {
            archived: !!proc.archived,
            workspaceId: typeof proc.metadata?.workspaceId === 'string' ? proc.metadata.workspaceId : undefined,
            status: proc.status,
            end: endTimeOf(proc.endTime),
            error: typeof proc.error === 'string' ? proc.error : undefined,
        } : undefined;
        const runJson = json(run);
        let verdict = native.restartIntentClassifyRun(runJson, view, intent.requestedAt);
        if (verdict.kind === 'check-workspace') {
            const exists = await deps.workspaceExists(verdict.workspaceId!);
            verdict = native.restartIntentClassifyRun(runJson, view, intent.requestedAt, !!exists);
        }
        if (verdict.kind === 'skip' || !proc) {
            skipped.push({ processId: run.processId, reason: (verdict.reason ?? 'deleted') as RestartIntentSkip });
            continue;
        }
        if (verdict.error) {
            await deps.store.updateProcess(proc.id, { error: verdict.error }).catch(() => undefined);
        }
        interrupted.push(proc.id);
    }
    return { interrupted, skipped };
}

// ============================================================================
// Auto-compact
// ============================================================================

/** Automatic attempt outcomes recorded in `lastResult`. */
export type AutoCompactStateOutcome = 'succeeded' | 'failed' | 'insufficient' | 'unsupported' | 'cancelled';

type Metadata = Record<string, any> | undefined | null; // eslint-disable-line @typescript-eslint/no-explicit-any
type State = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** `{ ...(metadata ?? { type: 'chat' }), autoCompact }` with the state of a planned metadata. */
function withPlannedState(metadata: Metadata, planned: string): State {
    const autoCompact = (JSON.parse(planned) as State).autoCompact;
    return { ...(metadata ?? { type: 'chat' }), autoCompact };
}

/** Validate an auto-compact settings body; the error message when invalid. */
export function parseAutoCompactSettings(body: unknown): { enabled: boolean; thresholdTokens: number } | string {
    // `undefined` fields stay present (`'thresholdPercent' in body` counts them).
    const text = JSON.stringify(body, (_key, value: unknown) => (value === undefined ? null : value)) ?? 'null';
    const result = loadNativeProcesses().autoCompactParseSettings(text);
    return result.error ?? { enabled: result.enabled!, thresholdTokens: result.thresholdTokens! };
}

/** `metadata.autoCompact` when it is a valid state (the stored object itself). */
export function readAutoCompactState<T = State>(metadata: Metadata): T | undefined {
    const value = metadata?.autoCompact as T | undefined;
    return value && typeof parseAutoCompactSettings(value) !== 'string' ? value : undefined;
}

/** Server settings that change which providers compact natively. */
export interface NativeCompactionSettings {
    /** `codex.backgroundCompaction`: Codex's experimental `async_compaction` feature. */
    codexBackgroundCompaction?: boolean;
}

/** Providers that compact in the background themselves (Copilot, Claude; Codex when turned on). */
export function compactsNatively(provider: string, settings: NativeCompactionSettings = {}): boolean {
    return loadNativeProcesses().autoCompactCompactsNatively(provider, settings.codexBackgroundCompaction === true);
}

/** Provider-native turn options for a chat's enabled auto-compact threshold. */
export interface NativeCompactionOptions {
    backgroundCompactionThreshold?: number;
    environmentVariables?: Record<string, string>;
    codexThreadConfig?: Record<string, unknown>;
}

/**
 * The chat's enabled auto-compact threshold as provider-native turn options:
 * Copilot's background compaction threshold, Claude Code's auto-compact
 * percentage (both clamped to 10–90% of the window), or Codex thread config.
 * `contextWindow` (the model's known window) stands in for a `tokenLimit` the
 * process has not reported yet, so a first turn computes what its follow-ups do.
 */
export function nativeCompactionOptions(
    provider: string,
    proc: { metadata?: Metadata; tokenLimit?: unknown } | undefined,
    settings: NativeCompactionSettings = {},
    contextWindow?: number,
): NativeCompactionOptions {
    return JSON.parse(loadNativeProcesses().autoCompactNativeOptions(
        provider, optJson(proc?.metadata ?? undefined), optJson(proc?.tokenLimit), settings.codexBackgroundCompaction === true,
        contextWindow,
    )) as NativeCompactionOptions;
}

/** Total context-token usage, independent of the model's reported limit. */
export function contextUsageTokens(proc: { currentTokens?: unknown }): number | undefined {
    return loadNativeProcesses().autoCompactContextUsageTokens(optJson(proc.currentTokens)) ?? undefined;
}

/**
 * Apply a settled automatic attempt to the state. Success clears the streak;
 * failed or insufficient attempts extend it and pause at the limit; an
 * unsupported provider pauses at once; cancellation changes nothing else.
 */
export function settleAutoCompactState<T extends object>(state: T, outcome: AutoCompactStateOutcome, details: object = {}): T {
    return JSON.parse(loadNativeProcesses().autoCompactSettleState(json(state), outcome, json(details), new Date().toISOString())) as T;
}

/**
 * Metadata update for a cancelled queued compaction: settles the automatic
 * state when the cancelled task was the automatic one, else `metadata` itself.
 */
export function autoCompactCancelledMetadata<T extends object>(metadata: T, taskId: string): T {
    const planned = loadNativeProcesses().autoCompactCancelledMetadata(json(metadata), taskId, new Date().toISOString());
    return planned == null ? metadata : withPlannedState(metadata as State, planned) as T;
}

/** A planned auto-compact write: the next state and the whole metadata to store. */
export interface AutoCompactWrite<T = State> {
    state: T;
    metadata: State;
}

function writeOf<T>(metadata: Metadata, write: Bindings.NativeAutoCompactWrite): AutoCompactWrite<T> {
    return { state: JSON.parse(write.state) as T, metadata: withPlannedState(metadata, write.metadata) };
}

/** Plan saving validated settings: any change re-arms a paused or failing state. */
export function planAutoCompactSave<T = State>(metadata: Metadata, settings: { enabled: boolean; thresholdTokens: number }): AutoCompactWrite<T> {
    return writeOf(metadata, loadNativeProcesses().autoCompactPlanSave(
        optJson(metadata ?? undefined), settings.enabled, settings.thresholdTokens, new Date().toISOString()));
}

/**
 * Plan resuming: clears a pause and its failure streak. `{ error }` when the
 * stored state is present but unsupported; `undefined` with nothing to resume.
 */
export function planAutoCompactResume<T = State>(metadata: Metadata): AutoCompactWrite<T> | { error: string } | undefined {
    const plan = loadNativeProcesses().autoCompactPlanResume(optJson(metadata ?? undefined));
    if (plan.error) return { error: plan.error };
    return plan.write ? writeOf(metadata, plan.write) : undefined;
}

/**
 * The metadata giving a project orchestrator chat that never had an
 * auto-compact setting `thresholdTokens`; `undefined` when nothing changes.
 */
export function planOrchestratorAutoCompact(metadata: Metadata, thresholdTokens: number): State | undefined {
    const planned = loadNativeProcesses().autoCompactPlanOrchestrator(optJson(metadata ?? undefined), thresholdTokens, new Date().toISOString());
    return planned == null ? undefined : withPlannedState(metadata, planned);
}

/** What the post-response check reads. */
export interface AutoCompactCheckInput {
    metadata: Metadata;
    /** The provider that owns the conversation now. */
    provider: string;
    settings?: NativeCompactionSettings;
    currentTokens?: unknown;
    turns?: ReadonlyArray<{ role: string; turnIndex: number; streaming?: boolean; displayOnly?: boolean }>;
    /** The queue bridge's task lookup, when it has one. */
    getTask?: (taskId: string) => { status?: string } | undefined;
    /** Whether the bridge already holds a compaction task for this process. */
    hasCompactionTask?: () => boolean;
}

/** The post-response check's plan; each metadata is the whole metadata to write. */
export interface AutoCompactCheckPlan {
    /** A stale automatic attempt settled from its compaction record. */
    reconciled?: State;
    outcome:
        | { action: 'skip'; reason: string; write?: State }
        | { action: 'failed'; error: string }
        /** Write the claim, then queue the compaction. */
        | { action: 'claim'; write: State };
}

/**
 * Plan the post-response check: claims the response (`lastEvaluatedTurnIndex`)
 * so each response gets at most one automatic attempt.
 */
export function planAutoCompactCheck(input: AutoCompactCheckInput): AutoCompactCheckPlan {
    const recorded = input.metadata?.autoCompact?.taskId;
    const plan = loadNativeProcesses().autoCompactPlanCheck({
        metadataJson: optJson(input.metadata ?? undefined),
        provider: input.provider,
        codexBackgroundCompaction: input.settings?.codexBackgroundCompaction === true,
        currentTokensJson: optJson(input.currentTokens),
        turns: (input.turns ?? []).map(t => ({ role: t.role, displayOnly: !!t.displayOnly, streaming: !!t.streaming, turnIndex: t.turnIndex })),
        bridgeHasGetTask: !!input.getTask,
        bridgeTaskStatus: input.getTask && recorded ? input.getTask(recorded)?.status : undefined,
        bridgeHasCompactionTask: !!input.hasCompactionTask?.(),
        now: new Date().toISOString(),
    });
    const reconciled = plan.reconciled == null ? undefined : withPlannedState(input.metadata, plan.reconciled);
    const write = plan.write == null ? undefined : withPlannedState(input.metadata, plan.write);
    const outcome: AutoCompactCheckPlan['outcome'] = plan.action === 'failed' ? { action: 'failed', error: plan.error! }
        : plan.action === 'claim' ? { action: 'claim', write: write! }
        : { action: 'skip', reason: plan.reason!, ...(write ? { write } : {}) };
    return { ...(reconciled ? { reconciled } : {}), outcome };
}

/** How an automatic compaction ended, plus the refreshed process. */
export interface AutoCompactSettleInput {
    metadata: Metadata;
    /** The recorded automatic task; omitted only when admission itself failed. */
    taskId: string | undefined;
    result: { unsupported?: boolean; error?: string; tokensBefore?: number };
    currentTokens?: unknown;
    tokenLimit?: unknown;
}

/**
 * Plan settling an automatic compaction from its compaction record and the
 * refreshed usage; `undefined` when the state is not this task's.
 */
export function planAutoCompactSettle<T = State>(input: AutoCompactSettleInput): AutoCompactWrite<T> | undefined {
    const write = loadNativeProcesses().autoCompactPlanSettle({
        metadataJson: optJson(input.metadata ?? undefined),
        taskId: input.taskId,
        unsupported: !!input.result.unsupported,
        error: input.result.error,
        tokensBefore: input.result.tokensBefore,
        currentTokensJson: optJson(input.currentTokens),
        tokenLimitJson: optJson(input.tokenLimit),
        now: new Date().toISOString(),
    });
    return write == null ? undefined : writeOf(input.metadata, write);
}

// ============================================================================
// Stale tasks
// ============================================================================

/** What a detection pass does with a running task. */
export type StaleTaskVerdict =
    | { kind: 'ok' }
    | { kind: 'past-timeout' }
    | { kind: 'stale'; error: string; elapsed: string };

/**
 * Judge running tasks: past their timeout (default when unset, zero is
 * unlimited) is `past-timeout`; past timeout plus grace is `stale`, with the
 * force-fail error. Tasks without a start are `ok`.
 */
export function staleTaskVerdicts(
    tasks: ReadonlyArray<{ startedAt?: number; config?: { timeoutMs?: number | null } }>,
    options: { now: number; defaultTimeoutMs: number; gracePeriodMs: number },
): StaleTaskVerdict[] {
    const input = tasks.map(t => ({ startedAt: t.startedAt || undefined, timeoutMs: t.config?.timeoutMs ?? undefined }));
    return loadNativeProcesses().staleTaskVerdicts(input, options.now, options.defaultTimeoutMs, options.gracePeriodMs) as StaleTaskVerdict[];
}

// ============================================================================
// Output pruner
// ============================================================================

/**
 * Delete files under `<dataDir>/repos/<workspace>/outputs/` whose name
 * (without its last extension) is not one of `processIds`. Returns how many
 * were deleted; IO errors are skipped.
 */
export function cleanupOrphanOutputs(dataDir: string, processIds: Iterable<string>): Promise<number> {
    return loadNativeProcesses().cleanupOrphanOutputs(dataDir, [...processIds]);
}

/**
 * Drop `<dataDir>/queue.json` `pending` / `history` entries whose `processId`
 * is not one of `processIds`, rewriting the file only when something was
 * removed. Returns how many were removed (0 for a missing or corrupt file).
 */
export function cleanupStaleQueueEntries(dataDir: string, processIds: Iterable<string>): Promise<number> {
    return loadNativeProcesses().cleanupStaleQueueEntries(dataDir, [...processIds]);
}

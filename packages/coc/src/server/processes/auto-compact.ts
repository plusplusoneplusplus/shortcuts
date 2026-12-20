/**
 * Chat auto-compact: a per-conversation, opt-in threshold that compacts
 * the provider session in the background after a persisted assistant response
 * pushes total context usage strictly above the threshold.
 *
 * Every chat mode shares it.
 *
 * Copilot and Claude compact in the background on their own (Copilot infinite
 * sessions; Claude Code's precomputed and idle compaction), so for them CoC
 * queues nothing: the threshold is handed to the provider instead
 * (`nativeCompactionOptions`), and the chat never pauses for compaction.
 * Codex joins them when the experimental `codex.backgroundCompaction` setting
 * turns on its `async_compaction` feature.
 *
 * State lives at `metadata.autoCompact` (see `ProcessAutoCompactState`). The
 * check runs only from the lifecycle runner after a completed response, never
 * from UI timers or while a response streams. It admits the same durable
 * compaction task as `/compact` (forced onto the queue so it always runs in the
 * background), so ordering, restart recovery, dedupe and queued-only
 * cancellation are those of manual compaction. Running compactions keep the
 * provider's own lifecycle: Codex times out after 120s, Copilot and Claude
 * have no CoC-level deadline.
 */

import type { AIProcess, ConversationTurn, GenericProcessMetadata, ProcessStore } from '@plusplusoneplusplus/forge';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import type { AutoCompactOutcome, AutoCompactSettingsRequest, ProcessAutoCompactState } from '@plusplusoneplusplus/coc-shared/coc';
import { AUTO_COMPACT_MAX_CONSECUTIVE_FAILURES } from '@plusplusoneplusplus/coc-native';
import { compactProcess, type CompactionQueueBridge } from './compact-process';
import { processOperationAdmission } from './process-operation-admission';
import { APIError } from '../errors';
import type { ChatProvider } from '../tasks/task-types';
import { readActiveProviderSession } from './active-provider-session';
import * as path from 'path';
import { CONFIG_FILE_NAME, DEFAULT_CONFIG, resolveConfig } from '../../config';

export type AutoCompactSkipReason =
    | 'not-found' | 'disabled' | 'paused' | 'no-response' | 'already-evaluated'
    | 'unknown-usage' | 'below-threshold' | 'already-compacting' | 'provider-native';

export type AutoCompactCheckResult =
    | { action: 'skipped'; reason: AutoCompactSkipReason }
    | { action: 'queued'; taskId?: string }
    | { action: 'failed'; error: string; settlementError?: string };

const UNSUPPORTED_STATE_ERROR = 'Unsupported auto-compact settings. Explicitly configure enabled and thresholdTokens with PUT before resuming.';


export function readAutoCompact(metadata: GenericProcessMetadata | undefined): ProcessAutoCompactState | undefined {
    const value = metadata?.autoCompact as ProcessAutoCompactState | undefined;
    return value && typeof parseAutoCompactSettings(value) !== 'string' ? value : undefined;
}

/** Providers that compact in the background themselves; CoC queues no compaction for them. */
const NATIVE_BACKGROUND_COMPACTION: ReadonlySet<ChatProvider> = new Set(['copilot', 'claude']);

/** Server settings that change which providers compact natively. */
export interface NativeCompactionSettings {
    /** `codex.backgroundCompaction`: Codex's experimental `async_compaction` feature. */
    codexBackgroundCompaction?: boolean;
}

/** Reads the native-compaction settings from the server's config file. */
export function readNativeCompactionSettings(dataDir: string | undefined): NativeCompactionSettings {
    if (!dataDir) return {};
    try {
        return { codexBackgroundCompaction: resolveConfig(path.join(dataDir, CONFIG_FILE_NAME)).codex.backgroundCompaction === true };
    } catch {
        return {};
    }
}

/**
 * Threshold a project orchestrator chat compacts at when it has no
 * auto-compact setting of its own (`chat.orchestratorAutoCompactTokens`).
 */
export function readOrchestratorAutoCompactTokens(dataDir: string | undefined): number {
    const fallback = DEFAULT_CONFIG.chat.orchestratorAutoCompactTokens;
    if (!dataDir) return fallback;
    try {
        const value = resolveConfig(path.join(dataDir, CONFIG_FILE_NAME)).chat?.orchestratorAutoCompactTokens;
        return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback;
    } catch {
        return fallback;
    }
}

/**
 * A project orchestrator chat is long-lived and takes in every thread's
 * results, so without compaction its context only grows: every turn then
 * re-reads hundreds of thousands of tokens, and a provider's own default
 * (Copilot compacts at 80% of the window, which a long-context model never
 * reaches) does not help. One that has never had an auto-compact setting gets
 * the server's orchestrator default, saved like a user's own setting, so the
 * chat's auto-compact panel shows it and can change or turn it off. A chat with
 * any saved setting, enabled or not, keeps it. Returns the process as stored
 * afterwards.
 */
export async function ensureOrchestratorAutoCompact(
    store: ProcessStore, processId: string, thresholdTokens: number,
): Promise<AIProcess | undefined> {
    return processOperationAdmission.runExclusive(processId, async () => {
        const proc = await store.getProcess(processId);
        if (!proc || proc.metadata?.orchestrator !== true || proc.metadata?.autoCompact !== undefined) return proc;
        if (!Number.isSafeInteger(thresholdTokens) || thresholdTokens <= 0) return proc;
        const autoCompact: ProcessAutoCompactState = { enabled: true, thresholdTokens, updatedAt: new Date().toISOString() };
        const metadata = withAutoCompact(proc.metadata, autoCompact);
        await store.updateProcess(proc.id, { metadata });
        return { ...proc, metadata };
    });
}

export function compactsNatively(provider: ChatProvider, settings: NativeCompactionSettings = {}): boolean {
    if (provider === 'codex') return settings.codexBackgroundCompaction === true;
    return NATIVE_BACKGROUND_COMPACTION.has(provider);
}

/** Native threshold bounds, as a fraction of the window: Copilot blocks at 0.95. */
const MIN_NATIVE_FRACTION = 0.1;
const MAX_NATIVE_FRACTION = 0.9;

/**
 * The chat's enabled auto-compact threshold as provider-native turn options:
 * Copilot's background compaction threshold, Claude Code's auto-compact
 * percentage, or Codex thread config (`async_compaction` on, plus
 * `model_auto_compact_token_limit` when the chat has a threshold). Copilot and
 * Claude get nothing when auto-compact is off or the window is unknown; a
 * provider that compacts through CoC's queue never gets anything.
 */
export function nativeCompactionOptions(
    provider: ChatProvider, proc: Pick<AIProcess, 'metadata' | 'tokenLimit'> | undefined,
    settings: NativeCompactionSettings = {},
): {
    backgroundCompactionThreshold?: number;
    environmentVariables?: Record<string, string>;
    codexThreadConfig?: Record<string, unknown>;
} {
    const state = readAutoCompact(proc?.metadata);
    if (provider === 'codex') {
        // Codex takes an absolute token limit, so the threshold passes as is.
        if (!compactsNatively(provider, settings)) return {};
        return {
            codexThreadConfig: {
                features: { async_compaction: true },
                ...(state?.enabled ? { model_auto_compact_token_limit: state.thresholdTokens } : {}),
            },
        };
    }
    const limit = proc?.tokenLimit;
    if (!compactsNatively(provider) || !state?.enabled || typeof limit !== 'number' || !(limit > 0)) return {};
    const fraction = Math.min(MAX_NATIVE_FRACTION, Math.max(MIN_NATIVE_FRACTION, state.thresholdTokens / limit));
    return provider === 'copilot'
        ? { backgroundCompactionThreshold: fraction }
        : { environmentVariables: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: String(Math.round(fraction * 100)) } };
}

/** Validates a settings body; returns an error message when invalid. */
export function parseAutoCompactSettings(body: unknown): AutoCompactSettingsRequest | string {
    const value = body as Partial<AutoCompactSettingsRequest> | undefined;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return 'auto-compact settings must be an object';
    if (typeof value?.enabled !== 'boolean') return 'enabled must be a boolean';
    if ('thresholdPercent' in value) return 'thresholdPercent is unsupported; explicitly configure thresholdTokens';
    const tokens = value.thresholdTokens;
    if (typeof tokens !== 'number' || !Number.isSafeInteger(tokens) || tokens <= 0) {
        return 'thresholdTokens must be a finite positive safe integer';
    }
    return { enabled: value.enabled, thresholdTokens: tokens };
}

/** Total context-token usage, independent of the model's reported limit. */
export function contextUsageTokens(proc: Pick<AIProcess, 'currentTokens'>): number | undefined {
    const used = proc.currentTokens;
    if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) return undefined;
    return used;
}

function latestResponseTurn(turns: ConversationTurn[] | undefined): ConversationTurn | undefined {
    for (let i = (turns?.length ?? 0) - 1; i >= 0; i--) {
        const turn = turns![i];
        if (turn.role === 'assistant' && !turn.displayOnly) return turn.streaming ? undefined : turn;
    }
    return undefined;
}

function withAutoCompact(metadata: GenericProcessMetadata | undefined, autoCompact: ProcessAutoCompactState): GenericProcessMetadata {
    return { ...(metadata ?? { type: 'chat' }), autoCompact };
}

/**
 * Persist the user's setting. Any change re-arms a paused or failing state; a
 * save never triggers compaction by itself.
 */
export async function saveAutoCompactSettings(
    store: ProcessStore, processId: string, workspaceId: string | undefined, settings: AutoCompactSettingsRequest,
): Promise<ProcessAutoCompactState | undefined> {
    const parsed = parseAutoCompactSettings(settings);
    if (typeof parsed === 'string') throw new APIError(400, parsed, 'INVALID_AUTO_COMPACT_SETTINGS');
    return processOperationAdmission.runExclusive(processId, async () => {
        const proc = await store.getProcess(processId, workspaceId);
        if (!proc) return undefined;
        const prior = readAutoCompact(proc.metadata);
        const changed = !prior || prior.enabled !== parsed.enabled || prior.thresholdTokens !== parsed.thresholdTokens;
        const next: ProcessAutoCompactState = { ...prior, ...parsed, updatedAt: new Date().toISOString() };
        if (changed) {
            next.consecutiveFailures = 0;
            delete next.paused;
        }
        await store.updateProcess(proc.id, { metadata: withAutoCompact(proc.metadata, next) });
        return next;
    });
}

/** Clear a pause and its failure streak. The next response re-evaluates. */
export async function resumeAutoCompact(
    store: ProcessStore, processId: string, workspaceId: string | undefined,
): Promise<ProcessAutoCompactState | undefined> {
    return processOperationAdmission.runExclusive(processId, async () => {
        const proc = await store.getProcess(processId, workspaceId);
        const prior = readAutoCompact(proc?.metadata);
        if (proc?.metadata?.autoCompact !== undefined && !prior) {
            throw new APIError(409, UNSUPPORTED_STATE_ERROR, 'AUTO_COMPACT_UNSUPPORTED_STATE');
        }
        if (!proc || !prior) return prior;
        const next: ProcessAutoCompactState = { ...prior, consecutiveFailures: 0 };
        delete next.paused;
        await store.updateProcess(proc.id, { metadata: withAutoCompact(proc.metadata, next) });
        return next;
    });
}

/**
 * Apply a settled automatic attempt to the state. Success clears the streak;
 * failed or insufficient attempts extend it and pause at the limit; an
 * unsupported provider pauses at once; queued cancellation is the user's
 * choice and changes nothing else.
 */
export function settleAutoCompactState(
    state: ProcessAutoCompactState,
    outcome: AutoCompactOutcome,
    details: Omit<NonNullable<ProcessAutoCompactState['lastResult']>, 'outcome' | 'at'> = {},
): ProcessAutoCompactState {
    const at = new Date().toISOString();
    const next: ProcessAutoCompactState = { ...state, lastResult: { outcome, at, ...details } };
    delete next.taskId;
    if (outcome === 'succeeded') next.consecutiveFailures = 0;
    if (outcome === 'failed' || outcome === 'insufficient') {
        next.consecutiveFailures = (state.consecutiveFailures ?? 0) + 1;
        if (next.consecutiveFailures >= AUTO_COMPACT_MAX_CONSECUTIVE_FAILURES) next.paused = { reason: 'failures', at };
    }
    if (outcome === 'unsupported') next.paused = { reason: 'unsupported', at };
    return next;
}

/**
 * Metadata update for a cancelled queued compaction: settles the automatic
 * state when the cancelled task was the automatic one.
 */
export function autoCompactCancelledMetadata(metadata: GenericProcessMetadata, taskId: string): GenericProcessMetadata {
    const state = readAutoCompact(metadata);
    if (state?.taskId !== taskId) return metadata;
    return withAutoCompact(metadata, settleAutoCompactState(state, 'cancelled', { turnIndex: state.lastEvaluatedTurnIndex }));
}

/**
 * A recorded automatic task that is no longer queued or running (for example
 * a compaction interrupted by a restart) settles from its compaction record.
 */
function reconcileStaleAttempt(proc: AIProcess, state: ProcessAutoCompactState, bridge: CompactionQueueBridge): ProcessAutoCompactState {
    if (!state.taskId) return state;
    const own = proc.metadata?.compaction?.taskId === state.taskId ? proc.metadata.compaction : undefined;
    const status = bridge.getTask ? bridge.getTask(state.taskId)?.status : own?.state;
    if (status === 'queued' || status === 'running') return state;
    const outcome: AutoCompactOutcome = own?.state === 'completed' ? 'succeeded' : own?.state === 'cancelled' ? 'cancelled' : 'failed';
    return settleAutoCompactState(state, outcome, {
        turnIndex: state.lastEvaluatedTurnIndex,
        ...(own?.error ? { error: own.error } : {}),
    });
}

/**
 * Post-response check. Called only after a completed, persisted assistant
 * response. Claims the response atomically (`lastEvaluatedTurnIndex`) so each
 * response gets at most one automatic attempt across events, tabs and restarts.
 */
export async function maybeAutoCompactAfterResponse(
    store: ProcessStore, bridge: CompactionQueueBridge | undefined, processId: string, workspaceId?: string,
    settings: NativeCompactionSettings = {},
): Promise<AutoCompactCheckResult> {
    if (!bridge?.enqueue) return { action: 'skipped', reason: 'disabled' };
    let claim: AIProcess | undefined;
    try {
        return await processOperationAdmission.runExclusive(processId, async (): Promise<AutoCompactCheckResult> => {
            const proc = await store.getProcess(processId, workspaceId);
            if (!proc) return { action: 'skipped', reason: 'not-found' };
            const stored = readAutoCompact(proc.metadata);
            if (proc.metadata?.autoCompact !== undefined && !stored) {
                getLogger().warn(LogCategory.AI, `[AutoCompact] Check failed for ${proc.id}: ${UNSUPPORTED_STATE_ERROR}`);
                return { action: 'failed', error: UNSUPPORTED_STATE_ERROR };
            }
            if (!stored?.enabled) return { action: 'skipped', reason: 'disabled' };
            if (compactsNatively(readActiveProviderSession(proc).provider as ChatProvider, settings)) {
                return { action: 'skipped', reason: 'provider-native' };
            }
            const state = reconcileStaleAttempt(proc, stored, bridge);
            const persist = (next: ProcessAutoCompactState) => store.updateProcess(proc.id, { metadata: withAutoCompact(proc.metadata, next) });
            if (state !== stored) await persist(state);
            if (state.paused) return { action: 'skipped', reason: 'paused' };
            const response = latestResponseTurn(proc.conversationTurns);
            if (!response) return { action: 'skipped', reason: 'no-response' };
            if ((state.lastEvaluatedTurnIndex ?? -1) >= response.turnIndex) return { action: 'skipped', reason: 'already-evaluated' };
            const tokens = contextUsageTokens(proc);
            if (tokens === undefined) return { action: 'skipped', reason: 'unknown-usage' };
            if (tokens <= state.thresholdTokens) return { action: 'skipped', reason: 'below-threshold' };
            const compaction = proc.metadata?.compaction;
            if (state.taskId || compaction?.state === 'queued' || compaction?.state === 'running' || bridge.findCompactionTask?.(proc.id)) {
                await persist({ ...state, lastEvaluatedTurnIndex: response.turnIndex });
                return { action: 'skipped', reason: 'already-compacting' };
            }
            const claimed: ProcessAutoCompactState = { ...state, lastEvaluatedTurnIndex: response.turnIndex };
            await persist(claimed);
            claim = { ...proc, metadata: withAutoCompact(proc.metadata, claimed) };
            // Claim and queue admission form one boundary; a later turn cannot slip
            // between them. enqueueAdmitted avoids taking mutation admission twice.
            const outcome = await compactProcess(store, claim, undefined, bridge, undefined, { trigger: 'auto', admissionHeld: true });
            return { action: 'queued', taskId: outcome.taskId };
        });
    } catch (error) {
        if (!claim) throw error;
        const message = error instanceof Error ? error.message : String(error);
        try {
            await settleAutoCompaction(store, claim.id, undefined, { error: message });
        } catch (settleError) {
            const settlementError = settleError instanceof Error ? settleError.message : String(settleError);
            getLogger().warn(LogCategory.AI, `[AutoCompact] Failed to record admission outcome for ${claim.id}: ${settlementError}; original compaction error: ${message}`);
            return { action: 'failed', error: message, settlementError };
        }
        return { action: 'failed', error: message };
    }
}

/**
 * Settle an automatic compaction from its persisted compaction record and the
 * refreshed usage. `taskId` must match the recorded automatic task (omitted
 * only when admission itself failed). Insufficient means usage still strictly
 * exceeds the threshold after a completed compaction.
 */
export async function settleAutoCompaction(
    store: ProcessStore,
    processId: string,
    taskId: string | undefined,
    result: { unsupported?: boolean; error?: string; tokensBefore?: number },
): Promise<ProcessAutoCompactState | undefined> {
    return processOperationAdmission.runExclusive(processId, async () => {
        const proc = await store.getProcess(processId);
        const state = readAutoCompact(proc?.metadata);
        if (!proc || !state || (taskId !== undefined && state.taskId !== taskId)) return undefined;
        const compaction = proc.metadata?.compaction;
        const tokens = contextUsageTokens(proc);
        const succeeded = !result.unsupported && !result.error && compaction?.taskId === taskId && compaction?.state === 'completed';
        const outcome: AutoCompactOutcome = result.unsupported ? 'unsupported'
            : !succeeded ? 'failed'
            : tokens !== undefined && tokens > state.thresholdTokens ? 'insufficient' : 'succeeded';
        const error = result.error ?? (outcome === 'failed' ? compaction?.error : undefined);
        const next = settleAutoCompactState(state, outcome, {
            turnIndex: state.lastEvaluatedTurnIndex,
            ...(result.tokensBefore !== undefined ? { tokensBefore: result.tokensBefore } : {}),
            ...(succeeded && typeof proc.currentTokens === 'number' ? { tokensAfter: proc.currentTokens } : {}),
            ...(typeof proc.tokenLimit === 'number' ? { tokenLimit: proc.tokenLimit } : {}),
            ...(error ? { error } : {}),
        });
        await store.updateProcess(proc.id, { metadata: withAutoCompact(proc.metadata, next) });
        return next;
    });
}

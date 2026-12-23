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

import type { AIProcess, GenericProcessMetadata, ProcessStore } from '@plusplusoneplusplus/forge';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import type { AutoCompactSettingsRequest, ProcessAutoCompactState } from '@plusplusoneplusplus/coc-shared/coc';
import {
    getClaudeContextWindow,
    nativeCompactionOptions,
    type ModelInfo,
    type NativeCompactionOptions,
    parseAutoCompactSettings as nativeParseAutoCompactSettings,
    planAutoCompactCheck,
    planAutoCompactResume,
    planAutoCompactSave,
    planAutoCompactSettle,
    planOrchestratorAutoCompact,
    readAutoCompactState,
    type NativeCompactionSettings,
} from '@plusplusoneplusplus/coc-native';
import { compactProcess, type CompactionQueueBridge } from './compact-process';
import { processOperationAdmission } from './process-operation-admission';
import { APIError } from '../errors';
import { readActiveProviderSession } from './active-provider-session';
import * as fs from 'fs';
import * as path from 'path';
import { CONFIG_FILE_NAME, DEFAULT_CONFIG, resolveConfig } from '../../config';
import { modelMetadataStore } from '../../agents/model-metadata-store';

// The decisions (settings checks, provider-native options, every state
// change) run natively; this module holds the admission lock, reads the
// process and writes what the plans return.
export { autoCompactCancelledMetadata, nativeCompactionOptions, type NativeCompactionSettings } from '@plusplusoneplusplus/coc-native';

export type AutoCompactSkipReason =
    | 'not-found' | 'disabled' | 'paused' | 'no-response' | 'already-evaluated'
    | 'unknown-usage' | 'below-threshold' | 'already-compacting' | 'provider-native';

export type AutoCompactCheckResult =
    | { action: 'skipped'; reason: AutoCompactSkipReason }
    | { action: 'queued'; taskId?: string }
    | { action: 'failed'; error: string; settlementError?: string };

export function readAutoCompact(metadata: GenericProcessMetadata | undefined): ProcessAutoCompactState | undefined {
    return readAutoCompactState<ProcessAutoCompactState>(metadata);
}

/** Validates a settings body; returns an error message when invalid. */
export function parseAutoCompactSettings(body: unknown): AutoCompactSettingsRequest | string {
    return nativeParseAutoCompactSettings(body);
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
 * results, so without compaction its context only grows. One that has never
 * had an auto-compact setting gets the server's orchestrator default, saved
 * like a user's own setting, so the chat's auto-compact panel shows it and can
 * change or turn it off. A chat with any saved setting, enabled or not, keeps
 * it. Returns the process as stored afterwards.
 */
export async function ensureOrchestratorAutoCompact(
    store: ProcessStore, processId: string, thresholdTokens: number,
): Promise<AIProcess | undefined> {
    return processOperationAdmission.runExclusive(processId, async () => {
        const proc = await store.getProcess(processId);
        const metadata = proc && planOrchestratorAutoCompact(proc.metadata, thresholdTokens) as GenericProcessMetadata | undefined;
        if (!proc || !metadata) return proc;
        await store.updateProcess(proc.id, { metadata });
        return { ...proc, metadata };
    });
}

/**
 * The model's known context window, for native compaction before the provider
 * has reported one: Claude Code's window for the model, else the Copilot
 * catalog's (or the static registry's). Codex compaction needs none.
 */
/** `<dataDir>/claude-context-windows.json`: model id (or `default`) to the window Claude last reported. */
const CLAUDE_WINDOWS_FILE = 'claude-context-windows.json';
const claudeWindowsCache = new Map<string, Record<string, number>>();

function claudeWindowKey(modelId: string | undefined): string {
    return modelId || 'default';
}

function readClaudeWindows(dataDir: string): Record<string, number> {
    const cached = claudeWindowsCache.get(dataDir);
    if (cached) return cached;
    let windows: Record<string, number> = {};
    try {
        const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dataDir, CLAUDE_WINDOWS_FILE), 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            windows = Object.fromEntries(Object.entries(parsed as Record<string, unknown>)
                .filter((entry): entry is [string, number] => typeof entry[1] === 'number' && entry[1] > 0));
        }
    } catch {
        // Missing or unreadable: fall back to the model-id rule.
    }
    claudeWindowsCache.set(dataDir, windows);
    return windows;
}

/**
 * Remember the window Claude reported for a model. Claude Code runs some
 * models at a larger window than their id says, and a live session is reused
 * only while its environment is unchanged, so a chat's first turn must use
 * the window its follow-ups will see.
 */
export function rememberClaudeContextWindow(dataDir: string | undefined, modelId: string | undefined, window: unknown): void {
    if (!dataDir || typeof window !== 'number' || !Number.isFinite(window) || window <= 0) return;
    const windows = readClaudeWindows(dataDir);
    const key = claudeWindowKey(modelId);
    if (windows[key] === window) return;
    windows[key] = window;
    try {
        const file = path.join(dataDir, CLAUDE_WINDOWS_FILE);
        const temp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(temp, JSON.stringify(windows, null, 2));
        fs.renameSync(temp, file);
    } catch (error) {
        getLogger().warn(LogCategory.AI, `Could not save Claude context windows: ${error instanceof Error ? error.message : error}`);
    }
}

/** Forget the remembered windows (tests). */
export function resetClaudeContextWindowCache(): void {
    claudeWindowsCache.clear();
}

export function turnContextWindow(
    provider: string, modelId: string | undefined, modelMetadata?: ModelInfo, dataDir?: string,
): number | undefined {
    if (provider === 'claude') {
        return (dataDir ? readClaudeWindows(dataDir)[claudeWindowKey(modelId)] : undefined) ?? getClaudeContextWindow(modelId);
    }
    if (provider !== 'copilot') return undefined;
    return modelMetadata?.capabilities?.limits?.max_context_window_tokens
        ?? (modelId ? modelMetadataStore.getContextWindow(modelId) : undefined);
}

export interface TurnNativeCompactionInput {
    store: ProcessStore;
    dataDir: string | undefined;
    processId: string;
    provider: string;
    /** A project orchestrator chat, which gets the orchestrator default threshold. */
    orchestrator: boolean;
    /** The process as the turn read it. */
    process: AIProcess | undefined;
    /** The model sent to the provider, and its catalog metadata. */
    modelId: string | undefined;
    modelMetadata?: ModelInfo;
}

/**
 * The provider-native compaction options of one chat turn: the chat's
 * auto-compact threshold as Copilot's background compaction threshold,
 * Claude Code's auto-compact percentage or Codex thread config. First turns
 * and follow-ups both come here, so a live provider session sees the same
 * options (and Claude the same environment) on every turn and is not
 * restarted for a difference: before the provider reports the window, the
 * model's known one stands in.
 */
export async function resolveTurnNativeCompaction(input: TurnNativeCompactionInput): Promise<NativeCompactionOptions> {
    // A project chat without its own setting starts compacting at the
    // orchestrator default, so its context does not grow without bound.
    const proc = input.orchestrator
        ? await ensureOrchestratorAutoCompact(input.store, input.processId, readOrchestratorAutoCompactTokens(input.dataDir)) ?? input.process
        : input.process;
    if (input.provider === 'claude') rememberClaudeContextWindow(input.dataDir, input.modelId, proc?.tokenLimit);
    return nativeCompactionOptions(input.provider, proc, readNativeCompactionSettings(input.dataDir),
        turnContextWindow(input.provider, input.modelId, input.modelMetadata, input.dataDir));
}

/** The turn's environment: the chat's variables, then native compaction's. */
export function turnEnvironmentVariables(
    chatEnvironment: Record<string, string> | undefined,
    nativeCompaction: NativeCompactionOptions,
): Record<string, string> | undefined {
    return chatEnvironment || nativeCompaction.environmentVariables
        ? { ...chatEnvironment, ...nativeCompaction.environmentVariables }
        : undefined;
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
        const write = planAutoCompactSave<ProcessAutoCompactState>(proc.metadata, parsed);
        await store.updateProcess(proc.id, { metadata: write.metadata as GenericProcessMetadata });
        return write.state;
    });
}

/** Clear a pause and its failure streak. The next response re-evaluates. */
export async function resumeAutoCompact(
    store: ProcessStore, processId: string, workspaceId: string | undefined,
): Promise<ProcessAutoCompactState | undefined> {
    return processOperationAdmission.runExclusive(processId, async () => {
        const proc = await store.getProcess(processId, workspaceId);
        const plan = planAutoCompactResume<ProcessAutoCompactState>(proc?.metadata);
        if (plan && 'error' in plan) throw new APIError(409, plan.error, 'AUTO_COMPACT_UNSUPPORTED_STATE');
        if (!proc || !plan) return undefined;
        await store.updateProcess(proc.id, { metadata: plan.metadata as GenericProcessMetadata });
        return plan.state;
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
            const plan = planAutoCompactCheck({
                metadata: proc.metadata,
                provider: readActiveProviderSession(proc).provider,
                settings,
                currentTokens: proc.currentTokens,
                turns: proc.conversationTurns,
                getTask: bridge.getTask ? (taskId) => bridge.getTask!(taskId) : undefined,
                hasCompactionTask: () => !!bridge.findCompactionTask?.(proc.id),
            });
            const persist = (metadata: Record<string, unknown>) => store.updateProcess(proc.id, { metadata: metadata as GenericProcessMetadata });
            const { outcome } = plan;
            if (outcome.action === 'failed') {
                getLogger().warn(LogCategory.AI, `[AutoCompact] Check failed for ${proc.id}: ${outcome.error}`);
                return { action: 'failed', error: outcome.error };
            }
            if (plan.reconciled) await persist(plan.reconciled);
            if (outcome.action === 'skip') {
                if (outcome.write) await persist(outcome.write);
                return { action: 'skipped', reason: outcome.reason as AutoCompactSkipReason };
            }
            await persist(outcome.write);
            claim = { ...proc, metadata: outcome.write as GenericProcessMetadata };
            // Claim and queue admission form one boundary; a later turn cannot slip
            // between them. enqueueAdmitted avoids taking mutation admission twice.
            const result = await compactProcess(store, claim, undefined, bridge, undefined, { trigger: 'auto', admissionHeld: true });
            return { action: 'queued', taskId: result.taskId };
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
        const write = proc && planAutoCompactSettle<ProcessAutoCompactState>({
            metadata: proc.metadata, taskId, result, currentTokens: proc.currentTokens, tokenLimit: proc.tokenLimit,
        });
        if (!proc || !write) return undefined;
        await store.updateProcess(proc.id, { metadata: write.metadata as GenericProcessMetadata });
        return write.state;
    });
}

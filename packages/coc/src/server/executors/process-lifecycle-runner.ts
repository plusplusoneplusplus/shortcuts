/**
 * Process Lifecycle Runner
 *
 * Owns the full process lifecycle for a queued task:
 * - Cancellation check (pre-execution)
 * - Follow-up routing (reuses an existing process)
 * - AIProcess creation and store registration
 * - executeByType dispatch (delegated via callback)
 * - Conversation turn assembly (user + assistant)
 * - Cold-resume historical turn prepending
 * - Process status update (completed / failed)
 * - Fire-and-forget title generation
 * - Output persistence in finally
 *
 * Extracted from CLITaskExecutor so the bridge becomes a thin routing facade.
 * Extends BaseExecutor for shared streaming/session plumbing (sessions map,
 * cleanupSession, flushConversationTurn, persistOutput).
 */

import * as path from 'path';
import { reconcileRalphGoal } from '../ralph/grilling-state';
import type {
    AIProcess,
    ConversationTurn,
    ProcessStore,
    QueuedTask,
    TaskExecutionResult,
    TurnSource,
} from '@plusplusoneplusplus/forge';
import type {
    Attachment,
    StoredEffortTiersMap,
} from '@plusplusoneplusplus/coc-agent-sdk';
import {
    getLogger,
    LogCategory,
} from '@plusplusoneplusplus/coc-workflow';
import {
    isEffortTierKey,
    mergeEffortTiersWithDefaults,
    modelMetadataStore,
    resolveModelForProvider,
} from '@plusplusoneplusplus/coc-agent-sdk';
import {
    mergeConsecutiveContentItems,
    toQueueProcessId,
} from '@plusplusoneplusplus/forge';
import { DEFAULT_CHAT_STYLE, isChatStyle, type ChatStyle } from '@plusplusoneplusplus/coc-client';
import {
    isChatStyleEligiblePayload,
    buildChatStyleBlock,
    persistChatStyleOnUserTurn,
    prependChatStyleBlock,
} from './chat-style-prompt';
import {
    buildChatModeDisplayBlock,
    prependChatModeDirective,
    resolveFirstTurnDirectiveMode,
} from './chat-mode-directive';
import type { AutoProviderResolutionResult } from '../agent-providers/auto-provider-router';
import type { ChatPayload, ChatProvider, PrClassificationPayload } from '../tasks/task-types';
import { isAutoProviderRoutingRequested } from '../tasks/auto-provider-routing';
import {
    extractPrompt,
    applySkillContent,
    prependSelectedSkillsDirective,
} from './prompt-builder';
import { rehydrateImagesIfNeeded } from './image-store';
import { cleanupChatAttachmentTempDir } from './chat-image-policy';
import { buildLiveConversationCostEstimate } from '../processes/process-metadata-read-model';
import { finalizeOrphanedProcess } from '../processes/finalize-orphaned-turn';
import { turnProviderAttribution } from '../processes/active-provider-session';
import { bindDetectedPullRequestsForProcess } from '../processes/bind-detected-pull-requests';
import type { FollowUpTurnOptions } from './follow-up-executor';
import {
    isChatFollowUp,
    isChatPayload,
    isDreamRunPayload,
    isPrClassificationPayload,
    isRunWorkflowPayload,
    isRunScriptPayload,
    hasNoteChatContext,
    isRalphMode,
    isRalphFinalCheckRepairTurn,
    normalizeChatMode,
    resolveChatProvider,
    serializeForEachMetadata,
    serializeMapReduceMetadata,
    serializeCommitChatMetadata,
    serializePullRequestChatMetadata,
    serializeRalphMetadata,
    serializeTaskGroupMetadata,
} from '../tasks/task-types';
import { deriveScriptTitle } from './title-generator';
import { BaseExecutor } from './base-executor';
import { EMPTY_EXECUTOR_RUNTIME } from './executor-runtime-contracts';
import { getRefrainTaskContext } from '../sentinel-refrains/refrain-metadata';
import type { LifecycleRuntime } from './executor-runtime-contracts';
import { updateForEachGenerationMetadataFromAssistantTurn } from '../for-each/for-each-generation-metadata';
import { updateMapReduceGenerationMetadataFromAssistantTurn } from '../map-reduce/map-reduce-generation-metadata';
import { validateBotControlMetadata } from '../messaging/bot-control-metadata';
import { processOperationAdmission } from '../processes/process-operation-admission';
import { readAutomationTurnSource } from '../processes/automation-turn-source';
import { connectorMessagingOrigin, isMessagingJobOrigin } from '../messaging/job-notices';
import { SentinelDependencyStore } from '../sentinel-todos/sentinel-dependency-store';
import { guardSentinelPrOutcomeExecution } from '../triggers/sentinel-pr-outcome-execution';

// ============================================================================
// Constants
// ============================================================================

/** Statuses that represent a terminal (non-overwritable) process state. */
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled']);

export { TERMINAL_STATUSES };

/** Tool names that create files (mirrors client-side conversationScan.ts). */
const CREATE_TOOL_NAMES = new Set(['create', 'write_file', 'create_file', 'apply_patch']);

function getToolCallName(toolCall: NonNullable<ConversationTurn['timeline']>[number]['toolCall']): string {
    if (!toolCall) return '';
    return (toolCall as any).toolName || toolCall.name || '';
}

function extractApplyPatchResultPaths(result: string): string[] {
    const paths: string[] = [];
    const addedMatch = /Added \d+ file\(s\): (.+)/.exec(result);
    if (addedMatch) {
        paths.push(...addedMatch[1].split(',').map(s => s.trim()).filter(Boolean));
    }
    for (const match of result.matchAll(/^add:\s*(.+)$/gm)) {
        const path = match[1].trim();
        if (path) paths.push(path);
    }
    return paths;
}

/**
 * Scan conversation turns for a created `.plan.md` file.
 * Mirrors the client-side detection in ChatDetail.tsx.
 */
export function scanTurnsForPlanFile(turns: ConversationTurn[]): string | undefined {
    for (const turn of turns) {
        for (const item of turn.timeline ?? []) {
            if (item.type !== 'tool-complete' || !item.toolCall) continue;
            const toolName = getToolCallName(item.toolCall);
            if (!CREATE_TOOL_NAMES.has(toolName)) continue;

            // Handle apply_patch: check result text and string args "*** Add File: ..."
            if (toolName === 'apply_patch') {
                const paths: string[] = [];
                const result = item.toolCall.result;
                if (typeof result === 'string') {
                    paths.push(...extractApplyPatchResultPaths(result));
                }
                const rawArgs = item.toolCall.args as Record<string, unknown>;
                const patchText = typeof rawArgs?.diff === 'string' ? rawArgs.diff : '';
                for (const m of patchText.matchAll(/^\*\*\* Add File: (.+)$/gm)) {
                    paths.push(m[1].trim());
                }
                const planPath = paths.find(p => p.endsWith('.plan.md'));
                if (planPath) return planPath;
                continue;
            }

            const args = item.toolCall.args ?? {};
            const filePath = String(args.path || args.filePath || '');
            if (filePath.endsWith('.plan.md')) return filePath;
        }
    }
    return undefined;
}

/**
 * `context.files[0]` may carry raw instruction text rather than a file path
 * (scheduled chats enqueue `files: [schedule.target]` to drive prompt
 * construction). Only a path-shaped value (absolute POSIX or Windows drive
 * path, mirroring the SPA's isAbsolutePath) is recorded as the chat's plan
 * file, so prompt text never surfaces as a readable plan path in the UI.
 */
export function asPlanFilePath(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    return value.startsWith('/') || /^[A-Za-z]:[/\\]/.test(value) ? value : undefined;
}

// ============================================================================
// Types
// ============================================================================

export interface LifecycleRunnerOptions {
    /** Set of task IDs that have been cancelled (shared with the bridge). */
    cancelledTasks: Set<string>;
    /** Delegate follow-up execution to the FollowUpExecutor. */
    executeFollowUpFn: (
        processId: string,
        message: string,
        attachments?: Attachment[],
        mode?: string,
        deliveryMode?: string,
        images?: string[],
        selectedSkillNames?: string[],
        model?: string,
        turnSource?: TurnSource,
        /** Per-turn reasoning-effort override, when provided by the caller. */
        reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh',
        /** Require this exact SDK session ID to be resumed; no fresh-session fallback. */
        strictResumeSessionId?: string,
        /** Per-turn options carried by the accepted message (provider, ...). */
        options?: FollowUpTurnOptions,
    ) => Promise<void>;
    /**
     * Resume a process whose durable `pendingAskUserAnswer` was persisted after
     * a restart. Used in place of `executeFollowUpFn` for follow-up tasks tagged
     * with `context.askUserResume`. The synthesized answer message is rebuilt
     * from the store at execution time.
     */
    resumePendingAskUserFn?: (processId: string) => Promise<void>;
    /** Dispatch execution by task type (chat/workflow/script). */
    executeByTypeFn: (task: QueuedTask, prompt: string) => Promise<unknown>;
    /** Resolve the working directory for a given task. */
    getWorkingDirectoryFn: (task: QueuedTask) => string | undefined;
    /** Resolve Auto default-provider routing when a queued task starts. */
    resolveDefaultProvider?: (options?: { forceAuto?: boolean }) => Promise<AutoProviderResolutionResult>;
    /**
     * Live read of the admin-configured effort tiers for a provider. Needed at
     * execution because Auto tasks defer tier resolution until their provider is
     * known. Absent resolvers fall back to the hardcoded defaults.
     */
    getEffortTiersForProvider?: (provider: ChatProvider) => StoredEffortTiersMap | undefined;
    /** Drain one pending message after task completes (server-side follow-up drain). */
    onDrainPendingMessages?: (processId: string, taskId: string) => Promise<void>;
    onPrOutcomeDeferred?: (processId: string, taskId: string) => void;
    /** Called after a completed assistant response is persisted (before pending messages drain). */
    onResponseCompleted?: (processId: string) => Promise<void>;
    /**
     * Called after a ralph-mode task completes successfully.
     * The bridge uses this to parse RALPH_NEXT/RALPH_COMPLETE and enqueue the
     * next iteration (or emit a session-complete event).
     */
    onRalphNext?: (processId: string, task: QueuedTask, responseText: string) => void | Promise<void>;
    /**
     * Called after a cron-originated follow-up task finishes (success or failure).
     * The bridge uses this to invoke `CronExecutor.onTickComplete()` so the
     * cron's tickCount/lastTickAt advance and the next timer is armed.
     *
     * Only invoked when the follow-up's payload context identifies a cron
     * (`context.source === 'cron'` and `typeof context.cronId === 'string'`).
     */
    onCronTickComplete?: (cronId: string, success: boolean) => Promise<void> | void;
    /**
     * Called after a trigger-originated follow-up task finishes (success or
     * failure). The bridge uses this to invoke `TriggerManager.onActionComplete()`
     * so the trigger's in-flight suppression guard clears and the next failing
     * transition can fire again.
     *
     * Only invoked when the follow-up's payload context identifies a trigger
     * (`context.source === 'trigger'` and `typeof context.triggerId === 'string'`).
     */
    onTriggerActionComplete?: (triggerId: string, success: boolean, deliveryId?: string) => Promise<void> | void;
}

/**
 * Invoke `opts.onTriggerActionComplete` when the follow-up's payload context
 * identifies a trigger-originated action. Errors are logged but never rethrown,
 * so that bookkeeping failures cannot mask the follow-up's actual outcome.
 */
async function notifyTriggerActionComplete(
    opts: LifecycleRunnerOptions,
    ctx: Record<string, unknown> | undefined,
    success: boolean,
    logger: ReturnType<typeof getLogger>,
): Promise<void> {
    if (!opts.onTriggerActionComplete) return;
    if (!ctx || ctx.source !== 'trigger') return;
    if (typeof ctx.triggerId !== 'string' || ctx.triggerId.length === 0) return;
    try {
        if (typeof ctx.deliveryId === 'string') await opts.onTriggerActionComplete(ctx.triggerId, success, ctx.deliveryId);
        else await opts.onTriggerActionComplete(ctx.triggerId, success);
    } catch (err) {
        logger.warn(
            LogCategory.AI,
            `[QueueExecutor] onTriggerActionComplete(${ctx.triggerId}, success=${success}) failed: ${err instanceof Error ? err.message : String(err)}`,
        );
    }
}

/**
 * Invoke `opts.onCronTickComplete` when the follow-up's payload context
 * identifies a cron-originated tick. Errors are logged but never rethrown,
 * so that bookkeeping failures cannot mask the follow-up's actual outcome.
 */
async function notifyCronTickComplete(
    opts: LifecycleRunnerOptions,
    ctx: Record<string, unknown> | undefined,
    success: boolean,
    logger: ReturnType<typeof getLogger>,
): Promise<void> {
    if (!opts.onCronTickComplete) return;
    if (!ctx || ctx.source !== 'cron') return;
    if (typeof ctx.cronId !== 'string' || ctx.cronId.length === 0) return;
    try {
        await opts.onCronTickComplete(ctx.cronId, success);
    } catch (err) {
        logger.warn(
            LogCategory.AI,
            `[QueueExecutor] onCronTickComplete(${ctx.cronId}, success=${success}) failed: ${err instanceof Error ? err.message : String(err)}`,
        );
    }
}

type AutoProviderRoutingMetadata = NonNullable<ChatPayload['context']>['autoProviderRouting'];

function isConcreteProvider(provider: unknown): provider is ChatProvider {
    return resolveChatProvider(provider) !== undefined;
}

function updateDreamMetadataFromResult(
    metadata: Record<string, unknown>,
    result: unknown,
): Record<string, unknown> | undefined {
    const dream = metadata.dream;
    if (!dream || typeof dream !== 'object' || Array.isArray(dream)) return undefined;
    if (!result || typeof result !== 'object' || Array.isArray(result)) return undefined;
    const processes = (result as Record<string, unknown>).processes;
    if (!processes || typeof processes !== 'object' || Array.isArray(processes)) return undefined;
    const record = processes as Record<string, unknown>;
    const analyzerProcessId = typeof record.analyzerProcessId === 'string' ? record.analyzerProcessId : undefined;
    const criticProcessId = typeof record.criticProcessId === 'string' ? record.criticProcessId : undefined;
    if (!analyzerProcessId && !criticProcessId) return undefined;
    return {
        ...metadata,
        dream: {
            ...(dream as Record<string, unknown>),
            ...(analyzerProcessId ? { analyzerProcessId } : {}),
            ...(criticProcessId ? { criticProcessId } : {}),
        },
    };
}

async function resolveExecutionProvider(
    task: QueuedTask,
    opts: LifecycleRunnerOptions,
    fallbackProvider: ChatProvider,
): Promise<ChatProvider> {
    if (isDreamRunPayload(task.payload)) {
        return isConcreteProvider(task.payload.provider) ? task.payload.provider : fallbackProvider;
    }
    if (!isChatPayload(task.payload)) return fallbackProvider;

    const payload = task.payload;
    if (isConcreteProvider(payload.provider)) return payload.provider;
    if (!isAutoProviderRoutingRequested(payload.context)) return fallbackProvider;
    if (!opts.resolveDefaultProvider) {
        throw new Error('Auto provider routing was requested, but no execution-time provider resolver is configured.');
    }

    const resolution = await opts.resolveDefaultProvider({ forceAuto: true });
    if (!isConcreteProvider(resolution.provider)) {
        throw new Error(resolution.error ?? 'Execution-time Auto provider routing did not select a concrete provider.');
    }

    payload.provider = resolution.provider;
    const autoProviderRouting: AutoProviderRoutingMetadata = {
        requested: true,
        selectedByAuto: resolution.selectedByAuto,
        provider: resolution.provider,
        fallbackUsed: resolution.fallbackUsed,
        warnings: resolution.warnings,
        decisions: resolution.decisions,
        ...(resolution.fallback ? { fallback: resolution.fallback } : {}),
    };
    payload.context = {
        ...(payload.context ?? {}),
        autoProviderRouting,
    };

    return resolution.provider;
}

/**
 * Resolves the launched effort tier into a model + reasoning effort now that the
 * real provider is known. Auto tasks reach execution with no model seeded (see
 * `resolveEffortTierConfig`), so this is where their tier finally lands. Tasks
 * that already carry a model — every non-Auto task, plus dream-runs and anyone
 * who named a model explicitly — are left exactly as they are.
 */
function applyEffortTierForProvider(task: QueuedTask, provider: ChatProvider, opts: LifecycleRunnerOptions): void {
    const rawTier = (task.config as { afterEffortTier?: unknown }).afterEffortTier;
    if (!isEffortTierKey(rawTier)) return;
    if (typeof task.config.model === 'string' && task.config.model.length > 0) return;

    const tiers = mergeEffortTiersWithDefaults(provider, opts.getEffortTiersForProvider?.(provider));
    const tier = tiers[rawTier];
    if (!tier) return;

    task.config.model = tier.model;
    if (typeof task.config.reasoningEffort !== 'string' || task.config.reasoningEffort.length === 0) {
        // Tier efforts are free-form strings in stored config, and the enqueue path
        // assigns them just as loosely; cast rather than narrow so an Auto task ends
        // up with the same config an explicit-provider task would have gotten.
        const config = task.config as { reasoningEffort?: string };
        if (tier.reasoningEffort !== null) config.reasoningEffort = tier.reasoningEffort;
        else delete config.reasoningEffort;
    }
}

// ============================================================================
// ProcessLifecycleRunner
// ============================================================================

export class ProcessLifecycleRunner extends BaseExecutor {
    private readonly onGenerateTitle: (processId: string, turns: ConversationTurn[]) => void;
    /** Active AI provider recorded on new processes for attribution. */
    private readonly provider: 'copilot' | 'codex' | 'claude' | 'opencode' | 'freehand';
    /**
     * Late-bound capabilities this runner needs — currently only the live read
     * of the `features.chatStyleSelector` admin flag, checked as each new
     * conversation starts so turning the experiment off immediately stops style
     * injection even for a client that still sends `chatStyle`.
     */
    private readonly runtime: LifecycleRuntime;

    constructor(
        store: ProcessStore,
        dataDir: string | undefined,
        onGenerateTitle: (processId: string, turns: ConversationTurn[]) => void,
        provider?: 'copilot' | 'codex' | 'claude' | 'opencode' | 'freehand',
        runtime?: LifecycleRuntime,
    ) {
        super(store, dataDir);
        this.onGenerateTitle = onGenerateTitle;
        this.provider = provider ?? 'copilot';
        this.runtime = runtime ?? EMPTY_EXECUTOR_RUNTIME;
    }

    /**
     * Style to run (and record) for a brand-new conversation.
     *
     * Returns `undefined` when the admin flag is off or the task is not one of
     * the four in-scope chat executors — in both cases nothing is injected and
     * `metadata.chatStyle` is left unwritten. Re-validated here because a
     * buffered or restarted task can reach this point without passing through
     * queue validation again.
     *
     * A payload with no `chatStyle` at all falls back to the server-wide
     * `features.defaultChatStyle`. Queue validation deliberately leaves an
     * omitted field off rather than writing `'default'` into it, so "the client
     * said nothing" stays distinguishable from "the user picked Default" — the
     * latter is an explicit `'default'` and still injects nothing.
     */
    private resolveNewChatStyle(payload: Record<string, unknown> | undefined): ChatStyle | undefined {
        if (this.runtime.getChatStyleSelectorEnabled?.() !== true) {
            return undefined;
        }
        if (!isChatStyleEligiblePayload(payload)) {
            return undefined;
        }
        const requested = (payload as ChatPayload | undefined)?.chatStyle;
        return isChatStyle(requested)
            ? requested
            : (this.runtime.getDefaultChatStyle?.() ?? DEFAULT_CHAT_STYLE);
    }

    /**
     * Run a queued task through the full process lifecycle.
     *
     * Handles: cancellation, follow-up routing, process creation,
     * executeByType dispatch, conversation assembly, status update,
     * and output persistence.
     */
    async run(task: QueuedTask, opts: LifecycleRunnerOptions): Promise<TaskExecutionResult> {
        const logger = getLogger();
        const startTime = Date.now();
        logger.debug(LogCategory.AI, `[QueueExecutor] Starting task ${task.id} (type: ${task.type}, name: ${task.displayName || 'unnamed'})`);

        if (opts.cancelledTasks.has(task.id)) {
            logger.debug(LogCategory.AI, `[QueueExecutor] Task ${task.id} was cancelled before starting`);
            if (isChatFollowUp(task.payload)) {
                const payload = task.payload as unknown as ChatPayload;
                task.processId = payload.processId;
                try {
                    const current = await this.store.getProcess(payload.processId!);
                    const context = payload.context as Record<string, unknown> | undefined;
                    if (current?.status !== 'cancelling' && current?.status !== 'cancelled') {
                        await this.store.updateProcess(payload.processId!, {
                            status: context?.sentinelPrOutcomeReview === true && context.sentinelPrOutcomeStopped === true
                                ? 'cancelled' : 'completed',
                        });
                    }
                } catch (err) {
                    logger.debug(LogCategory.AI, `[QueueExecutor] Failed to update process status for cancelled task ${task.id}: ${err instanceof Error ? err.message : String(err)}`);
                }
            }
            if (isChatPayload(task.payload)) {
                cleanupChatAttachmentTempDir(task.payload.imageTempDir, task.payload.attachments, task.payload.images);
            }
            return { success: false, error: new Error('Task cancelled'), durationMs: 0 };
        }

        // Follow-up: reuse the existing process
        if (getRefrainTaskContext(task)) {
            try {
                const jobs = this.runtime.getSentinelRefrains?.();
                if (!jobs) throw new Error('Sentinel jobs are unavailable');
                await jobs.guard(task);
            } catch (error) {
                return { success: false, error: error instanceof Error ? error : new Error(String(error)), durationMs: Date.now() - startTime };
            }
        }
        let trackedContext = task.payload.context as Record<string, unknown> | undefined;
        const ralphSession = (trackedContext?.ralph as { sessionId?: string } | undefined)?.sessionId;
        const nativeTracking = SentinelDependencyStore.jobTracking(this.store.getDatabase(), task.id)
            ?? SentinelDependencyStore.ralphTracking(this.store.getDatabase(), ralphSession);
        if (nativeTracking) {
            trackedContext = { ...trackedContext, sentinelTodoTracking: nativeTracking,
                spawnedFromProcessId: trackedContext?.spawnedFromProcessId ?? nativeTracking.owner.processId };
            task.payload.context = trackedContext;
        }
        if (!isChatFollowUp(task.payload) && (trackedContext?.sentinelTodoTracking || typeof trackedContext?.spawnedFromProcessId === 'string')) {
            try {
                const todos = this.runtime.getSentinelTodos?.();
                if (trackedContext?.sentinelTodoTracking) {
                    const admission = this.runtime.getSentinelDependencyAdmission?.() ?? todos?.dependencyActions;
                    if (!admission) throw new Error('Tracked dependency admission is unavailable');
                    await admission.guard(task, 'check');
                } else if (todos?.dependenciesEnabled() && !trackedContext?.sentinelScrub && !task.continuationOfSessionId) {
                    const parent = await this.store.getProcess(trackedContext!.spawnedFromProcessId as string);
                    if (parent?.metadata?.mode === 'sentinel') throw new Error('Tracked Sentinel first execution requires dependency admission context');
                }
            } catch (error) {
                return { success: false, error: error instanceof Error ? error : new Error(String(error)), durationMs: Date.now() - startTime };
            }
        }
        if (isChatFollowUp(task.payload)) {
            const followUpPayload = task.payload as unknown as ChatPayload;
            task.processId = followUpPayload.processId;
            const imageTempDir = followUpPayload.imageTempDir;
            await rehydrateImagesIfNeeded(task.payload as any);
            // Extract turnSource from payload context for cron/wakeup/trigger-triggered follow-ups
            const ctx = followUpPayload.context as Record<string, unknown> | undefined;
            const turnSource = readAutomationTurnSource(ctx);
            if (!await guardSentinelPrOutcomeExecution(this.store, task, this.runtime.getTriggerInfra?.()?.sentinelPrOutcomes)) {
                if (task.payload.sentinelPrOutcomeExecutionDeferred === true) {
                    opts.onPrOutcomeDeferred?.(followUpPayload.processId!, task.id);
                }
                return { success: true, result: 'PR outcome review retained or skipped', durationMs: Date.now() - startTime };
            }
            // Mark the target process as running BEFORE invoking the follow-up
            // executor. This closes a race where the queue has already broadcast
            // that this task is running while the process row still reads as
            // 'completed' from the prior turn, which caused the same conversation
            // to briefly appear in both Running Tasks and Completed Tasks in the
            // Activity view. Fail loud — proceeding with inconsistent state would
            // reintroduce the duplicate.
            try {
                await this.store.updateProcess(followUpPayload.processId!, { status: 'running' });
            } catch (err) {
                const errorMsg = err instanceof Error ? err.message : String(err);
                logger.warn(LogCategory.AI, `[QueueExecutor] Failed to mark follow-up process ${followUpPayload.processId} as running: ${errorMsg}`);
                await notifyCronTickComplete(opts, ctx, false, logger);
                await notifyTriggerActionComplete(opts, ctx, false, logger);
                cleanupChatAttachmentTempDir(imageTempDir, followUpPayload.attachments, followUpPayload.images);
                return { success: false, error: err instanceof Error ? err : new Error(errorMsg), durationMs: Date.now() - startTime };
            }
            try {
                let userTurnPersisted = !!task.payload.deferredMessage;
                if (followUpPayload.relayRequestId) {
                    await processOperationAdmission.runExclusive(followUpPayload.processId!, async () => {
                        const current = await this.store.getProcess(followUpPayload.processId!);
                        if (!current) throw new Error('Follow-up process is unavailable');
                        const existingUserTurn = current.conversationTurns?.find(turn => turn.role === 'user'
                            && turn.relayRequestId === followUpPayload.relayRequestId);
                        if (existingUserTurn) {
                            followUpPayload.historyCutoffTurnIndex = existingUserTurn.turnIndex;
                        } else {
                            const appended = await this.store.appendConversationTurn(
                                followUpPayload.processId!,
                                index => ({
                                    role: 'user' as const,
                                    content: followUpPayload.prompt,
                                    timestamp: new Date(),
                                    turnIndex: index,
                                    relayRequestId: followUpPayload.relayRequestId,
                                    ...(turnSource ? { turnSource } : {}),
                                    ...(followUpPayload.images?.length ? { images: followUpPayload.images } : {}),
                                    timeline: [],
                                }),
                            );
                            if (!appended) throw new Error('Follow-up user turn could not be persisted');
                            followUpPayload.historyCutoffTurnIndex = appended.turn.turnIndex;
                        }
                        userTurnPersisted = true;
                    });
                }
                // Per-turn reasoning effort flows in via the follow-up payload
                // (see queue-shared.validateAndParseTask) but follow-up tasks
                // are dispatched to the follow-up executor by *parameter*, not
                // task.config — mirror the `model` pattern and pass it
                // explicitly. `task.config.reasoningEffort` is also populated,
                // so executors that need it for restart/fork scenarios still
                // find it there.
                // Ask_user resume: the durable answer is replayed by the bridge,
                // which rebuilds the synthesized message and resumes the SDK
                // session. The payload prompt is a placeholder and is ignored.
                if (followUpPayload.context?.askUserResume === true && opts.resumePendingAskUserFn) {
                    await opts.resumePendingAskUserFn(followUpPayload.processId!);
                } else {
                    const followUpEffort = (followUpPayload as any).reasoningEffort
                        ?? task.config.reasoningEffort;
                    const strictResumeSessionId = typeof followUpPayload.resumeSessionId === 'string'
                        ? followUpPayload.resumeSessionId
                        : undefined;
                    if (!await guardSentinelPrOutcomeExecution(this.store, task, this.runtime.getTriggerInfra?.()?.sentinelPrOutcomes)) {
                        if (task.payload.sentinelPrOutcomeExecutionDeferred === true) {
                            opts.onPrOutcomeDeferred?.(followUpPayload.processId!, task.id);
                        }
                        if (ctx?.sentinelPrOutcomeStopped !== true) {
                            await this.store.updateProcess(followUpPayload.processId!, { status: 'completed' });
                        }
                        return { success: true, result: 'PR outcome review retained or skipped', durationMs: Date.now() - startTime };
                    }
                    if (getRefrainTaskContext(task)) await this.runtime.getSentinelRefrains?.()?.guard(task);
                    await opts.executeFollowUpFn(
                        followUpPayload.processId!,
                        followUpPayload.prompt,
                        followUpPayload.attachments,
                        followUpPayload.mode,
                        (followUpPayload as any).deliveryMode,
                        (followUpPayload as any).images,
                        followUpPayload.context?.skills,
                        (followUpPayload as any).model,
                        turnSource,
                        followUpEffort,
                        strictResumeSessionId,
                        // The provider accepted with this message, captured in
                        // the payload when it was queued. Reading it here
                        // rather than from process metadata is what stops a
                        // later metadata change from retargeting a message
                        // that is already queued.
                        {
                            ...(getRefrainTaskContext(task)?.kind === 'run' ? { sentinelScheduledJob: true } : {}),
                            // Server-queued gate-paused notices grant no job authority.
                            ...(getRefrainTaskContext(task)?.kind === 'notice' ? { sentinelJobNotice: true } : {}),
                            ...(userTurnPersisted ? { userTurnPersisted: true } : {}),
                            ...(imageTempDir ? { imageTempDir } : {}),
                            ...(followUpPayload.provider ? { requestedProvider: followUpPayload.provider } : {}),
                            ...(isChatStyle(followUpPayload.chatStyle) ? { chatStyle: followUpPayload.chatStyle } : {}),
                            ...(ctx?.browserDemo && typeof ctx.browserDemo === 'object'
                                && 'inputAllowed' in ctx.browserDemo && ctx.browserDemo.inputAllowed === false
                                ? { browserDemo: { inputAllowed: false as const } } : {}),
                            ...(typeof followUpPayload.historyCutoffTurnIndex === 'number'
                                ? { historyCutoffTurnIndex: followUpPayload.historyCutoffTurnIndex }
                                : {}),
                            ...(followUpPayload.relayRequestId ? { relayRequestId: followUpPayload.relayRequestId } : {}),
                            ...(ctx?.sentinelPrOutcomeReview === true ? { sentinelPrOutcomeReview: true as const } : {}),
                            ...(ctx?.sentinelPrOutcomeReview === true && ctx.sentinelPrOutcomeStopped === true
                                ? { sentinelPrOutcomeStopped: true as const } : {}),
                        },
                    );
                }
                const duration = Date.now() - startTime;
                if (ctx?.sentinelPrOutcomeReview === true && ctx.sentinelPrOutcomeStopped === true) {
                    await this.store.updateProcess(followUpPayload.processId!, { status: 'cancelled' });
                }
                logger.debug(LogCategory.AI, `[QueueExecutor] Follow-up task ${task.id} completed in ${duration}ms`);
                // Follow-up execution persists failures without throwing; only a
                // completed response is eligible for the post-response hook.
                const followUpProcess = await this.store.getProcess(followUpPayload.processId!);
                if (followUpProcess && this.dataDir) await reconcileRalphGoal(followUpProcess, { dataDir: this.dataDir, store: this.store });
                const responded = !!opts.onResponseCompleted && !opts.cancelledTasks.has(task.id)
                    && (await this.store.getProcess(followUpPayload.processId!))?.status === 'completed';
                if (responded) await opts.onResponseCompleted!(followUpPayload.processId!);
                // Drain pending messages after the response boundary
                if (opts.onDrainPendingMessages) {
                    try {
                        await opts.onDrainPendingMessages(followUpPayload.processId!, task.id);
                    } catch (err) {
                        logger.warn(LogCategory.AI, `[QueueExecutor] Failed to drain pending messages for ${followUpPayload.processId} — messages may be stranded: ${err instanceof Error ? err.message : String(err)}`);
                    }
                }
                // A Ralph final-check format-repair turn runs as a follow-up on
                // the checker's own conversation so its findings stay in context.
                // Ralph routing normally fires only on the new-process path, so
                // fire it here too — narrowly, for repair turns only, since any
                // other ralph-mode follow-up (e.g. a user reply) must not drive
                // the loop. The follow-up executor returns no text, so read the
                // assistant turn it just appended.
                if (opts.onRalphNext && isRalphFinalCheckRepairTurn(task.payload)) {
                    try {
                        const proc = await this.store.getProcess(followUpPayload.processId!);
                        // Follow-up execution persists failures without throwing. Never
                        // interpret an earlier checker response as a successful repair.
                        if (proc?.status !== 'completed' || opts.cancelledTasks.has(task.id)) {
                            return { success: false, error: new Error(proc?.error ?? 'Ralph final-check repair did not complete'), durationMs: duration };
                        }
                        const lastAssistant = [...(proc?.conversationTurns ?? [])]
                            .reverse()
                            .find(turn => turn.role === 'assistant');
                        await opts.onRalphNext(followUpPayload.processId!, task, lastAssistant?.content ?? '');
                    } catch (err) {
                        logger.debug(LogCategory.AI, `[QueueExecutor] Failed to route Ralph final-check repair turn for ${followUpPayload.processId}: ${err instanceof Error ? err.message : String(err)}`);
                    }
                }
                // Notify cron executor that a cron-originated tick has finished successfully
                await notifyCronTickComplete(opts, ctx, true, logger);
                // Notify trigger manager that a trigger-originated action has finished successfully
                await notifyTriggerActionComplete(opts, ctx, true, logger);
                return { success: true, durationMs: duration };
            } catch (error) {
                const errorMsg = error instanceof Error ? error.message : String(error);
                const duration = Date.now() - startTime;
                logger.debug(LogCategory.AI, `[QueueExecutor] Follow-up task ${task.id} failed in ${duration}ms: ${errorMsg}`);
                // Notify cron executor that a cron-originated tick has failed
                await notifyCronTickComplete(opts, ctx, false, logger);
                // Notify trigger manager that a trigger-originated action has failed
                await notifyTriggerActionComplete(opts, ctx, false, logger);
                return { success: false, error: error instanceof Error ? error : new Error(errorMsg), durationMs: duration };
            } finally {
                if (ctx?.sentinelPrOutcomeReview === true && ctx.sentinelPrOutcomeStopped === true) {
                    await this.store.updateProcess(followUpPayload.processId!, { status: 'cancelled' });
                }
                cleanupChatAttachmentTempDir(imageTempDir, followUpPayload.attachments, followUpPayload.images);
            }
        }

        // New task: create a process entry
        const processId = toQueueProcessId(task.id);
        const botControl = task.botControl === undefined ? undefined : validateBotControlMetadata(task.botControl);
        if (botControl && (!isChatPayload(task.payload) || !task.repoId
            || task.payload.workspaceId !== task.repoId)) {
            throw new Error('Bot-controlled task requires a matching chat workspace');
        }
        const rawPrompt = applySkillContent(extractPrompt(task), task);
        const payload = task.payload as any;
        // Style selected for this brand-new conversation. `undefined` means the
        // feature is off or this task type is out of scope, in which case no
        // block is injected and no style is recorded.
        const taskChatStyle = task.type === 'chat' ? this.resolveNewChatStyle(task.payload) : undefined;
        const styleBlock = buildChatStyleBlock(taskChatStyle);
        const injectChatStyle = styleBlock !== undefined;
        const prompt = injectChatStyle ? prependChatStyleBlock(rawPrompt, taskChatStyle) : rawPrompt;
        // pr-classification tasks always run read-only ask mode (see
        // ClassificationExecutor). Record it explicitly so UI surfaces don't
        // fall back to labelling a mode-less classification process 'autopilot'.
        const normalizedPayloadMode = isChatPayload(task.payload)
            ? normalizeChatMode(payload?.mode)
            : isPrClassificationPayload(task.payload)
                ? 'ask'
                : undefined;
        const selectedSkills = isChatPayload(task.payload)
            ? (task.payload as ChatPayload).context?.skills
            : isPrClassificationPayload(task.payload)
                ? (task.payload as unknown as PrClassificationPayload).skills
                : undefined;
        // The style block stays the outermost prefix of the stored user message
        // so the chat bubble opens with it (AC-05), even when a skills directive
        // is also present.
        const composeDisplay = (inner: string): string => injectChatStyle
            ? prependChatStyleBlock(prependSelectedSkillsDirective(inner, selectedSkills), taskChatStyle)
            : prependSelectedSkillsDirective(inner, selectedSkills);
        const displayPrompt = composeDisplay(rawPrompt);
        // The mode directive is part of the message the model receives, so the
        // transcript shows it too. It goes innermost — AC-05 keeps the style
        // block as the outermost prefix — and stays out of `promptPreview` /
        // `fullPrompt`, which record what the user asked. `undefined` for the
        // executors that send no directive; see `resolveFirstTurnDirectiveMode`.
        const firstTurnDirectiveMode = resolveFirstTurnDirectiveMode(task);
        const displayTurnContent = composeDisplay(prependChatModeDirective(
            rawPrompt,
            firstTurnDirectiveMode ? buildChatModeDisplayBlock({ mode: firstTurnDirectiveMode }) : undefined,
        ));
        const workingDirectory = opts.getWorkingDirectoryFn(task);
        const taskProvider = await resolveExecutionProvider(task, opts, this.provider);
        applyEffortTierForProvider(task, taskProvider, opts);
        const providerModel = resolveModelForProvider(taskProvider, task.config.model);
        if (providerModel.coerced) {
            if (isChatPayload(task.payload) && isAutoProviderRoutingRequested(task.payload.context)) {
                throw new Error(`Model '${providerModel.requestedModel}' is not compatible with Auto-selected provider '${taskProvider}'.`);
            }
            logger.warn(
                LogCategory.AI,
                `[QueueExecutor] Dropping model '${providerModel.requestedModel}' for task ${task.id} because provider '${taskProvider}' does not support it; using provider default.`,
            );
        }
        const processModel = providerModel.model;
        if (isDreamRunPayload(task.payload)) {
            task.payload.provider = taskProvider;
            if (processModel !== undefined) task.payload.model = processModel;
            if (typeof task.config.reasoningEffort === 'string') task.payload.reasoningEffort = task.config.reasoningEffort;
            if (typeof task.config.timeoutMs === 'number') task.payload.timeoutMs = task.config.timeoutMs;
        }
        const seededTokenLimit = processModel !== undefined
            ? modelMetadataStore.getContextWindow(processModel)
            : undefined;

        // Per-chat "after tier": the effort tier this conversation was launched
        // with, carried on the task config by resolveEffortTierConfig (the
        // original `effortTier` is consumed at enqueue). Seed it onto the process
        // record so the follow-up after-tier selector can read it back per
        // conversation instead of from a workspace-global localStorage key.
        const rawAfterEffortTier = (task.config as { afterEffortTier?: unknown }).afterEffortTier;
        const afterEffortTier = typeof rawAfterEffortTier === 'string' ? rawAfterEffortTier : undefined;
        // A chat launched with an exact model + effort (instead of a tier) keeps that
        // pick for its follow-ups via `metadata.afterCustomModelEffort`.
        const afterCustomModelEffort = (task.config as { customModelEffort?: unknown }).customModelEffort === true && processModel
            ? { model: processModel, reasoningEffort: task.config.reasoningEffort ?? null }
            : undefined;

        // Spawn link (AC-01): a conversation started via the `send_to_conversation`
        // tool carries its originating chat's processId in
        // `payload.context.spawnedFromProcessId`. Persist it on the TOP-LEVEL
        // `parentProcessId` (not metadata) so the parent_process_id column is
        // populated for ProcessFilter.parentProcessId queries and cascade-delete.
        const spawnedFromProcessId = isChatPayload(task.payload)
            ? task.payload.context?.spawnedFromProcessId
            : undefined;

        const process: AIProcess = {
            id: processId,
            type: task.type,
            promptPreview: displayPrompt.length > 80 ? displayPrompt.substring(0, 77) + '...' : displayPrompt,
            fullPrompt: displayPrompt,
            status: 'running',
            startTime: new Date(),
            workingDirectory,
            tokenLimit: seededTokenLimit,
            ...(isChatPayload(task.payload) && task.payload.customTitle
                ? { customTitle: task.payload.customTitle }
                : {}),
            ...(spawnedFromProcessId ? { parentProcessId: spawnedFromProcessId } : {}),
            metadata: {
                type: task.type,
                ...this.runtime.getSentinelRefrains?.()?.metadataForTask(task),
                queueTaskId: task.id,
                ...(botControl ? { botControl } : {}),
                priority: task.priority,
                model: processModel,
                reasoningEffort: task.config.reasoningEffort,
                afterEffortTier,
                ...(afterCustomModelEffort ? { afterCustomModelEffort } : {}),
                mode: normalizedPayloadMode,
                ...(isChatPayload(task.payload) && task.payload.context?.browserMode === true ? { browserMode: true } : {}),
                workspaceId: payload?.workspaceId || task.repoId,
                // Use per-task provider from payload when available; fall back to
                // the server-level default (this.provider) set at startup.
                provider: taskProvider,
                workflowName: isRunWorkflowPayload(task.payload)
                    ? path.basename(task.payload.workflowPath)
                    : undefined,
                planFilePath: isChatPayload(task.payload)
                    ? asPlanFilePath(task.payload.context?.files?.[0])
                    : undefined,
                workItemId: payload?.workItemId,
                sessionCategory: payload?.sessionCategory,
                restartedFrom: isChatPayload(task.payload) ? task.payload.restartedFrom : undefined,
                notePath: isChatPayload(task.payload) && hasNoteChatContext(task.payload)
                    ? task.payload.context?.noteChat?.notePath
                    : undefined,
                noteTitle: isChatPayload(task.payload) && hasNoteChatContext(task.payload)
                    ? task.payload.context?.noteChat?.noteTitle
                    : undefined,
                // Denormalized so `POST /api/processes/:id/note` can enforce the
                // scope's boundary without re-reading the queue payload: a
                // section-scoped chat may only be retargeted within its folder.
                noteChatScope: isChatPayload(task.payload) && hasNoteChatContext(task.payload)
                    ? task.payload.context?.noteChat?.scope
                    : undefined,
                forEach: serializeForEachMetadata(task.payload),
                mapReduce: serializeMapReduceMetadata(task.payload),
                ralph: serializeRalphMetadata(task.payload),
                taskGroup: serializeTaskGroupMetadata(task.payload),
                // Denormalized so the conversation keeps naming its own commit
                // after HEAD moves or the routing binding is archived.
                commitChat: serializeCommitChatMetadata(task.payload),
                // Denormalized for the same reason as `commitChat`: follow-up
                // turns must be able to tell they are inside a PR chat without
                // re-reading the queue payload.
                pullRequestChat: serializePullRequestChatMetadata(task.payload),
                dream: isDreamRunPayload(task.payload)
                    ? {
                        workspaceId: task.payload.workspaceId,
                        trigger: task.payload.trigger,
                        timeoutMs: task.config.timeoutMs,
                    }
                    : undefined,
                autoProviderRouting: isChatPayload(task.payload) || isDreamRunPayload(task.payload)
                    ? task.payload.context?.autoProviderRouting
                    : undefined,
                lensChat: isChatPayload(task.payload)
                    ? task.payload.context?.lensChat
                    : undefined,
                messagingOrigin: isChatPayload(task.payload) && isMessagingJobOrigin(task.payload.context?.messagingOrigin)
                    ? task.payload.context.messagingOrigin.desktopMirror
                        ? connectorMessagingOrigin(task.payload.context.messagingOrigin)
                        : task.payload.context.messagingOrigin
                    : undefined,
                // Recorded on every in-scope turn, including the turns that
                // inject nothing, so 'default' is a real state rather than a
                // gap. Later turns compare against this to decide whether the
                // user switched styles.
                chatStyle: taskChatStyle,
            },
        };

        await rehydrateImagesIfNeeded(payload);

        const payloadImages = Array.isArray(payload?.images)
            ? payload.images.filter((img: unknown) => typeof img === 'string')
            : undefined;
        const initialTurns: ConversationTurn[] = [
            {
                role: 'user',
                content: displayTurnContent,
                timestamp: process.startTime,
                turnIndex: 0,
                timeline: [],
                images: payloadImages?.length > 0 ? payloadImages : undefined,
                ...(payload?.relayRequestId ? { relayRequestId: payload.relayRequestId } : {}),
                ...(processModel !== undefined ? { model: processModel } : {}),
                ...(normalizedPayloadMode !== undefined ? { mode: normalizedPayloadMode } : {}),
            },
        ];

        // Cold resume: prepend historical turns before creating the process
        const resumedFrom = (task.payload as any)?.resumedFrom;
        if (resumedFrom && typeof resumedFrom === 'string') {
            try {
                const oldProcess = await this.store.getProcess(
                    resumedFrom,
                    (task.payload as any)?.workspaceId as string | undefined,
                );
                if (oldProcess?.conversationTurns?.length) {
                    const historicalTurns: ConversationTurn[] = oldProcess.conversationTurns.map((t, i) => ({
                        ...t,
                        historical: true,
                        turnIndex: i,
                    }));
                    const offset = historicalTurns.length;
                    process.conversationTurns = [
                        ...historicalTurns,
                        ...initialTurns.map((t, i) => ({ ...t, turnIndex: offset + i })),
                    ];
                } else {
                    process.conversationTurns = initialTurns;
                }
            } catch (err) {
                logger.warn(LogCategory.AI, `[QueueExecutor] Failed to load historical turns for cold resume from ${resumedFrom}: ${err instanceof Error ? err.message : String(err)}`);
                process.conversationTurns = initialTurns;
            }
        } else {
            process.conversationTurns = initialTurns;
        }

        const registered = await processOperationAdmission.runExclusive(processId, async () => {
            if (opts.cancelledTasks.has(task.id) || task.status === 'cancelled') return false;
            // A binding can release queued authority while prompt preparation is in flight.
            const currentControl = task.botControl === undefined ? undefined : validateBotControlMetadata(task.botControl);
            if (currentControl && (!isChatPayload(task.payload) || !task.repoId
                || task.payload.workspaceId !== task.repoId)) {
                throw new Error('Bot-controlled task requires a matching chat workspace');
            }
            if (process.metadata) {
                delete process.metadata.botControl;
                if (currentControl) process.metadata.botControl = currentControl;
            }
            try {
                await this.store.addProcess(process);
            } catch (err) {
                logger.warn(LogCategory.AI, `[QueueExecutor] Failed to register process ${processId} in store: ${err instanceof Error ? err.message : String(err)}`);
                if (botControl || currentControl) throw err;
            }
            task.processId = processId;
            return true;
        });
        if (!registered) return { success: false, error: new Error('Task cancelled'), durationMs: 0 };

        // Tracks whether the assistant conversation turn has been persisted
        // (either via the success path or the error/timeout recovery path).
        // The finally block uses this to decide whether a safety-net flush
        // is needed to finalize any orphaned streaming turn.
        let turnSaved = false;

        try {
            if (opts.cancelledTasks.has(task.id) || task.status === 'cancelled') throw new Error('Task cancelled');
            if (trackedContext?.sentinelTodoTracking) {
                const admission = this.runtime.getSentinelDependencyAdmission?.() ?? this.runtime.getSentinelTodos?.()?.dependencyActions;
                if (!admission) throw new Error('Tracked dependency admission is unavailable');
                await admission.guard(task, 'start');
            }
            if (getRefrainTaskContext(task)) await this.runtime.getSentinelRefrains?.()?.guard(task);
            const result = await opts.executeByTypeFn(task, prompt);
            if (taskChatStyle !== undefined
                && !(result && typeof result === 'object' && 'success' in result && result.success === false)) {
                await persistChatStyleOnUserTurn(
                    this.store, processId, taskChatStyle, styleBlock, process.conversationTurns?.at(-1)?.turnIndex);
            }
            const duration = Date.now() - startTime;
            logger.debug(LogCategory.AI, `[QueueExecutor] Task ${task.id} completed in ${duration}ms`);

            const sessionId = (result as any)?.sessionId;
            const effectiveModel = (result as any)?.effectiveModel as string | undefined;
            const responseText = (result as any)?.response ?? '';

            const finalTimeline = (result as any)?.timeline
                ?? mergeConsecutiveContentItems(this.getTimelineBuffer(processId) || []);

            try {
                const tokenUsage = (result as any)?.tokenUsage;
                let assistantTurnIndex = 0;
                const appendResult = await this.appendFinalConversationTurn(
                    processId,
                    (turnIndex) => {
                        assistantTurnIndex = turnIndex;
                        return {
                            role: 'assistant' as const,
                            content: responseText,
                            timestamp: new Date(),
                            turnIndex,
                            toolCalls: (result as any)?.toolCalls || undefined,
                            timeline: finalTimeline,
                            suggestions: (result as any)?.pendingSuggestions ?? this.getPendingSuggestions(processId),
                            ...(effectiveModel ? { model: effectiveModel } : {}),
                            ...(tokenUsage ? { tokenUsage } : {}),
                            // Attribution comes from the executor that just ran
                            // the turn, not from a re-read of the conversation
                            // binding, so a concurrent switch cannot relabel it.
                            ...turnProviderAttribution(
                                (result as any)?.provider,
                                (result as any)?.segmentId,
                            ),
                        };
                    },
                    {
                        filterStreaming: true,
                        additionalUpdates: (current) => {
                            if (TERMINAL_STATUSES.has(current.status)) return {};
                            const tokenLimit = tokenUsage?.tokenLimit ?? current.tokenLimit;
                            const currentTokens = tokenUsage?.currentTokens ?? current.currentTokens;
                            const systemTokens = tokenUsage?.systemTokens ?? current.systemTokens;
                            const toolDefinitionsTokens = tokenUsage?.toolDefinitionsTokens ?? current.toolDefinitionsTokens;
                            const conversationTokens = tokenUsage?.conversationTokens ?? current.conversationTokens;
                            const prevCumulative = current.cumulativeTokenUsage;
                            const cumulativeTokenUsage = tokenUsage ? {
                                inputTokens: (prevCumulative?.inputTokens ?? 0) + tokenUsage.inputTokens,
                                outputTokens: (prevCumulative?.outputTokens ?? 0) + tokenUsage.outputTokens,
                                cacheReadTokens: (prevCumulative?.cacheReadTokens ?? 0) + tokenUsage.cacheReadTokens,
                                cacheWriteTokens: (prevCumulative?.cacheWriteTokens ?? 0) + tokenUsage.cacheWriteTokens,
                                totalTokens: (prevCumulative?.totalTokens ?? 0) + tokenUsage.totalTokens,
                                turnCount: (prevCumulative?.turnCount ?? 0) + tokenUsage.turnCount,
                                cost: tokenUsage.cost !== undefined
                                    ? (prevCumulative?.cost ?? 0) + tokenUsage.cost
                                    : prevCumulative?.cost,
                                actualUsdCost: tokenUsage.actualUsdCost !== undefined
                                    ? (prevCumulative?.actualUsdCost ?? 0) + tokenUsage.actualUsdCost
                                    : prevCumulative?.actualUsdCost,
                                duration: tokenUsage.duration !== undefined
                                    ? (prevCumulative?.duration ?? 0) + tokenUsage.duration
                                    : prevCumulative?.duration,
                                tokenLimit: tokenUsage.tokenLimit ?? prevCumulative?.tokenLimit,
                                currentTokens: tokenUsage.currentTokens ?? prevCumulative?.currentTokens,
                                systemTokens: tokenUsage.systemTokens ?? prevCumulative?.systemTokens,
                                toolDefinitionsTokens: tokenUsage.toolDefinitionsTokens ?? prevCumulative?.toolDefinitionsTokens,
                                conversationTokens: tokenUsage.conversationTokens ?? prevCumulative?.conversationTokens,
                            } : prevCumulative;
                            // If cancellation was requested while executing, finalize as cancelled.
                            const wasCancelled = opts.cancelledTasks.has(task.id) || current.status === 'cancelling';
                            if (wasCancelled) {
                                const baseMetadata = {
                                    ...(current.metadata ?? {}),
                                    type: current.metadata?.type ?? task.type,
                                    model: effectiveModel,
                                };
                                const forEachMetadata = updateForEachGenerationMetadataFromAssistantTurn(
                                    baseMetadata,
                                    responseText,
                                    assistantTurnIndex,
                                ) ?? baseMetadata;
                                const metadata = updateMapReduceGenerationMetadataFromAssistantTurn(
                                    forEachMetadata,
                                    responseText,
                                    assistantTurnIndex,
                                ) ?? forEachMetadata;
                                const finalMetadata = updateDreamMetadataFromResult(metadata, result) ?? metadata;
                                return {
                                    status: 'cancelled' as const,
                                    endTime: new Date(),
                                    result: typeof result === 'string' ? result : JSON.stringify(result),
                                    ...(sessionId ? { sdkSessionId: sessionId } : {}),
                                    metadata: finalMetadata,
                                    ...(tokenLimit !== undefined ? { tokenLimit } : {}),
                                    ...(currentTokens !== undefined ? { currentTokens } : {}),
                                    ...(systemTokens !== undefined ? { systemTokens } : {}),
                                    ...(toolDefinitionsTokens !== undefined ? { toolDefinitionsTokens } : {}),
                                    ...(conversationTokens !== undefined ? { conversationTokens } : {}),
                                    ...(cumulativeTokenUsage ? { cumulativeTokenUsage } : {}),
                                };
                            }
                            const baseMetadata = {
                                ...(current.metadata ?? {}),
                                type: current.metadata?.type ?? task.type,
                                model: effectiveModel,
                            };
                            const forEachMetadata = updateForEachGenerationMetadataFromAssistantTurn(
                                baseMetadata,
                                responseText,
                                assistantTurnIndex,
                            ) ?? baseMetadata;
                            const metadata = updateMapReduceGenerationMetadataFromAssistantTurn(
                                forEachMetadata,
                                responseText,
                                assistantTurnIndex,
                            ) ?? forEachMetadata;
                            const finalMetadata = updateDreamMetadataFromResult(metadata, result) ?? metadata;
                            return {
                                status: 'completed' as const,
                                endTime: new Date(),
                                result: typeof result === 'string' ? result : JSON.stringify(result),
                                ...(sessionId ? { sdkSessionId: sessionId } : {}),
                                metadata: finalMetadata,
                                ...(tokenLimit !== undefined ? { tokenLimit } : {}),
                                ...(currentTokens !== undefined ? { currentTokens } : {}),
                                ...(systemTokens !== undefined ? { systemTokens } : {}),
                                ...(toolDefinitionsTokens !== undefined ? { toolDefinitionsTokens } : {}),
                                ...(conversationTokens !== undefined ? { conversationTokens } : {}),
                                ...(cumulativeTokenUsage ? { cumulativeTokenUsage } : {}),
                            };
                        },
                    },
                );

                turnSaved = true;

                const currentProc = await this.store.getProcess(
                    processId,
                    (task.payload as any)?.workspaceId as string | undefined,
                );

                if (tokenUsage) {
                    try {
                        const cumulativeTokenUsage = currentProc?.cumulativeTokenUsage;
                        this.store.emitProcessEvent(processId, {
                            type: 'token-usage',
                            turnIndex: appendResult?.turn.turnIndex,
                            tokenUsage,
                            ...(cumulativeTokenUsage ? { cumulativeTokenUsage } : {}),
                            ...(currentProc ? { conversationCostEstimate: buildLiveConversationCostEstimate(currentProc, appendResult?.allTurns) } : {}),
                            sessionTokenLimit: tokenUsage.tokenLimit,
                            sessionCurrentTokens: tokenUsage.currentTokens,
                            ...(tokenUsage.systemTokens          != null ? { sessionSystemTokens:     tokenUsage.systemTokens }          : {}),
                            ...(tokenUsage.toolDefinitionsTokens != null ? { sessionToolTokens:       tokenUsage.toolDefinitionsTokens } : {}),
                            ...(tokenUsage.conversationTokens    != null ? { sessionConversationTokens: tokenUsage.conversationTokens }  : {}),
                        });
                    } catch (err) {
                        logger.debug(LogCategory.AI, `[QueueExecutor] Failed to emit token usage event for ${processId}: ${err instanceof Error ? err.message : String(err)}`);
                    }
                }

                const combinedTurns = appendResult?.allTurns ?? process.conversationTurns ?? initialTurns;

                const finalStatus = currentProc?.status === 'cancelled' ? 'cancelled' : 'completed';
                if (!TERMINAL_STATUSES.has(currentProc?.status ?? '')) {
                    this.store.emitProcessComplete(processId, finalStatus, `${duration}ms`);
                }

                if (currentProc && this.dataDir) {
                    await reconcileRalphGoal(currentProc, { dataDir: this.dataDir, store: this.store });
                }

                if (finalStatus === 'completed' && opts.onResponseCompleted) {
                    await opts.onResponseCompleted(processId);
                }
                if (finalStatus === 'completed' && opts.onDrainPendingMessages) {
                    try {
                        await opts.onDrainPendingMessages(processId, task.id);
                    } catch (err) {
                        logger.warn(LogCategory.AI, `[QueueExecutor] Failed to drain pending messages for ${processId} — messages may be stranded: ${err instanceof Error ? err.message : String(err)}`);
                    }
                }

                // Trigger Ralph auto-loop for ralph-mode tasks
                if (finalStatus === 'completed' && opts.onRalphNext && isRalphMode(task.payload)) {
                    try {
                        await opts.onRalphNext(processId, task, responseText);
                    } catch (err) {
                        logger.debug(LogCategory.AI, `[QueueExecutor] Failed to trigger Ralph next iteration for ${processId}: ${err instanceof Error ? err.message : String(err)}`);
                    }
                }

                // Eagerly detect .plan.md in Ask planning conversations and set planFilePath.
                if (currentProc && (currentProc.metadata as any)?.mode === 'ask' && !(currentProc.metadata as any)?.planFilePath) {
                    const detected = scanTurnsForPlanFile(combinedTurns);
                    if (detected) {
                        try {
                            await this.store.updateProcess(processId, {
                                metadata: { ...currentProc.metadata, planFilePath: detected } as any,
                            });
                        } catch (err) {
                            logger.debug(LogCategory.AI, `[QueueExecutor] Failed to persist planFilePath for ${processId}: ${err instanceof Error ? err.message : String(err)}`);
                        }
                    }
                }

                if (isRunScriptPayload(task.payload as Record<string, unknown>)) {
                    // Deterministic title for script tasks — no AI call needed.
                    const scriptPayload = task.payload as Record<string, unknown>;
                    const titleText = task.displayName
                        ?? deriveScriptTitle((scriptPayload.script as string | undefined) ?? '');
                    void (async () => {
                        try {
                            const existing = await this.store.getProcess(processId);
                            if (!existing?.title) {
                                await this.store.updateProcess(processId, { title: titleText });
                            }
                        } catch (err) {
                            const errMsg = err instanceof Error ? err.message : String(err);
                            logger.warn(LogCategory.AI, `Script title persistence failed for ${processId}: ${errMsg}`);
                        }
                    })();
                } else {
                    setTimeout(() => this.onGenerateTitle(processId, combinedTurns), 0);
                }
            } catch (err) {
                logger.error(LogCategory.AI, `[QueueExecutor] Failed to persist conversation turn for ${processId} — turn may be lost: ${err instanceof Error ? err.message : String(err)}`);
            }

            return { success: true, result, durationMs: Date.now() - startTime };
        } catch (error) {
            const errorMsg = error instanceof Error ? error.message : String(error);
            const duration = Date.now() - startTime;
            logger.debug(LogCategory.AI, `[QueueExecutor] Task ${task.id} failed in ${duration}ms: ${errorMsg}`);

            try {
                const currentProcess = await this.store.getProcess(
                    processId,
                    (task.payload as any)?.workspaceId as string | undefined,
                );
                if (!TERMINAL_STATUSES.has(currentProcess?.status ?? '')) {
                    const wasCancelled = opts.cancelledTasks.has(task.id) || currentProcess?.status === 'cancelling';
                    const finalStatus = wasCancelled ? 'cancelled' : 'failed';

                    // Capture the accumulated streaming buffers BEFORE the
                    // finally block tears the session down. This is what
                    // turns a hard timeout (e.g. SDK idle timeout after an
                    // hour of streaming) from a silent data-loss event into
                    // a recoverable conversation turn.
                    const partialContent = this.getOutputBuffer(processId);
                    const timelineBuffer = this.getTimelineBuffer(processId);
                    const partialTimeline = timelineBuffer
                        ? mergeConsecutiveContentItems([...timelineBuffer])
                        : [];
                    const partialSuggestions = this.getPendingSuggestions(processId);

                    const hasPartial = partialContent.length > 0 || partialTimeline.length > 0;

                    if (hasPartial) {
                        try {
                            await this.appendFinalConversationTurn(
                                processId,
                                (turnIndex) => ({
                                    role: 'assistant' as const,
                                    content: partialContent || `Error: ${errorMsg}`,
                                    timestamp: new Date(),
                                    turnIndex,
                                    timeline: partialTimeline,
                                    interrupted: true,
                                    interruptionReason: errorMsg,
                                    ...(partialSuggestions ? { suggestions: partialSuggestions } : {}),
                                }),
                                {
                                    filterStreaming: true,
                                    additionalUpdates: {
                                        status: finalStatus,
                                        endTime: new Date(),
                                        ...(wasCancelled ? {} : { error: errorMsg }),
                                    },
                                },
                            );
                            turnSaved = true;
                        } catch (appendErr) {
                            logger.warn(
                                LogCategory.AI,
                                `[QueueExecutor] Failed to persist partial conversation turn for ${processId}: ${appendErr instanceof Error ? appendErr.message : String(appendErr)}`,
                            );
                            // Fall back to status-only update so the process
                            // doesn't remain stuck in 'running'.
                            await this.store.updateProcess(processId, {
                                status: finalStatus,
                                endTime: new Date(),
                                ...(wasCancelled ? {} : { error: errorMsg }),
                            });
                        }
                    } else {
                        await finalizeOrphanedProcess(this.store, processId, errorMsg, {
                            status: finalStatus,
                            workspaceId: (task.payload as any)?.workspaceId as string | undefined,
                        });
                    }
                    this.store.emitProcessComplete(processId, finalStatus, `${duration}ms`);
                }
            } catch (err) {
                logger.warn(LogCategory.AI, `[QueueExecutor] Failed to update failed process status for ${processId}: ${err instanceof Error ? err.message : String(err)}`);
            }

            return {
                success: false,
                error: error instanceof Error ? error : new Error(errorMsg),
                durationMs: Date.now() - startTime,
            };
        } finally {
            // Safety-net: if neither the success path nor the error-recovery
            // path persisted the assistant turn, finalize any orphaned
            // streaming turn so the UI doesn't show a perpetual "streaming"
            // indicator. flushConversationTurn writes streaming=false which
            // updates the existing streaming row in place (no duplicate).
            if (!turnSaved) {
                try {
                    await this.flushConversationTurn(processId, false);
                } catch {
                    // Non-fatal
                }
            }

            const buffer = this.getOutputBuffer(processId);
            this.cleanupSession(processId);
            this.store.unregisterFlushHandler?.(processId);
            await this.persistOutput(processId, buffer, (task.payload as any)?.workspaceId);

            // Backstop for the PR-chat binding: the dashboard only records a
            // chat's PR while someone has that chat open, so a background task
            // that opens a PR and is never opened would stay unbound. Runs on
            // every exit path — a chat that opened a PR and then crashed still
            // opened a PR. Self-swallowing; never fails the task.
            await bindDetectedPullRequestsForProcess(
                this.store,
                processId,
                (task.payload as any)?.workspaceId as string | undefined,
                this.dataDir,
            );
        }
    }
}

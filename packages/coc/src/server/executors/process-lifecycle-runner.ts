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

import { resolveRelaySender } from '../processes/relay-sender';
import * as path from 'path';
import { reconcileRalphGoal } from '../ralph/grilling-ops';
import type {
    AIProcess,
    ConversationTurn,
    ProcessStore,
    QueuedTask,
    TaskAmendment,
    TaskExecutionResult,
    TurnSource,
} from '@plusplusoneplusplus/forge';
import {
    asPlanFilePath,
    finishedTurnTokenUpdates,
    forgeQueueTaskTimeout,
    followUpFailureError,
    isTerminalProcessStatus,
    processResultText,
    scanTurnsForPlanFile,
    settledTurnStatus,
    updateDreamMetadataFromResult,
} from '@plusplusoneplusplus/coc-native';
import type {
    Attachment,
    StoredEffortTiersMap,
} from '../../agents';
import {
    getLogger,
    LogCategory,
} from '@plusplusoneplusplus/coc-core';
import {
    isEffortTierKey,
    mergeEffortTiersWithDefaults,
    modelMetadataStore,
    resolveModelForProvider,
} from '../../agents';
import {
    applyTaskAmendment,
    mergeConsecutiveContentItems,
    toQueueProcessId,
    USER_STOP_INTERRUPTION_REASON,
    getProcessInfo,
} from '@plusplusoneplusplus/forge';
import { DEFAULT_CHAT_STYLE, isChatStyle, type ChatStyle } from '@plusplusoneplusplus/coc-native';
import {
    isChatStyleEligiblePayload,
    buildChatStyleBlock,
    recordChatStyle,
    prependChatStyleBlock,
} from './chat-style-prompt';
import {
    buildChatModeDisplayBlock,
    extractPrompt,
    prependChatModeDirective,
    prependSelectedSkillsDirective,
    resolveFirstTurnDirectiveMode,
} from '@plusplusoneplusplus/coc-native';
import type { AutoProviderResolutionResult } from '@plusplusoneplusplus/coc-shared/coc';
import type { ChatPayload, ChatProvider } from '../tasks/task-types';
import { availableEffortTier } from '../tasks/available-effort-tier';
import { isAutoProviderRoutingRequested } from '../tasks/auto-provider-routing';
import { rehydrateImagesIfNeeded } from './image-store';
import { cleanupChatAttachmentTempDir } from './chat-image-policy';
import { buildLiveConversationCostEstimate } from '../processes/process-metadata-read-model';
import { finalizeOrphanedProcess } from '../processes/finalize-orphaned-turn';
import { clearStaleRestartError } from '../processes/restart-intent';
import { turnProviderAttribution } from '../processes/active-provider-session';
import { bindDetectedSandboxPullRequests, recordDetectedSandboxPullRequests } from '../sandboxes/sandbox-pr-record';
import { bindDetectedPullRequestTargetsForProcess } from '../processes/bind-detected-pull-requests';
import { autoArmPrRepairs, isProjectThreadWorkspace } from '../triggers/pr-auto-repair';
import { isOrchestratorProcess } from './orchestrator-profile';
import type { FollowUpTurnOptions } from './follow-up-executor';
import { serverTurns, ServerTurnResult } from './server-turns';
import {
    isChatFollowUp,
    isChatPayload,
    isDreamRunPayload,
    isRunScriptPayload,
    hasNoteChatContext,
    isRalphMode,
    isRalphFinalCheckRepairTurn,
    normalizeChatMode,
    resolveChatProvider,
    serializeCommitChatMetadata,
    serializePullRequestChatMetadata,
    serializeRalphMetadata,
    serializeTaskGroupMetadata,
} from '../tasks/task-types';
import { deriveScriptTitle } from '@plusplusoneplusplus/coc-native';
import { buildPromptPreview } from '@plusplusoneplusplus/coc-native';
import { BaseExecutor } from './base-executor';
import { EMPTY_EXECUTOR_RUNTIME } from './executor-runtime-contracts';
import type { LifecycleRuntime } from './executor-runtime-contracts';
import { validateBotControlMetadata } from '../messaging/bot-control-metadata';
import { processOperationAdmission } from '../processes/process-operation-admission';
import { readAutomationTurnSource } from '../processes/automation-turn-source';
import { isMessagingJobOrigin, storeOwner } from '@plusplusoneplusplus/coc-native';
import { connectorMessagingOrigin } from '../messaging/job-notices';
import { readOrchestratorAutoCompactTokens } from '../processes/auto-compact';

// ============================================================================
// Constants
// ============================================================================

// ============================================================================
// Types
// ============================================================================

export interface LifecycleRunnerOptions {
    /** Record on the queue's task what this run learned about it; omitted when no queue holds the task. */
    amendTask?: (task: QueuedTask, amendment: TaskAmendment) => void;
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
    /** Dispatch execution by task type (chat/script). */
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
     * failure). The bridge uses this to invoke `TriggerWatches.onActionComplete()`
     * so the trigger's in-flight suppression guard clears and the next failing
     * transition can fire again.
     *
     * Only invoked when the follow-up's payload context identifies a trigger
     * (`context.source === 'trigger'` and `typeof context.triggerId === 'string'`).
     */
    onTriggerActionComplete?: (triggerId: string, success: boolean, deliveryId?: string) => Promise<void> | void;
}

/**
 * coc-server does what follows a turn it ran (`rust/server/src/turn_after.rs`):
 * the automatic compaction, the messages that waited, the plan file and the
 * cron or watch that sent the message, the chat's title, and binding the pull
 * requests the chat opened.
 */
function afterTurnInServer(taskId: string): boolean {
    return storeOwner('turn_after') === 'server' && serverTurns().hasRun(taskId);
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

function amendTask(opts: LifecycleRunnerOptions, task: QueuedTask, amendment: TaskAmendment): void {
    (opts.amendTask ?? applyTaskAmendment)(task, amendment);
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

    const autoProviderRouting: AutoProviderRoutingMetadata = {
        requested: true,
        selectedByAuto: resolution.selectedByAuto,
        provider: resolution.provider,
        fallbackUsed: resolution.fallbackUsed,
        warnings: resolution.warnings,
        decisions: resolution.decisions,
        ...(resolution.fallback ? { fallback: resolution.fallback } : {}),
    };
    amendTask(opts, task, {
        payload: { provider: resolution.provider, context: { ...(payload.context ?? {}), autoProviderRouting } },
    });

    return resolution.provider;
}

/** The tier an Auto chat runs at when it was sent without one. */
const AUTO_DEFAULT_EFFORT_TIER = 'medium';

/**
 * Resolves the launched effort tier into a model + reasoning effort now that the
 * real provider is known. Auto tasks reach execution with no model seeded (see
 * `resolveEffortTierConfig`), so this is where their tier finally lands. Tasks
 * that already carry a model — every non-Auto task, plus dream-runs and anyone
 * who named a model explicitly — are left exactly as they are.
 */
async function applyEffortTierForProvider(task: QueuedTask, provider: ChatProvider, opts: LifecycleRunnerOptions): Promise<void> {
    if (typeof task.config.model === 'string' && task.config.model.length > 0) return;
    let rawTier = (task.config as { afterEffortTier?: unknown }).afterEffortTier;
    // An Auto chat sent without a tier would otherwise run on the CLI's own
    // default model, which the account may not have (Copilot's failed every
    // such chat at once). Give it the middle tier of the provider Auto chose,
    // when that tier has a model the account can use.
    const implicit = rawTier === undefined && isChatPayload(task.payload) && isAutoProviderRoutingRequested(task.payload.context);
    if (implicit) rawTier = AUTO_DEFAULT_EFFORT_TIER;
    if (!isEffortTierKey(rawTier)) return;

    const tiers = mergeEffortTiersWithDefaults(provider, opts.getEffortTiersForProvider?.(provider));
    const configured = tiers[rawTier];
    if (!configured) return;
    let tier: Awaited<ReturnType<typeof availableEffortTier>>;
    try {
        tier = await availableEffortTier(provider, rawTier, configured, task.config.reasoningEffort);
    } catch (err) {
        if (implicit) return;
        throw err;
    }

    const config: TaskAmendment['config'] = { model: tier.model };
    if (typeof task.config.reasoningEffort !== 'string' || task.config.reasoningEffort.length === 0) {
        // Tier efforts are free-form strings in stored config, and the enqueue path
        // assigns them just as loosely; cast rather than narrow so an Auto task ends
        // up with the same config an explicit-provider task would have gotten.
        config.reasoningEffort = (tier.reasoningEffort ?? undefined) as typeof config.reasoningEffort;
    }
    amendTask(opts, task, { config });
}

// ============================================================================
// ProcessLifecycleRunner
// ============================================================================

export class ProcessLifecycleRunner extends BaseExecutor {
    private readonly onGenerateTitle: (processId: string, turns: ConversationTurn[]) => void;
    /** Active AI provider recorded on new processes for attribution. */
    private readonly provider: 'copilot' | 'codex' | 'claude' | 'freehand';
    /** Late-bound capabilities this runner needs, such as the server-wide default chat style. */
    private readonly runtime: LifecycleRuntime;

    constructor(
        store: ProcessStore,
        dataDir: string | undefined,
        onGenerateTitle: (processId: string, turns: ConversationTurn[]) => void,
        provider?: 'copilot' | 'codex' | 'claude' | 'freehand',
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
     * Returns `undefined` when the task is not one of the four in-scope chat
     * executors: nothing is injected and `metadata.chatStyle` is left unwritten. Re-validated here because a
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
        if (!isChatStyleEligiblePayload(payload)) {
            return undefined;
        }
        const requested = (payload as ChatPayload | undefined)?.chatStyle;
        return isChatStyle(requested)
            ? requested
            : (this.runtime.getDefaultChatStyle?.() ?? DEFAULT_CHAT_STYLE);
    }

    /**
     * Have coc-server bind the pull requests a chat opened, and watch those of
     * a project thread. False when it does not own the watches.
     */
    private async lookForPullRequestsInFront(processId: string): Promise<boolean> {
        const triggerInfra = this.runtime.getTriggerInfra?.();
        if (!triggerInfra?.frontWatches) {return false;}
        await triggerInfra.frontWatches.turnEnded(processId, triggerInfra.autoRepairProjectThreads?.() ?? true);
        return true;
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
                amendTask(opts, task, { processId: payload.processId });
                try {
                    // The message never reached the agent, so the chat is
                    // stopped, not done: `completed` would report a reply that
                    // was never given.
                    const current = await getProcessInfo(this.store, payload.processId!);
                    // A force-failed task keeps the chat's 'failed'.
                    if (task.status !== 'failed' && current?.status !== 'cancelling' && current?.status !== 'cancelled') {
                        await this.store.updateProcess(payload.processId!, { status: 'cancelled', endTime: new Date() });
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
        if (isChatFollowUp(task.payload)) {
            const followUpPayload = task.payload as unknown as ChatPayload;
            amendTask(opts, task, { processId: followUpPayload.processId });
            const imageTempDir = followUpPayload.imageTempDir;
            amendTask(opts, task, { payload: await rehydrateImagesIfNeeded(task.payload) });
            // Extract turnSource from payload context for cron/wakeup/trigger-triggered follow-ups
            const ctx = followUpPayload.context as Record<string, unknown> | undefined;
            const turnSource = readAutomationTurnSource(ctx);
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
                            amendTask(opts, task, { payload: { historyCutoffTurnIndex: existingUserTurn.turnIndex } });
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
                            amendTask(opts, task, { payload: { historyCutoffTurnIndex: appended.turn.turnIndex } });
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
                        },
                    );
                }
                const duration = Date.now() - startTime;
                logger.debug(LogCategory.AI, `[QueueExecutor] Follow-up task ${task.id} completed in ${duration}ms`);
                // Follow-up execution persists failures without throwing; only a
                // completed response is eligible for the post-response hook.
                // Header only: reconcileRalphGoal reads the turns itself, and only for Ralph grilling chats.
                // coc-server keeps the goal of a turn that it ran.
                const followUpProcess = await getProcessInfo(this.store, followUpPayload.processId!);
                // Snapshot before hooks/draining can advance this chat to another request.
                const followUpFailure = followUpFailureError(followUpProcess);
                if (followUpProcess && this.dataDir && !serverTurns().hasRun(task.id)) await reconcileRalphGoal(followUpProcess, { dataDir: this.dataDir, store: this.store });
                const afterHere = afterTurnInServer(task.id);
                const responded = !afterHere && !!opts.onResponseCompleted && !opts.cancelledTasks.has(task.id)
                    && followUpProcess?.status === 'completed';
                if (responded) await opts.onResponseCompleted!(followUpPayload.processId!);
                // Drain pending messages after the response boundary
                if (opts.onDrainPendingMessages && !afterHere) {
                    try {
                        await opts.onDrainPendingMessages(followUpPayload.processId!, task.id);
                    } catch (err) {
                        logger.warn(LogCategory.AI, `[QueueExecutor] Failed to drain pending messages for ${followUpPayload.processId} — messages may be stranded: ${err instanceof Error ? err.message : String(err)}`);
                    }
                }
                if (followUpFailure) throw followUpFailure;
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
                if (!afterHere) {
                    // Notify cron executor that a cron-originated tick has finished successfully
                    await notifyCronTickComplete(opts, ctx, true, logger);
                    // Notify trigger manager that a trigger-originated action has finished successfully
                    await notifyTriggerActionComplete(opts, ctx, true, logger);
                }
                return { success: true, durationMs: duration };
            } catch (error) {
                const errorMsg = error instanceof Error ? error.message : String(error);
                const duration = Date.now() - startTime;
                logger.debug(LogCategory.AI, `[QueueExecutor] Follow-up task ${task.id} failed in ${duration}ms: ${errorMsg}`);
                if (!afterTurnInServer(task.id)) {
                    // Notify cron executor that a cron-originated tick has failed
                    await notifyCronTickComplete(opts, ctx, false, logger);
                    // Notify trigger manager that a trigger-originated action has failed
                    await notifyTriggerActionComplete(opts, ctx, false, logger);
                }
                return { success: false, error: error instanceof Error ? error : new Error(errorMsg), durationMs: duration };
            } finally {
                cleanupChatAttachmentTempDir(imageTempDir, followUpPayload.attachments, followUpPayload.images);
                if (!afterTurnInServer(task.id)) await this.lookForPullRequestsInFront(followUpPayload.processId!);
            }
        }

        // New task: create a process entry
        const processId = toQueueProcessId(task.id);
        const botControl = task.botControl === undefined ? undefined : validateBotControlMetadata(task.botControl);
        if (botControl && (!isChatPayload(task.payload) || !task.repoId
            || task.payload.workspaceId !== task.repoId)) {
            throw new Error('Bot-controlled task requires a matching chat workspace');
        }
        const rawPrompt = extractPrompt(task);
        const payload = task.payload as any;
        // Style selected for this brand-new conversation. `undefined` means the
        // feature is off or this task type is out of scope, in which case no
        // block is injected and no style is recorded.
        const taskChatStyle = task.type === 'chat' ? this.resolveNewChatStyle(task.payload) : undefined;
        const styleBlock = buildChatStyleBlock(taskChatStyle);
        const injectChatStyle = styleBlock !== undefined;
        const prompt = injectChatStyle ? prependChatStyleBlock(rawPrompt, taskChatStyle) : rawPrompt;
        const normalizedPayloadMode = isChatPayload(task.payload)
            ? normalizeChatMode(payload?.mode)
            : undefined;
        const selectedSkills = isChatPayload(task.payload)
            ? (task.payload as ChatPayload).context?.skills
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
        await applyEffortTierForProvider(task, taskProvider, opts);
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
            const { reasoningEffort, timeoutMs } = task.config;
            amendTask(opts, task, { payload: {
                provider: taskProvider,
                ...(processModel !== undefined ? { model: processModel } : {}),
                ...(typeof reasoningEffort === 'string' ? { reasoningEffort } : {}),
                ...(typeof timeoutMs === 'number' ? { timeoutMs } : {}),
            } });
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

        // Spawn link (AC-01): a conversation started via the `send_message`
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
            // The preview feeds title fallbacks, so it holds only the user's own
            // text; `fullPrompt` keeps the style block for the transcript chips.
            promptPreview: buildPromptPreview(displayPrompt),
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
                queueTaskId: task.id,
                ...(botControl ? { botControl } : {}),
                priority: task.priority,
                model: processModel,
                reasoningEffort: task.config.reasoningEffort,
                afterEffortTier,
                ...(afterCustomModelEffort ? { afterCustomModelEffort } : {}),
                mode: normalizedPayloadMode,
                ...(isChatPayload(task.payload) && task.payload.context?.autoCompact
                    ? { autoCompact: task.payload.context.autoCompact }
                    // A new project chat starts with the orchestrator auto-compact default.
                    : isChatPayload(task.payload) && task.payload.context?.orchestrator === true && normalizedPayloadMode === 'ask'
                        ? { autoCompact: { enabled: true, thresholdTokens: readOrchestratorAutoCompactTokens(this.dataDir), updatedAt: new Date().toISOString() } }
                        : {}),
                ...(isChatPayload(task.payload) && task.payload.context?.browserMode === true ? { browserMode: true } : {}),
                ...(isChatPayload(task.payload) && task.payload.context?.orchestrator === true && normalizedPayloadMode === 'ask'
                    ? { orchestrator: true } : {}),
                workspaceId: payload?.workspaceId || task.repoId,
                // Use per-task provider from payload when available; fall back to
                // the server-level default (this.provider) set at startup.
                provider: taskProvider,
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
                timeZone: isChatPayload(task.payload) ? task.payload.timeZone : undefined,
            },
        };

        amendTask(opts, task, { payload: await rehydrateImagesIfNeeded(payload) });

        const payloadImages = Array.isArray(payload?.images)
            ? payload.images.filter((img: unknown) => typeof img === 'string')
            : undefined;
        // A chat another chat started with `send_message` shows its first
        // message as "From <that chat>" rather than as typed by the user.
        const relayFrom = spawnedFromProcessId
            ? await resolveRelaySender(this.store, spawnedFromProcessId)
            : isChatPayload(task.payload) && task.payload.context?.relayFrom?.source === 'chat'
                ? task.payload.context.relayFrom
                : undefined;
        const initialTurns: ConversationTurn[] = [
            {
                role: 'user',
                // A message from another chat shows only what that chat wrote: the
                // style, skills and mode blocks still go to the model, not the transcript.
                content: relayFrom ? rawPrompt : displayTurnContent,
                timestamp: process.startTime,
                turnIndex: 0,
                timeline: [],
                images: payloadImages?.length > 0 ? payloadImages : undefined,
                ...(payload?.relayRequestId ? { relayRequestId: payload.relayRequestId } : {}),
                ...(relayFrom ? { turnSource: relayFrom } : {}),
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
            const earlier = await getProcessInfo(this.store, processId);
            try {
                // A retry, or a run a restart cut off, goes on in its own chat.
                if (earlier?.metadata?.queueTaskId === task.id && earlier.metadata.initialTurnPending === true) {
                    // Finish the admitted record without losing early messages or settings.
                    const { conversationTurns = [], ...fields } = process;
                    const updates: Partial<AIProcess> = {
                        ...fields,
                        startTime: earlier.startTime,
                        customTitle: earlier.customTitle,
                        metadata: {
                            ...process.metadata,
                            ...earlier.metadata,
                            initialTurnPending: undefined,
                            botControl: currentControl,
                            provider: taskProvider,
                            model: processModel,
                            reasoningEffort: task.config.reasoningEffort,
                            afterEffortTier,
                            ...(afterCustomModelEffort ? { afterCustomModelEffort } : {}),
                        },
                    };
                    // A restart may have interrupted a cold resume while copying its history.
                    const next = (await this.store.getProcess(processId))?.conversationTurns?.length ?? 0;
                    for (const [index, turn] of conversationTurns.entries()) {
                        if (index < next) continue;
                        const appended = await this.store.appendConversationTurn(processId, turnIndex => ({ ...turn, turnIndex }), {
                            ...(index === conversationTurns.length - 1 ? { additionalUpdates: updates } : {}),
                        });
                        if (!appended) throw new Error('The admitted chat is unavailable');
                    }
                } else if (earlier?.metadata?.queueTaskId === task.id) {
                    await this.store.updateProcess(processId, { status: 'running', error: undefined, endTime: undefined });
                } else {
                    await this.store.addProcess(process);
                }
            } catch (err) {
                logger.warn(LogCategory.AI, `[QueueExecutor] Failed to register process ${processId} in store: ${err instanceof Error ? err.message : String(err)}`);
                if (botControl || currentControl || earlier?.metadata?.initialTurnPending === true) throw err;
            }
            amendTask(opts, task, { processId });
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
            const result = await opts.executeByTypeFn(task, prompt);
            const written = result instanceof ServerTurnResult;
            if (taskChatStyle !== undefined && !written
                && !(result && typeof result === 'object' && 'success' in result && result.success === false)) {
                await recordChatStyle(
                    this.store, processId, taskChatStyle, styleBlock, process.conversationTurns?.at(-1)?.turnIndex);
            }
            const duration = Date.now() - startTime;
            logger.debug(LogCategory.AI, `[QueueExecutor] Task ${task.id} completed in ${duration}ms`);

            const sessionId = (result as any)?.sessionId;
            const effectiveModel = (result as any)?.effectiveModel as string | undefined;
            const responseText = (result as any)?.response ?? '';

            const finalTimeline = (result as any)?.timeline
                ?? mergeConsecutiveContentItems(this.getTimelineBuffer(processId) || []);

            // A reply the user stopped is kept with a "Stopped" marker.
            const processStatus = (await getProcessInfo(this.store, processId))?.status;
            const userStopped = opts.cancelledTasks.has(task.id)
                || processStatus === 'cancelling' || processStatus === 'cancelled';
            const scriptFailure = isRunScriptPayload(task.payload as Record<string, unknown>)
                && result && typeof result === 'object' && 'success' in result && result.success === false
                ? result as import('./shell-executor').ShellExecutionResult
                : undefined;
            const scriptError = scriptFailure
                ? scriptFailure.timedOut
                    ? `Timed out after ${(forgeQueueTaskTimeout(task.config.timeoutMs) ?? scriptFailure.durationMs) / 1000} s`
                    : scriptFailure.result.exitCode === null
                        ? 'Script terminated'
                        : `Exit code ${scriptFailure.result.exitCode}`
                : undefined;

            try {
                const tokenUsage = (result as any)?.tokenUsage;
                const appendResult = written ? undefined : await this.appendFinalConversationTurn(
                    processId,
                    (turnIndex) => {
                        return {
                            role: 'assistant' as const,
                            content: responseText,
                            ...(userStopped ? { interrupted: true, interruptionReason: USER_STOP_INTERRUPTION_REASON } : {}),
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
                            // A stop requested while executing finalizes as cancelled.
                            const status = scriptError
                                ? settledTurnStatus('failure', current.status, opts.cancelledTasks.has(task.id))
                                : settledTurnStatus('success', current.status, opts.cancelledTasks.has(task.id));
                            if (!status) return {};
                            const tokenUpdates = finishedTurnTokenUpdates(current, tokenUsage);
                            const baseMetadata = {
                                ...(current.metadata ?? {}),
                                type: current.metadata?.type ?? task.type,
                                // A turn that reports no model keeps the chat's known one.
                                model: effectiveModel ?? current.metadata?.model,
                            };
                            const finalMetadata = updateDreamMetadataFromResult(baseMetadata, result) ?? baseMetadata;
                            return {
                                status,
                                endTime: new Date(),
                                ...(status === 'failed' && scriptError ? { error: scriptError } : {}),
                                ...(status === 'completed' ? clearStaleRestartError(current.error) : {}),
                                result: processResultText(result),
                                ...(sessionId ? { sdkSessionId: sessionId } : {}),
                                metadata: finalMetadata,
                                ...tokenUpdates,
                            };
                        },
                    },
                );

                turnSaved = true;

                const currentProc = await getProcessInfo(
                    this.store,
                    processId,
                    (task.payload as any)?.workspaceId as string | undefined,
                );

                const replyTurns = (tokenUsage || !afterTurnInServer(task.id))
                    ? (await this.store.getProcess(processId))?.conversationTurns
                    : undefined;

                if (tokenUsage) {
                    try {
                        const cumulativeTokenUsage = currentProc?.cumulativeTokenUsage;
                        this.store.emitProcessEvent(processId, {
                            type: 'token-usage',
                            turnIndex: appendResult?.turn.turnIndex,
                            tokenUsage,
                            ...(cumulativeTokenUsage ? { cumulativeTokenUsage } : {}),
                            ...(currentProc ? { conversationCostEstimate: buildLiveConversationCostEstimate(currentProc, replyTurns) } : {}),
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

                const combinedTurns = replyTurns ?? process.conversationTurns ?? initialTurns;

                // Failed already: the task was force-failed while it ran.
                const finalStatus = currentProc?.status === 'cancelled' || currentProc?.status === 'failed' ? currentProc.status : 'completed';
                if (!isTerminalProcessStatus(currentProc?.status)) {
                    this.store.emitProcessComplete(processId, finalStatus, `${duration}ms`);
                }

                if (currentProc && this.dataDir && !written) {
                    await reconcileRalphGoal(currentProc, { dataDir: this.dataDir, store: this.store });
                }

                const afterHere = written && afterTurnInServer(task.id);
                if (finalStatus === 'completed' && opts.onResponseCompleted && !afterHere) {
                    await opts.onResponseCompleted(processId);
                }
                if (finalStatus === 'completed' && opts.onDrainPendingMessages && !afterHere) {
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
                if (!afterHere && currentProc && (currentProc.metadata as any)?.mode === 'ask' && !(currentProc.metadata as any)?.planFilePath) {
                    const detected = scanTurnsForPlanFile(combinedTurns);
                    if (detected) {
                        try {
                            await this.store.updateProcess(processId, {
                                metadata: { ...currentProc.metadata, planFilePath: detected } as any,
                            }, currentProc.metadata);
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
                            const existing = await getProcessInfo(this.store, processId);
                            if (!existing?.title) {
                                await this.store.updateProcess(processId, { title: titleText });
                            }
                        } catch (err) {
                            const errMsg = err instanceof Error ? err.message : String(err);
                            logger.warn(LogCategory.AI, `Script title persistence failed for ${processId}: ${errMsg}`);
                        }
                    })();
                } else if (isChatPayload(task.payload) || String(responseText).trim()) {
                    // A chat with no reply (stopped early) is titled from the
                    // user's text; other tasks still need a reply, since their
                    // stored prompt is a placeholder.
                    if (!afterTurnInServer(task.id)) setTimeout(() => this.onGenerateTitle(processId, combinedTurns), 0);
                }
            } catch (err) {
                logger.error(LogCategory.AI, `[QueueExecutor] Failed to persist conversation turn for ${processId} — turn may be lost: ${err instanceof Error ? err.message : String(err)}`);
            }

            if (scriptError && !userStopped) {
                amendTask(opts, task, { result });
                return { success: false, result, error: new Error(scriptError), durationMs: Date.now() - startTime };
            }
            return { success: true, result, durationMs: Date.now() - startTime };
        } catch (error) {
            const errorMsg = error instanceof Error ? error.message : String(error);
            const duration = Date.now() - startTime;
            logger.debug(LogCategory.AI, `[QueueExecutor] Task ${task.id} failed in ${duration}ms: ${errorMsg}`);

            try {
                const currentProcess = await getProcessInfo(
                    this.store,
                    processId,
                    (task.payload as any)?.workspaceId as string | undefined,
                );
                const finalStatus = settledTurnStatus('failure', currentProcess?.status, opts.cancelledTasks.has(task.id));
                if (finalStatus) {
                    const wasCancelled = finalStatus === 'cancelled';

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
                                    content: partialContent || (wasCancelled ? '' : `Error: ${errorMsg}`),
                                    timestamp: new Date(),
                                    turnIndex,
                                    timeline: partialTimeline,
                                    interrupted: true,
                                    interruptionReason: wasCancelled ? USER_STOP_INTERRUPTION_REASON : errorMsg,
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

            // A stopped or failed chat still needs a title. The stop route may
            // already have marked the process cancelled, so this runs whatever
            // the status is; the title service skips titled and in-flight
            // processes. Only real chats: other tasks store a placeholder
            // prompt, not text the user typed.
            if (isChatPayload(task.payload) && !afterTurnInServer(task.id)) {
                try {
                    const turns = (await this.store.getProcess(processId))?.conversationTurns ?? [];
                    setTimeout(() => this.onGenerateTitle(processId, turns), 0);
                } catch (err) {
                    logger.debug(LogCategory.AI, `[QueueExecutor] Failed to read turns for title of ${processId}: ${err instanceof Error ? err.message : String(err)}`);
                }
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
            await this.cleanupSession(processId);
            this.store.unregisterFlushHandler?.(processId);
            // coc-server keeps no raw output file of a turn it ran: nothing reads it.
            const afterHere = afterTurnInServer(task.id);
            if (!afterHere) await this.persistOutput(processId, buffer, (task.payload as any)?.workspaceId);

            const prWorkspaceId = (task.payload as any)?.workspaceId as string | undefined;
            // A sandbox chat's PRs also go on its sandbox, whose host tracks
            // their state and closes the sandbox once they merge or close.
            await recordDetectedSandboxPullRequests(
                this.store,
                processId,
                prWorkspaceId,
            );
            // Backstop for the PR-chat binding: the dashboard only records a
            // chat's PR while someone has that chat open, so a background task
            // that opens a PR and is never opened would stay unbound. Runs on
            // every exit path — a chat that opened a PR and then crashed still
            // opened a PR. Self-swallowing; never fails the task.
            if (!afterHere && !await this.lookForPullRequestsInFront(processId)) {
                const boundPrs = await bindDetectedPullRequestTargetsForProcess(
                    this.store,
                    processId,
                    prWorkspaceId,
                    this.dataDir,
                );
                // Project threads own their PRs: auto-fix CI and merge conflicts
                // on them by default (once per PR, so turning it off sticks).
                if (isProjectThreadWorkspace(prWorkspaceId)) {
                    const sandboxPrs = await bindDetectedSandboxPullRequests(this.store, processId, prWorkspaceId);
                    const triggerInfra = this.runtime.getTriggerInfra?.();
                    await autoArmPrRepairs({
                        getDatabase: () => this.store.getDatabase(),
                        createTrigger: triggerInfra?.createTrigger,
                        enabled: () => triggerInfra?.autoRepairProjectThreads?.() ?? true,
                        isOrchestrator: id => isOrchestratorProcess(this.store, id, prWorkspaceId),
                    }, prWorkspaceId, processId, [...boundPrs, ...sandboxPrs]);
                }
            }
        }
    }
}

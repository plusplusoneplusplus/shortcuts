import * as os from 'os';
import { computeWorkspaceId, nextPendingToDrain, storeOwner } from '@plusplusoneplusplus/coc-native';
import type { SteeringBoundary } from '@plusplusoneplusplus/coc-shared/coc';
import type { ChatPayload, ChatMode, ChatProvider } from '../tasks/task-types';
import {
    isChatFollowUp,
    isChatPayload,
    isRunScriptPayload,
    isRalphFinalCheckRepairTurn,
    normalizeChatMode,
    resolveChatProvider,
    resolveChatProviderOrDefault,
} from '../tasks/task-types';
import { TaskDefs, getTaskDef } from '@plusplusoneplusplus/coc-native';
import { applyFollowUpToTask, truncateDisplayName } from '../shared/queue-utils';
import { processToQueuedTask } from '../shared/process-history-mapper';
import type { AIProcess, ConversationTurn, ProcessStore, QueuedTask, QueueDispatcher, QueueExecutor, TaskAmendment, TaskExecutionResult, TaskExecutor, TaskQueueManager, TurnSource } from '@plusplusoneplusplus/forge';
import type { Attachment, ISDKService, StoredEffortTiersMap } from '../../agents';
import { applyTaskAmendment, createQueueExecutor, getProcessInfo, isQueueProcessId, toQueueProcessId, toTaskId } from '@plusplusoneplusplus/forge';
import { DEFAULT_AI_TIMEOUT_MS } from '../../agents';
import { sdkServiceRegistry, SDK_PROVIDER_COPILOT, resolveModelForProvider } from '../../agents';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import { normalizeExecutionPath, resolveWorkspaceExecutionContext } from '@plusplusoneplusplus/coc-native';
import { conversationExecutionAdmission, processOperationAdmission } from '../processes/process-operation-admission';
import { canSteerPendingMessage, steerPendingMessagesWhileIdle, wasSteeredAlready } from '../processes/idle-pending-delivery';
import { isAgentIdleOnBackgroundTasks } from '../streaming/background-tasks-registry';
import { compactProcess } from '../processes/compact-process';
import { maybeAutoCompactAfterResponse, readNativeCompactionSettings, settleAutoCompaction } from '../processes/auto-compact';
import { APIError } from '../errors';
import { pendingMessageTask } from '../processes/queued-pending-message';
import { readAutomationTurnSource } from '../processes/automation-turn-source';
import { dropStalePrRepairs, triggerWakeOf } from '../processes/stale-pr-repair';
import type { PendingAskUserAnswerEntry, PendingAskUserQuestion, PendingMessage } from '@plusplusoneplusplus/forge';
import type { OpenTurnTools, TurnToolsRequest } from '../executors/chat-base-executor';
import { BaseExecutor } from '../executors/base-executor';
import type { FollowUpTurnOptions } from '../executors/follow-up-executor';
import { createChatSkills } from '../executors/chat-skills';
import { TitleGenerationService } from '../executors/title-generator';
import { resolveChatEnvironmentVariables } from '../environments/chat-environment';
import { ExecutorRegistry } from '../executors/executor-registry';
import { serverTurns, ServerTurnResult } from '../executors/server-turns';
import { RalphSessionStore } from '@plusplusoneplusplus/coc-native';
import { orchestrateFinalCheck, orchestrateRalphIteration, orchestrateSubmitCompletion } from '../ralph/orchestrate';
import { getRalphTaskKind } from '../ralph/task-kind';
import { isAutoProviderRoutingRequested, type AutoProviderRoutingContext } from '../tasks/auto-provider-routing';
import { createFixedQueueRuntimeConfig } from './queue-runtime-config';
import type { QueueRuntimeConfig } from './queue-runtime-config';
import type { AutoProviderResolutionResult } from '@plusplusoneplusplus/coc-shared/coc';
import type { AskUserAnswerInput, AskUserAnswerValue } from '../llm-tools/ask-user-tool';
import { ASK_USER_RESUME_FAILED_MESSAGE, buildAskUserResumeMessage, buildPendingAskUserAnswerRecord, hasLiveAskUser } from '../llm-tools/ask-user-resume';
import { buildAskUserResumeTaskInput, collectInFlightAskUserResumeProcessIds } from '../processes/resume-pending-ask-user-answers';
import { buildOpenQuestionsBlock } from '../llm-tools/ask-user-close';
import { noteAskUserAnswers, notesFromAnswerRecord } from '../llm-tools/ask-user-answers';
import { PROJECT_ACCESS_ALLOW, applyProjectAccess, projectAccessOf } from '@plusplusoneplusplus/coc-native';
import type { DreamRunExecutor } from '../dreams/dream-runner';
import { EMPTY_EXECUTOR_RUNTIME } from '../executors/executor-runtime-contracts';
import type { ExecutorRuntimeCapabilities, InFlightTurn } from '../executors/executor-runtime-contracts';
import { readActiveProviderSession, resolveRecordedProvider, turnProviderAttribution } from '../processes/active-provider-session';
import { executeImplementPlanWithPrGate } from './implement-plan-pr-gate';
import { assertSandboxFolderExists, sandboxExecutionPaths, sandboxPrepareFailure } from '../sandboxes/sandbox-execution-path';

/**
 * Clone a final-check payload into a repair follow-up: same processId (so the
 * follow-up executor resumes the checker's conversation), same
 * `context.ralph.finalCheck` (so the result records under the same checkIndex),
 * plus the `repairTurn` marker the follow-up routing hook keys off.
 */
function withFinalCheckRepairFlag(
    payload: Record<string, unknown>,
    prompt: string,
    processId: string,
): Record<string, unknown> {
    const context = (payload.context ?? {}) as Record<string, unknown>;
    const ralph = (context.ralph ?? {}) as Record<string, unknown>;
    const finalCheck = (ralph.finalCheck ?? {}) as Record<string, unknown>;
    return {
        ...payload,
        prompt,
        processId,
        context: {
            ...context,
            ralph: { ...ralph, finalCheck: { ...finalCheck, repairTurn: true } },
        },
    };
}

export const DEFAULT_FOLLOW_UP_SUGGESTIONS = { enabled: true, count: 3 } as const;

export type ResolveDefaultProviderForExecution = (options?: { forceAuto?: boolean }) => Promise<AutoProviderResolutionResult>;

/** How long a message that was to join a turn asks one whose agent is still starting. */
const EARLY_STEER_FOR_MS = 60_000;

/** Waits before asking again to deliver queued messages to an idle chat. */
const IDLE_DELIVERY_RETRY_MS = [300, 1_000, 3_000, 8_000];

/**
 * A message queued behind a turn that is still running after this long is
 * steered into it rather than left waiting for the turn to end. Long enough
 * that an ordinary reply finishes first and the message stays the next turn;
 * short enough that an autonomous turn running for hours cannot starve it.
 */
export const QUEUED_MESSAGE_STEER_AFTER_MS = 3 * 60_000;
/** How often a running turn's queue is checked for messages that waited too long. */
export const QUEUED_MESSAGE_CHECK_EVERY_MS = 30_000;
/** Longest wait between checks while a queued message cannot be steered in. */
const QUEUED_MESSAGE_MAX_CHECK_MS = 5 * 60_000;

export type GetEffortTiersForProvider = (provider: import('../tasks/task-types').ChatProvider) => StoredEffortTiersMap | undefined;

export interface CLITaskExecutorOptions {
    approvePermissions?: boolean; workingDirectory?: string; dataDir?: string;
    aiService?: ISDKService;
    /**
     * Live configuration port for every queue-owned setting: execution
     * timeout, follow-up suggestions, Ask User, global skill folders, and the
     * Ralph final-check loop cap.
     *
     * The server composition layer backs this with the authoritative
     * `RuntimeConfigService`, so the queue reads the same config file the rest
     * of the server was started with. Callers that omit it get a fixed adapter
     * built from the three direct options below — never a disk read.
     */
    queueConfig?: QueueRuntimeConfig;
    /** Ignored when `queueConfig` is supplied. */
    defaultTimeoutMs?: number;
    /** Ignored when `queueConfig` is supplied. */
    followUpSuggestions?: { enabled: boolean; count: number };
    /** Ignored when `queueConfig` is supplied. */
    askUser?: { enabled: boolean };
    /** Default AI provider name recorded on new processes when the task has no provider override. */
    provider?: 'copilot' | 'codex' | 'claude' | 'freehand';
    /** Resolve Auto provider routing when a queued chat task starts execution. */
    resolveDefaultProvider?: ResolveDefaultProviderForExecution;
    /** Live read of admin-configured effort tiers, for execution-time tier resolution. */
    getEffortTiersForProvider?: GetEffortTiersForProvider;
    onRalphSessionComplete?: (event: RalphSessionCompleteEvent) => void;
    dreamRunExecutor?: DreamRunExecutor;
    /** When queued messages behind a running turn are steered in; tests shorten it. */
    queuedMessageSteer?: { afterMs: number; checkEveryMs: number };
    /**
     * Late-bound runtime capabilities assembled once by the server composition
     * layer (see `createQueueInfrastructure`).
     *
     * The bridge augments this object with the two capabilities it owns itself
     * — the shared abort registry and the Dreams runner accessor — and then
     * hands the result to {@link ExecutorRegistry} by identity. Nothing is
     * copied field by field, so a capability added to the contract cannot be
     * dropped at this hop.
     */
    runtime?: ExecutorRuntimeCapabilities;
}
export interface QueueExecutorBridgeOptions extends CLITaskExecutorOptions {
    sharedConcurrency?: number; exclusiveConcurrency?: number;
    isExclusive?: (task: QueuedTask) => boolean; autoStart?: boolean;
    initialDelayMs?: number; dispatcher?: QueueDispatcher;
}
export interface QueueExecutorBridge {
    runOwnerScript?: import('../executors/owner-script-runner').OwnerScriptRunner;
    /** The tools of a turn that `coc-server` runs. */
    openTurnTools?(request: TurnToolsRequest): Promise<OpenTurnTools>;
    /** Recover the head of an idle conversation's durable buffer through its queue. */
    recoverPendingMessages?(workspaceId: string, processId: string): Promise<void>;
    executeFollowUp(processId: string, message: string, attachments?: Attachment[], mode?: string, deliveryMode?: string, images?: string[], selectedSkillNames?: string[], model?: string, turnSource?: TurnSource, reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh', strictResumeSessionId?: string, options?: FollowUpTurnOptions): Promise<void>;
    isSessionAlive(processId: string): Promise<boolean>;
    /** Chats with a provider turn running now. Synchronous (read on shutdown). */
    getLiveTurns?(): Array<{ processId: string; provider: string }>;
    cancelProcess?(processId: string): Promise<void>;
    /** Abort the chat's live turn and session; its queued tasks stay. */
    abortTurn?(processId: string): Promise<void>;
    steerProcess?(processId: string, message: string, steeringId?: string, attachments?: Attachment[]): Promise<boolean | SteeringBoundary>;
    /** See {@link QueueExecutorBridge.steerOnceStarted} of the API handler. */
    steerOnceStarted?(processId: string, pendingMessageId: string): void;
    /**
     * End the background tasks of a running turn whose reply is finished, so
     * the turn completes normally. False when the turn is not in that state.
     */
    stopBackgroundTasks?(processId: string): Promise<boolean>;
    /** Answer a pending ask-user question. Returns true if the question was found and answered. */
    answerAskUserQuestion?(processId: string, questionId: string, answer: AskUserAnswerValue): Promise<boolean>;
    /** Skip a pending ask-user question. Returns true if the question was found and skipped. */
    skipAskUserQuestion?(processId: string, questionId: string): Promise<boolean>;
    /** Resolve a pending ask-user question batch. Returns true only if every answer resolves. */
    answerAskUserQuestions?(processId: string, batchId: string, answers: AskUserAnswerInput[]): Promise<boolean>;
    /**
     * Resume a process whose durable `pendingAskUserAnswer` was persisted after
     * a restart tore down the live ask_user resolver. Rebuilds the synthesized
     * answer message and resumes the SDK session. Invoked by the lifecycle
     * runner for `context.askUserResume` follow-up tasks and by the startup
     * re-enqueue routine.
     */
    resumePendingAskUser?(processId: string): Promise<void>;
    /** Update the execution-time Auto provider resolver for existing bridges. */
    setResolveDefaultProvider?(resolveDefaultProvider: ResolveDefaultProviderForExecution): void;
    /** Update the execution-time effort-tier resolver for existing bridges. */
    setEffortTiersForProvider?(getEffortTiersForProvider: GetEffortTiersForProvider): void;
    /** Late-bind the Dreams runner after route composition creates it. */
    setDreamRunExecutor?(dreamRunExecutor: DreamRunExecutor): void;
    rebindWorkingDirectory?(workingDirectory: string): void;
}

export interface RalphSessionCompleteEvent {
    type: 'ralphSessionComplete';
    workspaceId: string;
    sessionId?: string;
    processId: string;
    totalIterations: number;
    reason: string;
}

function pathsReferToSameWorkspace(leftPath: string, rightPath: string): boolean {
    const left = resolveWorkspaceExecutionContext(leftPath);
    const right = resolveWorkspaceExecutionContext(rightPath);

    if (left.kind === 'wsl' && right.kind === 'wsl') {
        if (left.linuxWorkingDirectory !== right.linuxWorkingDirectory) {
            return false;
        }

        if (left.distro && right.distro) {
            return left.distro.toLowerCase() === right.distro.toLowerCase();
        }

        return true;
    }

    return normalizeExecutionPath(leftPath) === normalizeExecutionPath(rightPath);
}

/**
 * True when `candidate` sits inside `root`. Both sides go through
 * `normalizeExecutionPath`, which yields forward-slash (and WSL-aware) paths, so
 * a prefix test is safe here. Equal paths are not "under" — callers test
 * `pathsReferToSameWorkspace` first.
 */
function isUnder(root: string, candidate: string): boolean {
    const normalizedRoot = normalizeExecutionPath(root);
    const normalizedCandidate = normalizeExecutionPath(candidate);
    return normalizedCandidate.startsWith(`${normalizedRoot}/`);
}

export class CLITaskExecutor extends BaseExecutor implements TaskExecutor {
    handlesTimeout(task: QueuedTask): boolean {
        return isRunScriptPayload(task.payload);
    }

    private readonly approvePermissions: boolean;
    private defaultWorkingDirectory?: string;
    private readonly aiService: ISDKService;
    private queueManager?: TaskQueueManager;
    private queueExecutor?: QueueExecutor;
    /** Stops the running tasks that have no turn to abort, such as scripts. */
    private readonly stops = new Map<string, AbortController>();
    private readonly executors: ExecutorRegistry;
    private readonly titleGenerationService: TitleGenerationService;
    /**
     * The capability object shared with the executor registry, held by
     * identity. Includes the bridge-owned `inFlightTurns` and
     * `getDreamRunExecutor`.
     */
    private readonly runtime: ExecutorRuntimeCapabilities;
    /**
     * The one configuration boundary for this executor. Every queue-owned
     * setting is read through it at the point the setting takes effect, so
     * nothing here reparses a config file on the execution hot path and
     * nothing resolves the default home-directory config behind the server's
     * back.
     */
    private readonly queueConfig: QueueRuntimeConfig;
    private readonly onRalphSessionComplete?: (event: RalphSessionCompleteEvent) => void;
    private resolveDefaultProvider?: ResolveDefaultProviderForExecution;
    private getEffortTiersForProvider?: GetEffortTiersForProvider;
    private dreamRunExecutor?: DreamRunExecutor;
    /**
     * In-flight turns registered by chat-mode executors when a turn starts.
     * Aborting one interrupts the in-flight `sendMessage` even when no
     * `sdkSessionId` has been persisted yet (early-turn cancel), and the
     * recorded provider names the provider actually running the turn.
     */
    private readonly inFlightTurns = new Map<string, InFlightTurn>();
    /** Waiting messages that join their turn once its agent has started. */
    private readonly earlySteers = new Set<string>();
    private readonly queuedMessageSteer: { afterMs: number; checkEveryMs: number };

    constructor(store: ProcessStore, options: CLITaskExecutorOptions = {}) {
        super(store, options.dataDir);
        this.approvePermissions = options.approvePermissions !== false;
        this.defaultWorkingDirectory = options.workingDirectory;
        this.aiService = options.aiService ?? sdkServiceRegistry.getOrThrow(SDK_PROVIDER_COPILOT);
        this.onRalphSessionComplete = options.onRalphSessionComplete;
        this.resolveDefaultProvider = options.resolveDefaultProvider;
        this.getEffortTiersForProvider = options.getEffortTiersForProvider;
        this.dreamRunExecutor = options.dreamRunExecutor;
        this.queuedMessageSteer = options.queuedMessageSteer
            ?? { afterMs: QUEUED_MESSAGE_STEER_AFTER_MS, checkEveryMs: QUEUED_MESSAGE_CHECK_EVERY_MS };
        this.queueConfig = options.queueConfig ?? createFixedQueueRuntimeConfig({
            defaultTimeoutMs: options.defaultTimeoutMs,
            followUpSuggestions: options.followUpSuggestions ?? DEFAULT_FOLLOW_UP_SUGGESTIONS,
            askUser: options.askUser ?? { enabled: false },
        });
        // Extend the composed capability set with the two capabilities the
        // bridge itself owns. Spreading a typed object (rather than listing
        // members) keeps every capability from the composition layer intact.
        this.runtime = {
            ...(options.runtime ?? EMPTY_EXECUTOR_RUNTIME),
            getDreamRunExecutor: () => this.dreamRunExecutor,
            inFlightTurns: this.inFlightTurns,
            onAgentIdle: (processId) => { void this.deliverPendingWhileIdle(processId); },
            onTurnStarted: (processId) => { this.watchQueuedMessages(processId); },
        };
        this.titleGenerationService = new TitleGenerationService({
            store,
            // Strict, unlike getAiServiceForProvider: a disabled provider must
            // not have its chat's text sent to another one.
            resolveAiService: provider => this.runtime.resolveAiServiceForProvider?.(provider) ?? this.aiService,
            defaultProvider: options.provider,
            resolveEnvironment: async workspaceId => this.dataDir
                ? resolveChatEnvironmentVariables(store, this.dataDir, workspaceId)
                : undefined,
            defaultWorkingDirectory: this.defaultWorkingDirectory,
        });
        const pickSkills = createChatSkills({
            store,
            dataDir: this.dataDir,
            folders: () => this.queueConfig.getSkillFolders(),
            pluginsEnabled: () => this.queueConfig.getPlugins().enabled,
        });
        this.executors = new ExecutorRegistry(store, {
            // Static executor configuration…
            approvePermissions: this.approvePermissions,
            defaultWorkingDirectory: this.defaultWorkingDirectory,
            aiService: this.aiService,
            dataDir: this.dataDir,
            queueConfig: this.queueConfig,
            provider: options.provider,
            resolveSkillConfig: pickSkills,
            // …bridge-scoped dependencies…
            resolveWorkspaceIdForPath: (p: string) => this.resolveWorkspaceIdForPath(p),
            onTitleNeeded: (pid: string, turns: ConversationTurn[]) => this.generateTitleIfNeeded(pid, turns),
            cancelledTasks: this.cancelledTasks,
            // …and every late-bound capability, by identity.
            runtime: this.runtime,
        });
    }

    readonly runOwnerScript: import('../executors/owner-script-runner').OwnerScriptRunner =
        request => this.executors.runOwnerScript(request);

    openTurnTools(request: TurnToolsRequest): Promise<OpenTurnTools> {
        return this.executors.openTurnTools(request);
    }

    setQueueManager(qm: TaskQueueManager): void {
        this.queueManager = qm;
        this.titleGenerationService.setQueueManager(qm);
    }
    /** A run started without a queue still works on its own task. */
    private amendTask(task: QueuedTask, amendment: TaskAmendment): void {
        if (this.queueManager) this.queueManager.amendTask(task, amendment);
        else applyTaskAmendment(task, amendment);
    }
    setQueueExecutor(qe: QueueExecutor): void { this.queueExecutor = qe; }
    setResolveDefaultProvider(resolveDefaultProvider: ResolveDefaultProviderForExecution): void {
        this.resolveDefaultProvider = resolveDefaultProvider;
    }
    setEffortTiersForProvider(getEffortTiersForProvider: GetEffortTiersForProvider): void {
        this.getEffortTiersForProvider = getEffortTiersForProvider;
    }
    setDreamRunExecutor(dreamRunExecutor: DreamRunExecutor): void {
        this.dreamRunExecutor = dreamRunExecutor;
    }
    private generateTitleIfNeeded(processId: string, turns: ConversationTurn[]): void { this.titleGenerationService.generateIfNeeded(processId, turns); }

    private getQueueExecutorForControl(method: string): QueueExecutor | undefined {
        if (this.queueManager && !this.queueExecutor) {
            throw new Error(`${method} cannot run before the queue executor is wired`);
        }
        return this.queueExecutor;
    }

    /**
     * True unless this bridge can prove the process belongs to a different repo.
     *
     * `getAskUserHandles(processId) === undefined` alone is ambiguous — it means
     * either "the server restarted and my resolvers were torn down" or "I am not
     * the bridge that owns this process" — and the ProcessStore is shared across
     * bridges, so a foreign bridge sees the same persisted `pendingAskUser`.
     * Ownership must therefore be confirmed separately.
     *
     * Deliberately permissive: a bridge with no configured root, or a process
     * with no recorded working directory, still claims (preserves the
     * single-bridge/CLI behavior). Only a positive mismatch disclaims.
     */
    private ownsProcess(proc: AIProcess): boolean {
        const procDir = (proc as { workingDirectory?: string }).workingDirectory;
        if (!this.defaultWorkingDirectory || !procDir) return true;
        if (pathsReferToSameWorkspace(this.defaultWorkingDirectory, procDir)) return true;
        // Nested-subdir tolerance: a process running in a subdirectory of this
        // bridge's root is still ours.
        return isUnder(this.defaultWorkingDirectory, procDir);
    }

    /** A folder that is no repo here gets the id it would have as one: its path can't name a folder on Windows. */
    private async resolveWorkspaceIdForPath(rootPath: string): Promise<string> {
        const ws = (await this.store.getWorkspaces())
            .find(w => pathsReferToSameWorkspace(w.rootPath, rootPath));
        return ws?.id ?? computeWorkspaceId(os.hostname(), rootPath);
    }

    /**
     * Called by ProcessLifecycleRunner after a ralph-mode task completes.
     * Delegates to orchestrateRalphIteration (ralph/orchestrate.ts).
     *
     * When the completed task is a final-check task (context.ralph.finalCheck
     * is set), routes to handleFinalCheckCompletion instead.
     *
     * coc-server does all of it when the queue is its own
     * (`rust/server/src/services/ralph_follow.rs`).
     */
    private async enqueueRalphNextIteration(processId: string, completedTask: QueuedTask, responseText: string): Promise<void> {
        if (!this.queueManager || storeOwner('queue') === 'server') return;

        const payload = completedTask.payload;
        if (!isChatPayload(payload)) throw new Error('Ralph completion requires a chat payload.');
        const ralphCtx = payload.context?.ralph;
        const workspaceId = payload.workspaceId;
        const sessionId = ralphCtx?.sessionId;

        const kind = getRalphTaskKind(ralphCtx);

        // ── Route final-check completions separately ─────────────────────────
        if (kind === 'final-check') {
            await this.handleFinalCheckCompletion(processId, completedTask, responseText, ralphCtx, workspaceId, sessionId);
            return;
        }

        // ── PR-submit completions must never enqueue another iteration ───────
        if (kind === 'submit') {
            await this.handleSubmitCompletion(processId, completedTask, responseText, ralphCtx, workspaceId, sessionId);
            return;
        }

        const qm = this.queueManager;
        await orchestrateRalphIteration({
            responseText,
            completedTaskId: completedTask.id,
            processId,
            workspaceId,
            sessionId,
            originalGoal: ralphCtx?.originalGoal,
            currentIteration: ralphCtx?.currentIteration,
            maxIterations: ralphCtx?.maxIterations,
            iterationStartMs: completedTask.startedAt,
            ralphCtx,
            deps: {
                dataDir: this.dataDir,
                enqueueTask: (t) => qm.enqueue(t as any),
                broadcastSessionComplete: (params) => this.broadcastRalphSessionComplete(
                    params.workspaceId, params.sessionId, params.processId,
                    params.totalIterations, params.reason,
                ),
                broadcastAwaitingInput: (params) => this.broadcastRalphAwaitingInput(params),
                processStore: this.store,
                workingDirectory: payload.workingDirectory,
                folderPath: payload.folderPath,
                provider: isAutoProviderRoutingRequested(payload.context) ? undefined : payload.provider,
                repoId: completedTask.repoId,
                existingPayloadContext: payload.context,
                existingTaskConfig: completedTask.config as Record<string, unknown>,
            },
        });
    }

    /** Broadcast a ralph-session-awaiting-input WS event. */
    private broadcastRalphAwaitingInput(params: {
        workspaceId: string;
        sessionId: string;
        processId: string;
        iteration: number;
    }): void {
        try {
            this.runtime.getWsServer?.()?.broadcastProcessEvent({
                type: 'ralph-session-awaiting-input',
                ...params,
            });
        } catch (err) {
            getLogger().debug(LogCategory.AI, `[Ralph] Failed to broadcast ralph-session-awaiting-input: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    /** Broadcast a ralph-session-complete WS event. */
    private broadcastRalphSessionComplete(
        workspaceId: string | undefined,
        sessionId: string | undefined,
        processId: string,
        totalIterations: number,
        reason: string,
    ): void {
        if (!workspaceId) return;
        const logger = getLogger();
        const event: RalphSessionCompleteEvent = {
            type: 'ralphSessionComplete',
            workspaceId,
            sessionId,
            processId,
            totalIterations,
            reason,
        };
        try {
            this.onRalphSessionComplete?.(event);
        } catch (err) {
            logger.debug(LogCategory.AI, `[Ralph] Failed to publish internal ralphSessionComplete event: ${err instanceof Error ? err.message : String(err)}`);
        }
        try {
            this.runtime.getWsServer?.()?.broadcastProcessEvent({
                type: 'ralph-session-complete',
                workspaceId,
                sessionId,
                processId,
                totalIterations,
                reason,
            });
        } catch (err) {
            logger.debug(LogCategory.AI, `[Ralph] Failed to broadcast ralph-session-complete: ${err instanceof Error ? err.message : String(err)}`);
        }
    }


    /**
     * Handle completion of a PR-submit task.
     * Parses the RALPH_SUBMIT_RESULT block and updates the persisted submit
     * record; never enqueues further work.
     */
    private async handleSubmitCompletion(
        processId: string,
        completedTask: QueuedTask,
        responseText: string,
        ralphCtx: any,
        workspaceId: string | undefined,
        sessionId: string | undefined,
    ): Promise<void> {
        if (!workspaceId || !sessionId || !this.dataDir) return;
        const logger = getLogger();
        const submitIndex: number = ralphCtx.submit?.submitIndex ?? 1;

        await orchestrateSubmitCompletion({
            workspaceId,
            sessionId,
            submitIndex,
            taskId: completedTask.id,
            processId,
            responseText,
            dataDir: this.dataDir,
        }).catch(err => {
            logger.warn(LogCategory.AI, `[Ralph/Submit] orchestrateSubmitCompletion threw: ${err instanceof Error ? err.message : String(err)}`);
        });
    }

    /**
     * Handle completion of a final-check task.
     * Routes to orchestrateFinalCheck which decides gap-loop or session-complete.
     */
    private async handleFinalCheckCompletion(
        processId: string,
        completedTask: QueuedTask,
        responseText: string,
        ralphCtx: any,
        workspaceId: string | undefined,
        sessionId: string | undefined,
    ): Promise<void> {
        if (!workspaceId || !sessionId || !this.queueManager || !this.dataDir) return;
        const payload = completedTask.payload;
        if (!isChatPayload(payload)) throw new Error('Ralph final check requires a chat payload.');
        const logger = getLogger();

        const finalCheckCtx = ralphCtx.finalCheck;
        const checkIndex: number = finalCheckCtx?.checkIndex ?? 1;
        const loopIndex: number = finalCheckCtx?.loopIndex ?? 1;
        const sourceIteration: number = finalCheckCtx?.sourceIteration ?? 0;

        // Update the record to reflect the process ID (now known from processId)
        const store = new RalphSessionStore({ dataDir: this.dataDir! });
        await store.upsertFinalCheckRecord(workspaceId, sessionId, checkIndex, {
            status: 'running',
            loopIndex,
            sourceIteration,
            processId,
        }).catch(err => {
            logger.debug(LogCategory.AI, `[Ralph/FinalCheck] Failed to update processId for check ${checkIndex}: ${err instanceof Error ? err.message : String(err)}`);
        });

        // Resolve the loop cap from the authoritative config port, snapshotted
        // once here so a mid-session admin edit cannot change the cap partway
        // through one final-check chain.
        const { maxGapFixLoops } = this.queueConfig.getRalphFinalCheckPolicy();

        const qm = this.queueManager;
        await orchestrateFinalCheck({
            workspaceId,
            sessionId,
            checkIndex,
            loopIndex,
            sourceIteration,
            taskId: completedTask.id,
            processId,
            responseText,
            deps: {
                enqueueTask: (payload) => qm.enqueue(payload as any),
                broadcastSessionComplete: (params) => this.broadcastRalphSessionComplete(
                    params.workspaceId, params.sessionId, params.processId,
                    params.totalIterations, params.reason,
                ),
                maxGapFixLoops,
                dataDir: this.dataDir,
                workingDirectory: payload.workingDirectory,
                folderPath: payload.folderPath,
                provider: isAutoProviderRoutingRequested(payload.context)
                    ? undefined
                    : payload.provider,
                existingTaskConfig: completedTask.config as Record<string, unknown>,
                repoId: completedTask.repoId,
                extraContext: getRalphCarryForwardContext(payload.context),
                requestRepairTurn: (prompt) => this.enqueueFinalCheckRepairTurn(completedTask, processId, prompt),
            },
        }).catch(err => {
            logger.warn(LogCategory.AI, `[Ralph/FinalCheck] orchestrateFinalCheck threw: ${err instanceof Error ? err.message : String(err)}`);
        });
    }

    /**
     * Queue one follow-up turn that re-asks the checker for its result block.
     *
     * `onRalphNext` fires from inside the executor, before the queue moves the
     * task to history, so `requeueFromHistory` cannot take here. Continuity does
     * not depend on task identity: the follow-up executor resumes a conversation
     * from `payload.processId`, so a fresh task carrying the same processId — and
     * the same `context.ralph.finalCheck` — lands in the same conversation with
     * the checker's findings still in context and routes back to
     * `handleFinalCheckCompletion` under the same `checkIndex`.
     */
    private enqueueFinalCheckRepairTurn(completedTask: QueuedTask, processId: string, prompt: string): boolean {
        if (!this.queueManager) return false;
        const logger = getLogger();
        try {
            this.queueManager.enqueue({
                processId,
                type: completedTask.type ?? 'chat',
                priority: 'normal',
                repoId: completedTask.repoId,
                folderPath: (completedTask as any).folderPath,
                config: (completedTask.config ?? {}) as any,
                // `mode: 'ralph'` and `context.ralph.finalCheck` must survive:
                // the first keeps the task ralph-routed, the second carries the
                // checkIndex the repaired result is recorded under.
                // `finalCheck.repairTurn` is what lets the follow-up path route
                // this completion back to handleFinalCheckCompletion.
                payload: withFinalCheckRepairFlag(completedTask.payload as Record<string, unknown>, prompt, processId),
                displayName: truncateDisplayName(`Ralph final check result repair (${processId})`),
            } as any);
            return true;
        } catch (err) {
            logger.warn(LogCategory.AI, `[Ralph/FinalCheck] Failed to enqueue repair turn for ${processId}: ${err instanceof Error ? err.message : String(err)}`);
            return false;
        }
    }

    async requeueForFollowUp(taskId: string, prompt: string, attachments?: Attachment[], imageTempDir?: string, mode?: string, deliveryMode?: string, images?: string[], selectedSkillNames?: string[]): Promise<void> {
        if (!this.queueManager) throw new Error('Queue manager is not available');
        const existingTask = this.queueManager.getTask(taskId);
        if (existingTask && existingTask.status !== 'running') {
            applyFollowUpToTask(this.queueManager, taskId, prompt, attachments, imageTempDir, mode, deliveryMode, images, selectedSkillNames);
            return;
        }
        // Fallback: task not in in-memory queue (e.g. after server restart)
        // or still in running map (drain race). Reconstruct from the process
        // store and enqueue as a new task.
        const derivedProcessId = existingTask?.processId ?? toQueueProcessId(taskId);
        const proc = await this.store.getProcess(derivedProcessId) ?? await this.store.getProcess(toQueueProcessId(taskId)) ?? await this.store.getProcess(taskId);
        if (!proc) throw new Error(`Task ${taskId} not found`);
        const reconstructed = processToQueuedTask(proc);
        this.queueManager.enqueue({
            // For server-restart (task absent), reuse the original ID.
            // For running tasks, omit id to auto-generate and avoid ID collision.
            ...(existingTask ? {} : { id: taskId }),
            processId: derivedProcessId,
            type: reconstructed.type ?? 'chat',
            priority: 'normal',
            payload: { ...(reconstructed.payload as any), prompt, attachments, imageTempDir, ...(images ? { images } : {}), ...(normalizeChatMode(mode) ? { mode: normalizeChatMode(mode) } : {}), ...(deliveryMode ? { deliveryMode } : {}) },
            config: {},
            displayName: prompt.trim().substring(0, 57) + (prompt.trim().length > 57 ? '...' : ''),
        });
    }

    rebindWorkingDirectory(workingDirectory: string): void {
        this.defaultWorkingDirectory = workingDirectory;
        this.executors.rebindWorkingDirectory(workingDirectory);
        this.titleGenerationService.rebindWorkingDirectory(workingDirectory);
    }

    async execute(task: QueuedTask): Promise<TaskExecutionResult> {
        // Compaction acquires the same gate in compactProcess. Its queue metadata
        // admission stays short so incoming messages can still be buffered.
        if (task.payload.kind === 'compact') return this.executeAdmitted(task);
        const processId = task.processId ?? task.payload.processId ?? toQueueProcessId(task.id);
        return conversationExecutionAdmission(this.store).runExclusive(String(processId), () => this.executeAdmitted(task));
    }

    private async executeAdmitted(task: QueuedTask): Promise<TaskExecutionResult> {
        let preparedSandbox: import('@plusplusoneplusplus/coc-shared/coc').SandboxInfo | undefined;
        const takePreparedSandbox = () => {
            const sandbox = preparedSandbox;
            preparedSandbox = undefined;
            return sandbox;
        };
        try {
            if (isChatPayload(task.payload) && !this.cancelledTasks.has(task.id)) {
                const ownerId = task.payload.processId ?? task.processId;
                const owner = ownerId ? await getProcessInfo(this.store, ownerId) : undefined;
                try {
                    const sandbox = await this.runtime.prepareChatWorkspace?.(
                        (owner?.metadata?.workspaceId as string | undefined) ?? task.payload.workspaceId ?? task.repoId);
                    if (sandbox) {
                        this.amendTask(task, { payload: {
                            workspaceId: sandbox.workspaceId,
                            ...sandboxExecutionPaths(sandbox, {
                                workingDirectory: owner?.workingDirectory ?? task.payload.workingDirectory, folderPath: task.payload.folderPath,
                            }),
                        } });
                        this.queueManager?.updateTask(task.id, { payload: task.payload });
                        preparedSandbox = sandbox;
                    } else {
                        assertSandboxFolderExists(
                            (owner?.metadata?.workspaceId as string | undefined) ?? task.payload.workspaceId ?? task.repoId,
                            owner?.workingDirectory ?? task.payload.workingDirectory,
                        );
                    }
                } catch (error) {
                    if (owner && !this.cancelledTasks.has(task.id)) {
                        await this.store.updateProcess(owner.id, { status: 'failed', endTime: new Date(),
                            error: sandboxPrepareFailure("Could not prepare this chat's sandbox: ", error) });
                    }
                    throw error;
                }
            }
            if (task.payload.kind === 'compact') {
                const proc = await processOperationAdmission.runExclusive(task.processId!, async () => {
                    const current = await getProcessInfo(this.store, task.processId!, task.payload.workspaceId as string | undefined);
                    if (!current) throw new Error('Conversation is unavailable');
                    if (current.metadata?.compaction?.taskId !== task.id || current.metadata.compaction.state !== 'queued') {
                        throw new Error('Compaction admission was not completed');
                    }
                    return current;
                });
                const auto = task.payload.trigger === 'auto';
                try {
                    // Later admitted messages are deferred queue tasks, not part of this operation's idle guard.
                    const outcome = await compactProcess(this.store, { ...proc, status: proc.status === 'queued' ? 'completed' : proc.status, pendingMessages: [] }, task.payload.customInstructions as string | undefined);
                    if (auto) await settleAutoCompaction(this.store, proc.id, task.id, { tokensBefore: outcome.tokensBefore });
                    return { success: true, result: outcome.result, durationMs: 0 };
                } catch (error) {
                    if (auto) {
                        await settleAutoCompaction(this.store, proc.id, task.id, {
                            unsupported: error instanceof APIError && error.code === 'COMPACT_UNSUPPORTED',
                            error: error instanceof Error ? error.message : String(error),
                        }).catch(settleError => getLogger().warn(LogCategory.AI, `[AutoCompact] Failed to record outcome for ${proc.id}: ${settleError instanceof Error ? settleError.message : String(settleError)}`));
                    }
                    const current = await getProcessInfo(this.store, proc.id);
                    if (current?.metadata?.compaction?.state !== 'failed') {
                        await this.store.updateProcess(proc.id, { metadata: { ...current?.metadata!, compaction: {
                            ...proc.metadata!.compaction!, state: 'failed', completedAt: new Date().toISOString(),
                            error: error instanceof Error ? error.message : String(error),
                        } } }, current?.metadata);
                    }
                    return { success: false, error: error instanceof Error ? error : new Error(String(error)), durationMs: 0 };
                } finally {
                    await this.drainPendingMessages(proc.id, task.id);
                }
            }
            const deferred = task.payload.deferredMessage as PendingMessage | undefined;
            if (deferred && task.processId && await this.dropStalePrRepairs(task.processId, deferred)) {
                return { success: true, result: 'Outdated PR auto-fix request skipped', durationMs: 0 };
            }
            if (deferred && task.processId) {
                const shouldExecute = await processOperationAdmission.runExclusive(task.processId, async () => {
                    const proc = await this.store.getProcess(task.processId!);
                    if (!proc) throw new Error('Conversation is unavailable');
                    const requestId = deferred.relayRequestId ?? `pending:${deferred.id}`;
                    const existing = proc.conversationTurns?.find(turn => turn.role === 'user' && turn.relayRequestId === requestId);
                    if (!existing && !proc.pendingMessages?.some(message => message.id === deferred.id)) return false;
                    if (!existing && wasSteeredAlready(proc.conversationTurns, deferred)) {
                        await this.store.removePendingMessage(proc.id, deferred.id);
                        return false;
                    }
                    let historyCutoffTurnIndex: number | undefined;
                    if (existing) {
                        historyCutoffTurnIndex = existing.turnIndex;
                        await this.store.removePendingMessage(proc.id, deferred.id);
                    } else {
                        const binding = readActiveProviderSession(proc);
                        const model = resolveModelForProvider(resolveChatProviderOrDefault(deferred.provider ?? proc.metadata?.provider), deferred.model).model;
                        const turnSource = readAutomationTurnSource(deferred.context) ?? deferred.relayFrom;
                        const appended = await this.store.appendConversationTurn(proc.id, index => ({
                            role: 'user', content: deferred.displayContent ?? deferred.content,
                            timestamp: new Date(deferred.createdAt), turnIndex: index, timeline: [],
                            relayRequestId: requestId, images: deferred.images,
                            ...(deferred.pasteExternalized ? { pasteExternalized: true } : {}),
                            ...(model ? { model } : {}),
                            ...(deferred.mode ? { mode: normalizeChatMode(deferred.mode) } : {}),
                            ...(turnSource ? { turnSource } : {}),
                            ...turnProviderAttribution(deferred.provider, deferred.provider === binding.provider ? binding.segmentId : undefined),
                        }), { additionalUpdates: current => ({ pendingMessages: current.pendingMessages?.filter(message => message.id !== deferred.id) }) });
                        historyCutoffTurnIndex = appended?.turn.turnIndex;
                    }
                    // Correlation also makes restart replay reuse the already persisted user turn.
                    this.amendTask(task, { payload: { historyCutoffTurnIndex, relayRequestId: requestId } });
                    return true;
                });
                if (!shouldExecute) return { success: true, result: 'Pending message removed', durationMs: 0 };
            }
            const runTask = () => this.executors.runner.run(task, {
                amendTask: (t, amendment) => this.amendTask(t, amendment),
                cancelledTasks: this.cancelledTasks,
                executeFollowUpFn: async (pid, msg, att, mode, dm, imgs, skills, mdl, ts, re, strictResumeSessionId, options) => {
                    const provider = await this.serverTurnProvider(task, pid);
                    if (provider) {
                        return this.executors.followUpExecutor.followUpOnServer(task, {
                            processId: pid, provider, message: msg, mode, model: mdl, turnSource: ts, userTurnPersisted: options?.userTurnPersisted,
                        });
                    }
                    return this.executeFollowUp(pid, msg, att, mode as ChatMode | undefined, dm, imgs, skills, mdl, ts, re, strictResumeSessionId, options, takePreparedSandbox());
                },
                resumePendingAskUserFn: async (pid) => {
                    const provider = await this.serverTurnProvider(task, pid);
                    return this.resumePendingAskUser(pid, takePreparedSandbox(), provider && ((message, mode) =>
                        this.executors.followUpExecutor.followUpOnServer(task, { processId: pid, provider, message, mode })));
                },
                executeByTypeFn: async (t, p) => {
                    const pid = toQueueProcessId(t.id);
                    const provider = await this.serverTurnProvider(t, pid);
                    if (!provider) return this.executors.dispatch(t, p, takePreparedSandbox(), this.stopSignal(t.id));
                    return new ServerTurnResult(await this.executors.followUpExecutor.runServerTurn(t, { processId: pid, provider, message: p }));
                },
                getWorkingDirectoryFn: (t) => this.executors.getWorkingDirectory(t),
                resolveDefaultProvider: this.resolveDefaultProvider,
                getEffortTiersForProvider: this.getEffortTiersForProvider,
                onDrainPendingMessages: (processId, taskId) => this.drainPendingMessages(processId, taskId),
                onResponseCompleted: (processId) => this.checkAutoCompact(processId),
                onRalphNext: (processId, completedTask, responseText) => this.enqueueRalphNextIteration(processId, completedTask, responseText),
                onCronTickComplete: (cronId, success) => {
                    const infra = this.runtime.getCronInfra?.();
                    if (!infra) return;
                    return infra.executor.onTickComplete(cronId, success);
                },
                onTriggerActionComplete: (triggerId, success, deliveryId) => {
                    const infra = this.runtime.getTriggerInfra?.();
                    if (!infra) return;
                    return infra.manager.onActionComplete(triggerId, success, deliveryId);
                },
            });
            const result = await executeImplementPlanWithPrGate({
                task,
                queueManager: this.queueManager,
                workingDirectory: this.executors.getWorkingDirectory(task),
                processStore: this.store,
                execute: runTask,
            });
            await this.settleInterruptedRalphTask(task, result).catch(error => {
                getLogger().warn(LogCategory.AI, `[Ralph] Failed to persist interrupted task outcome: ${error instanceof Error ? error.message : String(error)}`);
            });
            return result;
        } catch (error) {
            await this.keepUnstartedChatFailure(task, error).catch(recordError => {
                getLogger().warn(LogCategory.AI, `[Bridge] Could not record the failed start of ${task.id}: ${recordError instanceof Error ? recordError.message : String(recordError)}`);
            });
            throw error;
        } finally {
            this.cancelledTasks.delete(task.id);
            this.stops.delete(task.id);
        }
    }

    /**
     * The provider of a chat turn coc-server runs, or `undefined` for one that
     * runs here. The message's own provider, else the one the chat is on.
     */
    private async serverTurnProvider(task: QueuedTask, processId: string): Promise<ChatProvider | undefined> {
        if (!isChatPayload(task.payload)) return undefined;
        const chat = await getProcessInfo(this.store, processId);
        const provider = resolveChatProvider(task.payload.provider) ?? resolveChatProvider(chat && readActiveProviderSession(chat).provider);
        if (provider && serverTurns().takes(task, provider)) return provider;
        await serverTurns().leave(task, processId);
        return undefined;
    }

    /**
     * A new chat that fails before its conversation is saved (its sandbox,
     * provider or model could not be set up) would otherwise live only in its
     * queue task, which restart cleanup deletes: the chat id then points at
     * nothing. Save it as a failed conversation with the message it was sent,
     * so it can still be opened, read and continued.
     */
    private async keepUnstartedChatFailure(task: QueuedTask, error: unknown): Promise<void> {
        if (task.type !== 'chat' || !isChatPayload(task.payload) || task.payload.processId || this.cancelledTasks.has(task.id)) return;
        const processId = toQueueProcessId(task.id);
        const payload = task.payload;
        await processOperationAdmission.runExclusive(processId, async () => {
            if (this.cancelledTasks.has(task.id) || task.status === 'cancelled') return;
            const existing = await getProcessInfo(this.store, processId);
            if (existing) {
                if (existing.metadata?.initialTurnPending === true) {
                    const updates: Partial<AIProcess> = {
                        status: 'failed', endTime: new Date(), error: error instanceof Error ? error.message : String(error),
                        metadata: { ...existing.metadata, initialTurnPending: undefined },
                    };
                    const appended = await this.store.appendConversationTurn(processId, turnIndex => ({
                        role: 'user', content: payload.prompt ?? '', timestamp: new Date(task.createdAt), turnIndex, timeline: [],
                        images: payload.images,
                    }), { additionalUpdates: updates });
                    if (!appended) throw new Error('The admitted chat is unavailable');
                }
                return;
            }
            const prompt = typeof payload.prompt === 'string' ? payload.prompt : '';
            const now = new Date();
            const parentProcessId = payload.context?.spawnedFromProcessId;
            const model = typeof task.config.model === 'string' ? task.config.model : payload.model;
            await this.store.addProcess({
                id: processId,
                type: task.type,
                promptPreview: prompt.length > 200 ? `${prompt.slice(0, 200)}…` : prompt,
                fullPrompt: prompt,
                status: 'failed',
                startTime: new Date(task.createdAt),
                endTime: now,
                error: error instanceof Error ? error.message : String(error),
                workingDirectory: payload.workingDirectory,
                ...(payload.customTitle ? { customTitle: payload.customTitle } : {}),
                ...(parentProcessId ? { parentProcessId } : {}),
                metadata: {
                    type: task.type,
                    queueTaskId: task.id,
                    workspaceId: payload.workspaceId || task.repoId,
                    ...(model ? { model } : {}),
                    ...(payload.mode ? { mode: payload.mode } : {}),
                    ...(payload.provider ? { provider: payload.provider } : {}),
                },
                conversationTurns: [{
                    role: 'user', content: prompt, timestamp: new Date(task.createdAt), turnIndex: 0, timeline: [],
                    ...(model ? { model } : {}),
                }],
            } as AIProcess);
            this.amendTask(task, { processId });
        });
    }

    /** Failed/cancelled execution does not pass through successful Ralph orchestration. */
    private async settleInterruptedRalphTask(task: QueuedTask, result: TaskExecutionResult): Promise<void> {
        // coc-server does this for the tasks of its queue (`services/ralph_follow.rs`).
        if (storeOwner('queue') === 'server') return;
        const payload = task.payload as unknown as ChatPayload;
        const ctx = payload.context?.ralph;
        const kind = getRalphTaskKind(ctx);
        const repair = isRalphFinalCheckRepairTurn(task.payload);
        // Ordinary follow-ups, submit and grilling keep their own lifecycle.
        if (task.type !== 'chat' || payload.mode !== 'ralph' || (payload.processId && !repair)
            || !ctx?.sessionId || kind === 'submit' || ctx.phase === 'grilling'
            || !payload.workspaceId || !this.dataDir) return;
        const processId = payload.processId ?? task.processId ?? toQueueProcessId(task.id);
        const process = await getProcessInfo(this.store, processId, payload.workspaceId);
        const cancelled = (this.cancelledTasks.has(task.id) && task.status !== 'failed')
            || (process?.metadata?.workspaceId === payload.workspaceId && process.status === 'cancelled');
        if (result.success && !cancelled) return;
        const journal = new RalphSessionStore({ dataDir: this.dataDir });
        const session = await journal.readSessionRecord(payload.workspaceId, ctx.sessionId);
        // A late step result cannot end a paused or explicitly stopped session.
        if (session?.phase === 'awaiting-input' || session?.phase === 'grilling'
            || session?.terminalReason === 'USER_STOPPED'
            || (session && session.currentIteration > (ctx.currentIteration ?? 1))) return;
        const check = ctx.finalCheck;
        if (check && !session?.completion) {
            const saved = session?.finalChecks?.find(item => item.checkIndex === check.checkIndex);
            // Only the current admitted checker (or its one repair) can end the
            // session. Completed checks and checks from an earlier loop are stale.
            if (!saved || !['queued', 'running'].includes(saved.status)
                || saved.sourceIteration !== check.sourceIteration || saved.loopIndex !== check.loopIndex
                || (session?.finalChecks?.at(-1)?.checkIndex !== check.checkIndex)
                || (saved.processId && saved.processId !== processId)
                || (repair ? !saved.repairAttempted : saved.taskId !== task.id)) return;
        }
        const record = await journal.recordCompletion(payload.workspaceId, ctx.sessionId, {
            reason: cancelled ? 'user-stopped' : check ? 'final-check-failed' : 'iteration-failed',
            processId, totalIterations: check?.sourceIteration ?? ctx.currentIteration ?? 1,
            completedAt: new Date().toISOString(),
        });
        if (check && !session?.completion) {
            // Independent completion is authoritative even if step metadata fails.
            await journal.upsertFinalCheckRecord(payload.workspaceId, ctx.sessionId, check.checkIndex, {
                status: 'failed', completedAt: record.completion!.completedAt,
            }).catch(error => {
                getLogger().warn(LogCategory.AI, `[Ralph] Failed to persist interrupted check metadata: ${error instanceof Error ? error.message : String(error)}`);
            });
        }
        const completion = record.completion!;
        this.broadcastRalphSessionComplete(payload.workspaceId, ctx.sessionId, completion.processId,
            completion.totalIterations, completion.reason);
    }

    /**
     * Chats with a provider turn running now, whatever their queue task says.
     * A chat continued after Stop, or one run without a queue task, still has
     * a live turn here. Synchronous: the restart record reads it on shutdown.
     */
    getLiveTurns(): Array<{ processId: string; provider: string }> {
        return [...this.inFlightTurns].map(([processId, turn]) => ({ processId, provider: turn.provider }));
    }

    forgetCancelled(taskId: string): void {
        this.cancelledTasks.delete(taskId);
    }

    /** Fires when the task is cancelled while it runs. */
    private stopSignal(taskId: string): AbortSignal {
        const stop = new AbortController();
        this.stops.set(taskId, stop);
        if (this.cancelledTasks.has(taskId)) {stop.abort();}
        return stop.signal;
    }

    cancel(taskId: string): void {
        this.cancelledTasks.add(taskId);
        this.stops.get(taskId)?.abort();
        // Abort the in-flight sendMessage turn (if any) so cancellation does
        // not depend on an sdkSessionId lookup. Follow-up tasks may carry an
        // auto-generated id that does not map back to a process id; that path
        // is covered by cancelProcess() aborting by process id directly.
        this.inFlightTurns.get(toQueueProcessId(taskId))?.controller.abort();
    }

    /**
     * Resolve the ISDKService for a provider so cancel/steer reach the same
     * service that ran the turn (codex/claude), not just the server
     * default. Falls back to the default aiService when the provider is
     * missing, the resolver is absent, or the resolver rejects the provider
     * (e.g. disabled mid-turn) — a best-effort abort against the default beats
     * doing nothing.
     */
    private getAiServiceForProvider(provider: string | undefined): ISDKService {
        const concreteProvider = resolveChatProvider(provider);
        if (concreteProvider && this.runtime.resolveAiServiceForProvider) {
            try {
                return this.runtime.resolveAiServiceForProvider(concreteProvider);
            } catch (err) {
                getLogger().debug(LogCategory.AI, `[Bridge] Falling back to default aiService for provider '${provider}': ${err instanceof Error ? err.message : String(err)}`);
            }
        }
        return this.aiService;
    }

    async cancelProcess(processId: string): Promise<void> {
        const taskId = isQueueProcessId(processId) ? toTaskId(processId) : undefined;
        // Route through QueueExecutor so both cancelledTasks sets are updated
        // and the queue slot is freed once the SDK abort propagates
        const queueExecutor = this.getQueueExecutorForControl('cancelProcess');
        if (queueExecutor && taskId) {
            queueExecutor.cancelTask(taskId);
        } else if (taskId) {
            this.cancelledTasks.add(taskId);
        }
        await this.abortTurn(processId);
    }

    async abortTurn(processId: string): Promise<void> {
        // Abort by process id as well: covers turns whose queue task id is
        // auto-generated (follow-up requeues) and turns that have not yet
        // persisted an sdkSessionId.
        this.inFlightTurns.get(processId)?.controller.abort();
        try {
            const proc = await getProcessInfo(this.store, processId);
            if (!proc) return;
            // The in-flight provider wins over the persisted binding: during a
            // cross-provider switch the binding still names the outgoing
            // provider until the target reports a session id. In that window
            // the persisted session id belongs to the *other* provider, so it
            // is not sent anywhere — the AbortController above is the stop.
            const binding = readActiveProviderSession(proc);
            const inFlight = this.inFlightTurns.get(processId);
            const provider = inFlight?.provider ?? resolveRecordedProvider(proc);
            const sessionId = !inFlight || inFlight.provider === binding.provider ? binding.sessionId : undefined;
            // coc-server ends the session of a turn it runs.
            if (sessionId && !inFlight?.server) { await this.getAiServiceForProvider(provider).softAbortSession(sessionId); }
        } catch (err) {
            getLogger().debug(LogCategory.AI, `[Bridge] Failed to abort SDK session for ${processId}: ${err instanceof Error ? err.message : String(err)}`);
            throw err;
        }
    }

    async isSessionAlive(_processId: string): Promise<boolean> { return true; }

    async steerProcess(processId: string, message: string, steeringId?: string, attachments?: Attachment[]): Promise<boolean | SteeringBoundary> {
        try {
            const proc = await getProcessInfo(this.store, processId);
            if (!proc) return false;
            // Files sent mid-turn (images) ride the steer so the model sees
            // them. A WSL workspace needs per-turn path translation the live
            // turn cannot do, so those messages queue as their own turn.
            if (attachments?.length && resolveWorkspaceExecutionContext(proc.workingDirectory).kind === 'wsl') return false;
            if (proc.metadata?.compaction?.state === 'queued' || proc.metadata?.compaction?.state === 'running') return false;
            if (this.queueManager?.getAll().some(task => task.processId === processId
                && task.payload.kind === 'compact' && ['queued', 'running'].includes(task.status))) return false;
            // SDK steering targets the already-running session; it cannot change
            // that live session's custom tool registry. The live turn wins: it
            // knows its session before the id is persisted, and during a
            // provider switch the persisted binding names the other provider.
            const inFlight = this.inFlightTurns.get(processId);
            const binding = readActiveProviderSession(proc);
            const sessionId = inFlight?.sessionId
                ?? (!inFlight || inFlight.provider === binding.provider ? binding.sessionId : undefined);
            if (!sessionId && !inFlight?.server) return false;
            const provider = inFlight?.provider ?? resolveRecordedProvider(proc);
            // A steered message never starts a turn, so it carries the open
            // posted questions itself, as a new turn's prompt does: the user
            // may be answering one of them here. Outgoing message only.
            const openQuestions = this.executors.getAskUserHandles(processId)?.offersAskUser
                ? buildOpenQuestionsBlock(proc.pendingAskUser) : undefined;
            const outgoing = openQuestions ? `${openQuestions}\n\n${message}` : message;
            if (inFlight?.server) return await inFlight.server.steer(processId, steeringId, outgoing, attachments);
            if (!sessionId) return false;
            const service = this.getAiServiceForProvider(provider);
            const dispatch = () => attachments?.length
                ? service.steerSession(sessionId, outgoing, attachments)
                : service.steerSession(sessionId, outgoing);
            if (steeringId !== undefined) {
                return await inFlight?.steer?.(steeringId, dispatch) ?? false;
            }
            return await dispatch();
        } catch (err) {
            getLogger().debug(LogCategory.AI, `[Bridge] Failed to steer session for ${processId}: ${err instanceof Error ? err.message : String(err)}`);
            return false;
        }
    }

    async stopBackgroundTasks(processId: string): Promise<boolean> {
        try {
            const turn = this.inFlightTurns.get(processId);
            if (!turn?.sessionId || turn.controller.signal.aborted) return false;
            const service = this.getAiServiceForProvider(turn.provider);
            return await service.stopBackgroundTasks?.(turn.sessionId) ?? false;
        } catch (err) {
            getLogger().debug(LogCategory.AI, `[Bridge] Failed to stop background tasks for ${processId}: ${err instanceof Error ? err.message : String(err)}`);
            return false;
        }
    }

    async answerAskUserQuestion(processId: string, questionId: string, answer: AskUserAnswerValue): Promise<boolean> {
        const handles = this.executors.getAskUserHandles(processId);
        if (!handles) return false;
        const proc = await getProcessInfo(this.store, processId);
        if (proc && !this.ownsProcess(proc)) return false;
        const resolved = handles.answerQuestion(questionId, answer);
        if (resolved) {
            await this.store.updateProcess(processId, { pendingAskUser: undefined });
        }
        return resolved;
    }

    async skipAskUserQuestion(processId: string, questionId: string): Promise<boolean> {
        const handles = this.executors.getAskUserHandles(processId);
        if (!handles) return false;
        const proc = await getProcessInfo(this.store, processId);
        if (proc && !this.ownsProcess(proc)) return false;
        const resolved = handles.skipQuestion(questionId);
        if (resolved) {
            await this.store.updateProcess(processId, { pendingAskUser: undefined });
        }
        return resolved;
    }

    async answerAskUserQuestions(processId: string, batchId: string, answers: AskUserAnswerInput[]): Promise<boolean> {
        const handles = this.executors.getAskUserHandles(processId);
        const proc = await getProcessInfo(this.store, processId);
        // Several batches can be open at once (posted ask_user calls); the
        // answer names the one it answers.
        const batch = (proc?.pendingAskUser ?? []).filter(question => question.batchId === batchId);
        if (!proc || batch.length === 0) return false;
        // A posted (detached) batch has no tool call waiting on it, even when a
        // later turn's handles are registered.
        const detached = batch[0].detached === true;

        // Live fast path (AC-07): a blocking batch (approval, sensitive-input)
        // whose in-memory resolver is still present. Resolve the awaiting
        // Promise directly; an already-answered batch returns false (→ 404).
        if (handles && !detached) {
            const resolved = handles.answerQuestions(answers);
            if (resolved) {
                await this.store.updateProcess(processId, { pendingAskUser: withoutBatch(proc.pendingAskUser, batchId) });
            }
            return resolved;
        }

        // Wake path (AC-01/AC-02): the batch was posted (detached), or its live
        // handles are gone after a restart. Persist the answer durably, clear
        // the answered batch (so the UI stops showing it and it can't be
        // double-submitted), and enqueue a resume turn.
        //
        // `pendingAskUser` is persisted in the shared ProcessStore, so a bridge
        // for a *different* repo sees a matching batch too. Without the
        // ownership test it would claim the answer and enqueue the resume onto
        // its own queue — the answer would surface under the wrong workspace
        // while the genuinely waiting turn hung forever.
        if (!this.ownsProcess(proc)) return false;
        return this.persistAndEnqueueAskUserResume(proc, batchId, answers);
    }

    /**
     * Convert an answer to a posted (or post-restart) batch into a durable
     * `pendingAskUserAnswer` record, clear the answered batch, and enqueue an
     * ask_user-resume follow-up task. Answers to several batches that land
     * before the resume turn starts are merged into one record, so the chat
     * wakes once with all of them. Returns false (→ 404) when the submission
     * does not validly answer the persisted batch.
     *
     * Precondition: the caller has confirmed this bridge owns `proc`
     * (see `ownsProcess`). The resume task is enqueued onto *this* bridge's
     * queue, so calling it from a foreign bridge runs the resumed turn under the
     * wrong repo.
     */
    private async persistAndEnqueueAskUserResume(
        proc: AIProcess,
        batchId: string,
        answers: AskUserAnswerInput[],
    ): Promise<boolean> {
        const record = buildPendingAskUserAnswerRecord(
            proc.pendingAskUser ?? [],
            batchId,
            answers,
            new Date().toISOString(),
        );
        if (!record) return false;
        const remaining = withoutBatch(proc.pendingAskUser, batchId);
        const batchQuestions = (proc.pendingAskUser ?? []).filter(question => question.batchId === batchId);
        const detached = batchQuestions[0]?.detached === true;
        // Skipping a detached batch needs no turn: nothing is waiting on it.
        if (detached && record.answers.every(entry => entry.skipped)) {
            await this.store.updateProcess(proc.id, { pendingAskUser: remaining });
            this.showNextAskUserBatch(proc.id, remaining);
            return true;
        }
        if (!this.queueManager) return false;

        // Persist the durable answer and clear the answered batch atomically so
        // a further restart resumes from the durable record and the batch
        // can't be re-submitted.
        const earlier = proc.pendingAskUserAnswer;
        if (batchQuestions.some(projectAccessOf)) {
            // Take the card down first, so a second tap can't add it twice.
            await this.store.updateProcess(proc.id, { pendingAskUser: remaining });
            await this.settleProjectAccess(batchQuestions, record.answers);
        }
        await this.store.updateProcess(proc.id, {
            pendingAskUserAnswer: earlier ? { ...record, answers: [...earlier.answers, ...record.answers] } : record,
            pendingAskUser: remaining,
        });
        // The answered card stays on its message, showing the picks.
        await noteAskUserAnswers(this.store, proc.id, notesFromAnswerRecord(batchId, record.answers), batchQuestions)
            .catch(err => getLogger().debug(LogCategory.AI, `[Bridge] Failed to note ask_user answers for ${proc.id}: ${err instanceof Error ? err.message : String(err)}`));
        this.showNextAskUserBatch(proc.id, remaining);

        // One queued resume consumes every merged answer.
        const queued = collectInFlightAskUserResumeProcessIds(this.queueManager.getQueued());
        if (!earlier || !queued.has(proc.id)) this.enqueueAskUserResumeTask(proc);
        return true;
    }

    /** Add the repos and folders the user allowed, and note on each answer what happened. */
    private async settleProjectAccess(questions: PendingAskUserQuestion[], answers: PendingAskUserAnswerEntry[]): Promise<void> {
        for (const entry of answers) {
            const question = questions.find(q => q.questionId === entry.questionId);
            const approval = question && projectAccessOf(question);
            if (!approval || entry.deferred) continue;
            if (entry.answer !== PROJECT_ACCESS_ALLOW) {
                entry.outcome = `the user did not allow it, so ${approval.name} was not added. Do not ask again unless the user wants it.`;
                continue;
            }
            try {
                const membership = this.runtime.getSendToConversationRuntime?.()?.projectMembership;
                if (!membership) throw new Error('project changes are not available on this server');
                await applyProjectAccess(membership, approval);
                entry.outcome = `${approval.name} is now in the project (${approval.readOnly ? 'read only' : 'read and write'}). It is already added; do not call add_project_repo for it.`;
            } catch (err) {
                entry.outcome = `the user allowed it, but adding ${approval.name} failed: ${err instanceof Error ? err.message : String(err)}. Tell the user.`;
            }
        }
    }

    /** After a batch is answered, show the next open one, or clear the card. */
    private showNextAskUserBatch(processId: string, remaining: PendingAskUserQuestion[] | undefined): void {
        if (!remaining) {
            this.store.emitProcessEvent(processId, { type: 'ask-user-cleared' });
            return;
        }
        const next = remaining[0].batchId;
        for (const question of remaining.filter(q => q.batchId === next)) {
            this.store.emitProcessEvent(processId, { type: 'ask-user', askUser: question });
        }
    }

    /** Enqueue (or re-enqueue) an ask_user-resume follow-up task for a process. */
    private enqueueAskUserResumeTask(proc: AIProcess): void {
        if (!this.queueManager) return;
        // Same task shape the startup re-enqueue routine builds, so submit-enqueue
        // and startup-re-enqueue behave identically. The placeholder prompt is
        // rebuilt from the durable pendingAskUserAnswer at execution time and is
        // never sent to the model.
        this.queueManager.enqueue(buildAskUserResumeTaskInput(proc));
    }

    /**
     * Resume a process whose durable `pendingAskUserAnswer` was persisted after
     * a restart. Rebuilds the synthesized answer message, appends it as a user
     * turn, and runs the follow-up against the persisted `sdkSessionId`. The
     * durable answer is consumed regardless of outcome so a further restart
     * can't re-enqueue an endless resume loop (AC-04/AC-05).
     */
    async resumePendingAskUser(
        processId: string,
        preparedSandbox?: import('@plusplusoneplusplus/coc-shared/coc').SandboxInfo,
        /** Runs the resumed turn; {@link executeFollowUp} unless coc-server does. */
        run: (message: string, mode: ChatMode) => Promise<void> = (message, mode) => this.executeFollowUp(processId, message, undefined, mode,
            undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, preparedSandbox),
    ): Promise<void> {
        const proc = await getProcessInfo(this.store, processId);
        const pending = proc?.pendingAskUserAnswer;
        if (!proc || !pending) {
            // Idempotent: the durable answer was already consumed by a prior
            // resume (e.g. a duplicate re-enqueue). Nothing to do.
            return;
        }

        const synthesized = buildAskUserResumeMessage(pending);

        // Append the synthesized answer as a user turn so the conversation shows
        // continuity, and flip the process back to running.
        await this.store.appendConversationTurn(
            processId,
            (turnIndex) => ({
                role: 'user' as const,
                content: synthesized,
                timestamp: new Date(),
                turnIndex,
                timeline: [],
            }),
            { additionalUpdates: { status: 'running' } },
        );

        try {
            // executeFollowUp resumes via the persisted sdkSessionId and, on a
            // non-strict failure, marks the process failed without throwing.
            // Keep the chat's own mode (an orchestrator runs in its own mode).
            await run(synthesized, normalizeChatMode(proc.metadata?.mode) ?? 'ask');
        } finally {
            const after = await getProcessInfo(this.store, processId);
            // Consume the durable answer in all cases, but not the answers that
            // came while the turn ran: their own task hands those over. On failure,
            // replace the raw provider error with a clear "couldn't resume" message (AC-05).
            const since = after?.pendingAskUserAnswer?.answers.slice(pending.answers.length) ?? [];
            await this.store.updateProcess(processId, {
                pendingAskUserAnswer: since.length > 0 ? { ...after!.pendingAskUserAnswer!, answers: since } : undefined,
                ...(after?.status === 'failed' ? { error: ASK_USER_RESUME_FAILED_MESSAGE } : {}),
            });
        }
    }

    async executeFollowUp(processId: string, message: string, attachments?: Attachment[], mode?: ChatMode, deliveryMode?: string, images?: string[], selectedSkillNames?: string[], model?: string, turnSource?: TurnSource, reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh', strictResumeSessionId?: string, options?: FollowUpTurnOptions, preparedSandbox?: import('@plusplusoneplusplus/coc-shared/coc').SandboxInfo): Promise<void> {
        return this.executors.followUpExecutor.executeFollowUp(processId, message, attachments, mode, deliveryMode, images, selectedSkillNames, model, turnSource, reasoningEffort, strictResumeSessionId, options, preparedSandbox);
    }

    /** Recover buffered work only when the recorded parent is idle and can continue. */
    async recoverPendingMessages(workspaceId: string, processId: string): Promise<void> {
        await this.dropStalePrRepairs(processId);
        await processOperationAdmission.runExclusive(processId, async () => {
            const proc = await getProcessInfo(this.store, processId);
            if (!proc || proc.metadata?.workspaceId !== workspaceId || !this.queueManager
                || !['completed', 'failed'].includes(proc.status)) return;
            if (hasLiveAskUser(proc.pendingAskUser) || proc.pendingAskUserAnswer) return;
            // Queue state wins over a stale terminal process snapshot. Recovery
            // admits only the head; subsequent turns use the normal lifecycle drain.
            if (this.queueManager.getAll().some(task => task.processId === processId
                && ['queued', 'running', 'cancelling'].includes(task.status))) return;
            // Terminal receipts may remain buffered after a failed removal.
            // Reconcile those first, stopping as soon as one live task exists.
            for (let remaining = proc.pendingMessages?.length ?? 0; remaining > 0; remaining--) {
                await this.drainPendingMessageAdmitted(processId);
                if (this.queueManager.getAll().some(task => task.processId === processId
                    && ['queued', 'running', 'cancelling'].includes(task.status))) break;
            }
        });
    }

    /**
     * Drain one pending message from the process store and enqueue it as a follow-up.
     * Called by the lifecycle runner after a task completes.
     *
     * Enqueues directly (not via requeueForFollowUp) because at this point the
     * parent task is still in the running map — QueueExecutor has not yet called
     * markCompleted. Using requeueForFollowUp would hit applyFollowUpToTask →
     * requeueFromHistory which fails for running tasks.
     */
    /** Auto-compact check after a completed response; never fails the turn. */
    private async checkAutoCompact(processId: string): Promise<void> {
        try {
            const queue = this.queueManager;
            if (!queue) return;
            // The conversation's own queue reserves automatic compaction directly
            // after this response, ahead of its queued successors.
            const active = (pid: string, compact: boolean) => queue.getAll().find(task =>
                (task.processId ?? task.payload.processId ?? toQueueProcessId(task.id)) === pid && (task.payload.kind === 'compact') === compact
                && (task.status === 'queued' || task.status === 'running'));
            const enqueue = async (input: Parameters<TaskQueueManager['enqueue']>[0]) => {
                // The finishing turn still owns its execution reservation. Insert
                // this boundary before its queued successors using durable edges;
                // priorities and UI reordering cannot move work across it.
                return queue.enqueue(input, { beforeQueuedProcessTasks: input.payload.kind === 'compact' });
            };
            await maybeAutoCompactAfterResponse(this.store, {
                enqueue, enqueueAdmitted: enqueue,
                getTask: id => queue.getTask(id),
                cancelQueuedTask: id => queue.getTask(id)?.status === 'queued' && queue.cancelTask(id),
                findCompactionTask: pid => active(pid, true),
                findTaskByProcessId: pid => active(pid, false),
            }, processId, undefined, readNativeCompactionSettings(this.dataDir));
        } catch (error) {
            getLogger().warn(LogCategory.AI, `[AutoCompact] Check failed for ${processId}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    /**
     * The running turn's agent is idle (only background tasks keep it open):
     * steer the chat's queued messages into it instead of leaving them behind
     * the tasks. Messages a steer cannot carry stay queued for the normal drain.
     */
    private async deliverPendingWhileIdle(processId: string, attempt = 0, turn = this.inFlightTurns.get(processId), refusal = { logged: false }): Promise<void> {
        // Only the turn that went idle may take these messages. Once it ended
        // (or another turn began), the normal drain owns them, in order.
        const sameTurn = () => !!turn && this.inFlightTurns.get(processId) === turn && !turn.controller.signal.aborted;
        if (!sameTurn()) return;
        try {
            let stillQueued = false;
            let queuedCount = 0;
            let status: string | undefined;
            await processOperationAdmission.runExclusive(processId, async () => {
                if (!sameTurn()) return;
                const delivered = await steerPendingMessagesWhileIdle({
                    store: this.store,
                    steer: (id, content, steeringId) => this.steerProcess(id, content, steeringId),
                    provider: turn!.provider,
                    onRefused: (id, messageId, reason) => {
                        refusal.logged = true;
                        getLogger().warn(LogCategory.AI, `[QueueExecutor] Idle steer refused for ${id} (message ${messageId}, attempt ${attempt + 1}): ${reason}`);
                    },
                }, processId);
                if (delivered > 0) {
                    getLogger().info(LogCategory.AI, `[QueueExecutor] Delivered ${delivered} queued message(s) to ${processId} while only background tasks were running`);
                }
                const current = await getProcessInfo(this.store, processId);
                const left = current?.pendingMessages?.[0];
                queuedCount = current?.pendingMessages?.length ?? 0;
                status = current?.status;
                stillQueued = !!left && canSteerPendingMessage(left, turn!.provider);
            });
            // A steer can be refused for a moment (the turn is settling, a send is
            // in flight). The idle signal fires once, so ask again a few times
            // while the same turn is still idle rather than leave the message queued.
            const wait = IDLE_DELIVERY_RETRY_MS[attempt];
            if (stillQueued && wait !== undefined && sameTurn() && isAgentIdleOnBackgroundTasks(processId)) {
                setTimeout(() => { void this.deliverPendingWhileIdle(processId, attempt + 1, turn, refusal); }, wait).unref?.();
            } else if (wait === undefined && queuedCount > 0 && !refusal.logged && sameTurn()) {
                // Nothing threw and no refusal was reported, yet the queue did not move.
                getLogger().warn(LogCategory.AI, `[QueueExecutor] Idle delivery left queued messages for ${processId} with no refusal reported: status=${status ?? 'unknown'}, provider=${turn!.provider}, hasSessionId=${!!turn!.sessionId}, queued=${queuedCount}`);
            }
        } catch (err) {
            getLogger().warn(LogCategory.AI, `[QueueExecutor] Could not deliver queued messages to idle ${processId}: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    /**
     * A steer that came before the turn's agent could take one (it takes
     * seconds to start) waits in the chat: ask again until it is in, instead of
     * leaving it behind the turn.
     */
    steerOnceStarted(processId: string, pendingMessageId: string): void {
        const until = Date.now() + EARLY_STEER_FOR_MS;
        this.earlySteers.add(pendingMessageId);
        let wait = 100;
        const ask = async (): Promise<boolean> => {
            const turn = this.inFlightTurns.get(processId);
            if (!turn || !(turn.sessionId || turn.server)) { return true; }
            // Those that came before this one for the same go first.
            await processOperationAdmission.runExclusive(processId, () => steerPendingMessagesWhileIdle({
                store: this.store,
                steer: (id, content, steeringId) => this.steerProcess(id, content, steeringId),
                provider: turn.provider,
                only: this.earlySteers,
            }, processId));
            wait = Math.min(wait * 2, 1_000);
            const proc = await getProcessInfo(this.store, processId);
            const message = proc?.pendingMessages?.find(({ id }) => id === pendingMessageId);
            return proc?.status === 'running' && !!message && canSteerPendingMessage(message, turn.provider);
        };
        const again = () => {
            setTimeout(() => {
                ask().then(waits => {
                    if (waits && Date.now() < until) { again(); } else { this.earlySteers.delete(pendingMessageId); }
                }, err => {
                    this.earlySteers.delete(pendingMessageId);
                    getLogger().warn(LogCategory.AI, `[QueueExecutor] Could not steer an early message into ${processId}: ${err instanceof Error ? err.message : String(err)}`);
                });
            }, wait).unref?.();
        };
        again();
    }

    /**
     * While this turn runs, steer in messages that have waited behind it for
     * longer than `queuedMessageSteer.afterMs`, so a turn that keeps working
     * for hours (an autonomous "keep going" turn) cannot hold a user's queued
     * message back until it ends. A short turn ends before the wait is over
     * and its queued messages become the next turn, as before. Messages a
     * steer cannot carry (images, files, skills, scheduling, reviews, another
     * provider), a compaction in progress and providers that cannot steer all
     * leave the queue to the normal drain.
     */
    private watchQueuedMessages(processId: string): void {
        const turn = this.inFlightTurns.get(processId);
        if (!turn) { return; }
        const sameTurn = () => this.inFlightTurns.get(processId) === turn && !turn.controller.signal.aborted;
        let refusalLogged = false;
        // Back off while the head stays stuck (a provider that cannot steer,
        // a long compaction) so a stuck queue does not cost a full read of
        // the chat every check.
        let wait = this.queuedMessageSteer.checkEveryMs;
        const check = async () => {
            if (!sameTurn()) { return; }
            try {
                const head = (await getProcessInfo(this.store, processId))?.pendingMessages?.[0];
                if (head && canSteerPendingMessage(head, turn.provider)
                    && Date.now() - Date.parse(head.createdAt) >= this.queuedMessageSteer.afterMs) {
                    let delivered = 0;
                    await processOperationAdmission.runExclusive(processId, async () => {
                        if (!sameTurn()) { return; }
                        delivered = await steerPendingMessagesWhileIdle({
                            store: this.store,
                            steer: (id, content, steeringId) => this.steerProcess(id, content, steeringId),
                            provider: turn.provider,
                            minAgeMs: this.queuedMessageSteer.afterMs,
                            onRefused: (id, messageId, reason) => {
                                if (refusalLogged) { return; }
                                refusalLogged = true;
                                getLogger().info(LogCategory.AI, `[QueueExecutor] Queued message ${messageId} for ${id} stays queued behind the running turn: ${reason}`);
                            },
                        }, processId);
                        if (delivered > 0) {
                            getLogger().info(LogCategory.AI, `[QueueExecutor] Steered ${delivered} queued message(s) into the long-running turn of ${processId}`);
                        }
                    });
                    wait = delivered > 0 ? this.queuedMessageSteer.checkEveryMs : Math.min(wait * 2, QUEUED_MESSAGE_MAX_CHECK_MS);
                }
            } catch (err) {
                getLogger().warn(LogCategory.AI, `[QueueExecutor] Could not steer queued messages into the running turn of ${processId}: ${err instanceof Error ? err.message : String(err)}`);
            }
            if (sameTurn()) { schedule(); }
        };
        const schedule = () => { setTimeout(() => { void check(); }, wait).unref?.(); };
        schedule();
    }

    private async drainPendingMessages(processId: string, _taskId: string): Promise<void> {
        await this.dropStalePrRepairs(processId);
        await processOperationAdmission.runExclusive(processId, async () => {
            const proc = await getProcessInfo(this.store, processId);
            if (proc?.status !== 'cancelled') await this.drainPendingMessageAdmitted(processId);
        });
    }

    /**
     * Drop buffered CI auto-fix requests that went out of date while the chat
     * was busy (newer push, PR merged or closed), so none runs as a turn.
     * With `only`, checks just that message and returns whether it was dropped.
     */
    private async dropStalePrRepairs(processId: string, only?: PendingMessage): Promise<boolean> {
        const judge = this.runtime.getTriggerInfra?.()?.manager;
        if (!judge) return false;
        if (only && !triggerWakeOf(only)) return false;
        return await dropStalePrRepairs(this.store, processId, judge, only ? [only.id] : undefined) > 0;
    }

    private async drainPendingMessageAdmitted(processId: string): Promise<void> {
        // Runs after every turn and usually finds nothing queued: check the
        // header first and read the turns only when there is a message to drain.
        const head = await getProcessInfo(this.store, processId);
        if (!head?.pendingMessages?.length) return;
        const proc = head.conversationTurns ? head : await this.store.getProcess(processId);
        if (!proc?.pendingMessages?.length) return;
        if (!this.queueManager) return;
        // Proved with Verus (coc-native rust/api-core, chat_delivery.rs): the
        // first message that is not obsolete runs, and only the obsolete ones
        // before it are dropped.
        const pending = proc.pendingMessages;
        // A message already steered into a turn is obsolete too: a copy left
        // in the queue must not run a second time as a new turn.
        const obsolete = pending.map(message => wasSteeredAlready(proc.conversationTurns, message));
        const next = nextPendingToDrain(obsolete, false);
        for (const message of pending.slice(0, next ?? pending.length)) {
            await this.store.removePendingMessage(processId, message.id);
        }
        if (next === undefined) return;
        const nextMsg: PendingMessage = pending[next];
        // Server-owned reviews use the receipt as both pending-message and task
        // ID. Reconcile a crash after enqueue but before pending-message removal.
        const receiptId = nextMsg.id === nextMsg.relayRequestId ? nextMsg.id : undefined;
        const accepted = receiptId ? this.queueManager.getTask(receiptId) : undefined;
        if (accepted) {
            if (accepted.processId !== processId || accepted.payload.relayRequestId !== receiptId
                || accepted.payload.workspaceId !== proc.metadata?.workspaceId) {
                throw new Error('Pending review receipt conflicts with another queue task');
            }
            await this.store.removePendingMessage(processId, nextMsg.id);
            return;
        }
        const deferred = pendingMessageTask(proc, nextMsg);
        if (this.queueManager.getTask(deferred.id!)) return;
        if (proc.metadata?.compaction?.state === 'queued' || proc.metadata?.compaction?.state === 'running'
            || this.queueManager.getAll?.().some(task => task.processId === processId
                && task.payload.kind === 'compact' && ['queued', 'running'].includes(task.status))) {
            this.queueManager.enqueue(deferred);
            return;
        }
        // The provider captured on the message wins over the conversation's
        // current metadata: a message accepted for one provider must drain on
        // that provider even if the conversation moved on in the meantime.
        const sessionProvider = resolveChatProviderOrDefault(
            nextMsg.provider ?? proc.metadata?.provider,
        );
        const binding = readActiveProviderSession(proc);
        const resolvedModel = resolveModelForProvider(sessionProvider, nextMsg.model);
        if (resolvedModel.coerced) {
            getLogger().warn(
                LogCategory.AI,
                `[QueueExecutor] Dropping buffered model '${resolvedModel.requestedModel}' for process ${processId} because provider '${sessionProvider}' does not support it; using provider default.`,
            );
        }

        // Append the deferred user turn at the correct position (after the
        // assistant response that just completed) before enqueuing the follow-up.
        const turnContent = nextMsg.displayContent ?? nextMsg.content;
        const turnSource = readAutomationTurnSource(nextMsg.context) ?? nextMsg.relayFrom;
        const requestId = nextMsg.relayRequestId ?? `pending:${nextMsg.id}`;
        const existingUserTurn = proc.conversationTurns?.find(turn => turn.role === 'user'
            && turn.relayRequestId === requestId);
        const appendedUserTurn = existingUserTurn ? { turn: existingUserTurn } : await this.store.appendConversationTurn(
            processId,
            (turnIndex) => ({
                role: 'user' as const,
                content: turnContent,
                timestamp: new Date(nextMsg.createdAt),
                turnIndex,
                relayRequestId: requestId,
                ...(turnSource ? { turnSource } : {}),
                timeline: [],
                ...(nextMsg.images ? { images: nextMsg.images } : {}),
                ...(nextMsg.pasteExternalized ? { pasteExternalized: true } : {}),
                ...(resolvedModel.model ? { model: resolvedModel.model } : {}),
                ...(normalizeChatMode(nextMsg.mode) ? { mode: normalizeChatMode(nextMsg.mode) } : {}),
                // Attribute the turn to the provider the message was accepted
                // for. A message buffered before provider routing existed has
                // none; leave it unattributed rather than guessing from the
                // conversation's current metadata. Buffering is same-provider
                // only, so a matching provider means the turn belongs to the
                // segment that is already active.
                ...turnProviderAttribution(
                    nextMsg.provider,
                    nextMsg.provider === binding.provider ? binding.segmentId : undefined,
                ),
            }),
        );

        // Enqueue follow-up first — only remove pending message after success
        // to prevent data loss if enqueue fails. Per-turn reasoning-effort
        // (captured when the message was buffered) is carried through to the
        // replayed task so the follow-up executor honours it.
        const pendingEffort = (nextMsg as { reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh' }).reasoningEffort;
        // Merge any carried follow-up context (e.g. trigger turnSource) with the
        // skills context so an automated buffered message keeps its source tag.
        const drainedContext: Record<string, unknown> = {
            ...(nextMsg.context ?? {}),
            ...(nextMsg.skillNames && nextMsg.skillNames.length > 0 ? { skills: nextMsg.skillNames } : {}),
        };
        try {
            this.queueManager.enqueue({
                ...(receiptId ? { id: receiptId } : {}),
                processId,
                type: 'chat',
                priority: deferred.priority,
                payload: {
                    kind: 'chat' as const,
                    processId,
                    ...(proc.metadata?.workspaceId ? { workspaceId: proc.metadata.workspaceId } : {}),
                    prompt: nextMsg.content,
                    relayRequestId: requestId,
                    ...(normalizeChatMode(nextMsg.mode) ? { mode: normalizeChatMode(nextMsg.mode) } : {}),
                    ...(resolvedModel.model ? { model: resolvedModel.model } : {}),
                    ...(nextMsg.provider ? { provider: nextMsg.provider } : {}),
                    ...(nextMsg.chatStyle ? { chatStyle: nextMsg.chatStyle } : {}),
                    // Cutoff for a reconstructed continuation: the index the
                    // deferred user turn just landed on, so history is quoted
                    // strictly before the message being drained.
                    ...(appendedUserTurn ? { historyCutoffTurnIndex: appendedUserTurn.turn.turnIndex } : {}),
                    ...(pendingEffort ? { reasoningEffort: pendingEffort } : {}),
                    ...(nextMsg.attachments ? { attachments: nextMsg.attachments } : {}),
                    ...(nextMsg.imageTempDir ? { imageTempDir: nextMsg.imageTempDir } : {}),
                    ...(nextMsg.images ? { images: nextMsg.images } : {}),
                    ...(nextMsg.fileAttachmentMeta ? { fileAttachmentMeta: nextMsg.fileAttachmentMeta } : {}),
                    ...(Object.keys(drainedContext).length > 0 ? { context: drainedContext } : {}),
                },
                config: deferred.config,
                displayName: nextMsg.content.trim().substring(0, 57) + (nextMsg.content.trim().length > 57 ? '...' : ''),
            });
        } catch (error) {
            const admitted = receiptId ? this.queueManager.getTask(receiptId) : undefined;
            if (!admitted || admitted.processId !== processId || admitted.payload.relayRequestId !== receiptId
                || admitted.payload.workspaceId !== proc.metadata?.workspaceId) throw error;
        }
        await this.store.removePendingMessage(processId, nextMsg.id);
    }
}

function getScheduleRunContext(context: ChatPayload['context'] | undefined): Record<string, unknown> | undefined {
    const scheduleContext: Record<string, unknown> = {};
    if (context?.scheduleId) scheduleContext.scheduleId = context.scheduleId;
    if (context?.scheduleRunId) scheduleContext.scheduleRunId = context.scheduleRunId;
    if (context?.scheduleParams) scheduleContext.scheduleParams = context.scheduleParams;
    return Object.keys(scheduleContext).length > 0 ? scheduleContext : undefined;
}

function getRalphCarryForwardContext(context: ChatPayload['context'] | undefined): AutoProviderRoutingContext | undefined {
    const carryForward: AutoProviderRoutingContext = {
        ...(getScheduleRunContext(context) ?? {}),
    };
    if (isAutoProviderRoutingRequested(context)) {
        carryForward.autoProviderRouting = context?.autoProviderRouting;
    }
    return Object.keys(carryForward).length > 0 ? carryForward : undefined;
}

/**
 * Determines whether a task should use the exclusive (serial) limiter or the shared (concurrent) limiter.
 *
 * Concurrency model:
 * - `run-workflow` tasks (including work items) → **exclusive** — serialized 1-at-a-time per repo queue.
 *   Work items must never run concurrently within the same workspace.
 * - `chat` tasks with `ask` mode (e.g. coc-chat sessions) → **shared** — up to
 *   `sharedConcurrency` (default 5) run concurrently. Multiple background-agent chat sessions
 *   are fully supported and process in parallel. Ralph grilling phase uses `mode='ask'`
 *   and stays in the shared lane.
 * - `chat` tasks with `autopilot` or `ralph` mode → **exclusive** — long-running autonomous
 *   agents that must not interleave with other exclusive tasks in the same repo queue.
 *   Ralph execution iterations carry `mode='ralph'`; serializing them prevents two ralph
 *   sessions (or a ralph session and an autopilot task) from concurrently mutating files
 *   in the same workspace.
 */
export function defaultIsExclusive(task: QueuedTask): boolean {
    if (task.payload.kind === 'compact') return false;
    // Chat has mode-dependent exclusivity
    if (isChatPayload(task.payload)) {
        const mode = (task.payload as any).mode;
        return mode === 'autopilot' || mode === 'ralph';
    }
    // All other types: look up from struct, default exclusive
    const def = getTaskDef(task.type);
    return def?.exclusive ?? true;
}

export function createQueueExecutorBridge(queueManager: TaskQueueManager, store: ProcessStore, options: QueueExecutorBridgeOptions = {}): { executor: QueueExecutor; bridge: QueueExecutorBridge } {
    const bridge = new CLITaskExecutor(store, options);
    bridge.setQueueManager(queueManager);
    const shouldAutoStart = options.autoStart !== false;
    const executor = createQueueExecutor(queueManager, bridge, {
        sharedConcurrency: options.sharedConcurrency ?? 5,
        exclusiveConcurrency: options.exclusiveConcurrency ?? 1,
        isExclusive: options.isExclusive ?? defaultIsExclusive,
        autoStart: false,
        initialDelayMs: options.initialDelayMs,
        dispatcher: options.dispatcher,
    });
    bridge.setQueueExecutor(executor);
    if (shouldAutoStart) {
        executor.start();
    }
    return { executor, bridge };
}

/** The open questions minus one answered batch, or undefined when none remain. */
function withoutBatch(pending: PendingAskUserQuestion[] | undefined, batchId: string): PendingAskUserQuestion[] | undefined {
    const remaining = (pending ?? []).filter(question => question.batchId !== batchId);
    return remaining.length > 0 ? remaining : undefined;
}

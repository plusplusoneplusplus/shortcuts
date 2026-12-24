/**
 * Chat Mode Base Executor
 *
 * Abstract base class for the AI chat-mode executors.
 * Owns the shared AI SDK call lifecycle: image handling, availability check, skill
 * resolution, tool-call capture, streaming, session cleanup, and output persistence.
 *
 * Subclasses implement `buildModeOptions()` to supply mode-specific params:
 * - agentMode (interactive | autopilot)
 * - systemMessage (mode-specific prompt restrictions)
 * - tools (follow-up suggestions or other injected tools)
 * - effectivePrompt (prompt with any mode-specific suffix appended)
 */

import * as os from 'os';
import * as path from 'path';
import { resolveTurnNativeCompaction, rememberClaudeContextWindow, turnEnvironmentVariables } from '../processes/auto-compact';
import type {
    AgentMode,
    Attachment,
    ISDKService,
    SDKInvocationResult,
    SendMessageOptions,
    SystemMessageConfig,
    TokenUsage,
} from '../../agents';
import type { ModelInfo } from '@plusplusoneplusplus/coc-shared';
import type {
    AIProcess,
    PendingAskUserQuestion,
    ProcessOutputEvent,
    ProcessStore,
    QueuedTask,
    TimelineItem,
    TurnSource,
} from '@plusplusoneplusplus/forge';
import type { DangerousCommandGuardOptions, Tool } from '../../agents';
import { buildDangerousCommandGuardWiring } from './dangerous-command-guard-wiring';
import { recordDangerousCommandDecision } from './dangerous-command-audit';
import {
    approveAllPermissions,
    resolveModelForProvider,
} from '../../agents';
import {
    getLogger,
    LogCategory,
} from '@plusplusoneplusplus/coc-core';
import {
    mergeConsecutiveContentItems,
    toQueueProcessId,
    type ConversationTurn,
    USER_STOP_INTERRUPTION_REASON,
    getProcessInfo,
} from '@plusplusoneplusplus/forge';
import { buildRalphGrillSuffix, rewriteLargePrompt } from '@plusplusoneplusplus/coc-native';
import { advanceActiveProviderSession, activeProviderSessionUpdate, turnProviderAttribution, resolveRecordedProvider } from '../processes/active-provider-session';
import type { ChatMode, ChatPayload, ChatProvider } from '../tasks/task-types';
import { normalizeChatModeOrDefault } from '../tasks/task-types';
import { saveImagesToTempFiles, cleanupTempDir, rehydrateImagesIfNeeded } from './image-store';
import { BaseExecutor } from './base-executor';
import { assertNoAskUserConflict } from '@plusplusoneplusplus/coc-native';
import { prependSelectedSkillsDirective, resolveSelectedSkillReferences } from '@plusplusoneplusplus/coc-native';
import { computeAssistantResponseOrdinal } from './turn-performance-tracker';
import { EMPTY_EXECUTOR_RUNTIME } from './executor-runtime-contracts';
import type { ChatExecutorRuntime } from './executor-runtime-contracts';
import { createFixedQueueRuntimeConfig } from '../queue/queue-runtime-config';
import type { QueueRuntimeConfig } from '../queue/queue-runtime-config';
import { resolveAutoFolderContext, suppressesAutoFolder, suppressesPlanSaveGuidance } from './auto-folder-utils';
import { buildChatTurnContext, type ChatTurnContext } from './chat-turn-context-builder';
import type { InteractiveAskUserHandles } from './process-session-registry';
import { readAutomationTurnSource } from '../processes/automation-turn-source';
import { isMessagingJobOrigin } from '@plusplusoneplusplus/coc-native';
import { sandboxExecutionPaths, executionSandbox } from '../sandboxes/sandbox-execution-path';
import type { SandboxInfo } from '@plusplusoneplusplus/coc-shared/coc';
import { formatResidualTasksStatus } from '@plusplusoneplusplus/coc-native';
import type { AskUserEmitControl, AskUserSSEPayload, AskUserToolDeps } from '../llm-tools/ask-user-tool';
import { closeAskUserQuestions } from '../llm-tools/ask-user-close';
import { noteAskUserAnswers } from '../llm-tools/ask-user-answers';
import type { SendToConversationRuntimeOptions } from '../llm-tools/send-to-conversation-tool';
import { buildChatModeDirective, buildChatTurnSystemMessage, prependChatModeDirective } from '@plusplusoneplusplus/coc-native';
import { loadChatModeInstructions, persistChatModeContextOnUserTurn } from './chat-mode-directive';
import { resolveChatTurnPolicy } from './chat-turn-policy-resolver';
import { ProviderModels } from './provider-models';
import { assertIncomingImageFiles, assertChatImageTransport, cleanupChatAttachmentTempDir } from './chat-image-policy';
import { assertCopilotImageModel, createToolCallLedger, getChatImageAttachments } from '@plusplusoneplusplus/coc-native';
import { chatImageIdsBlock } from '@plusplusoneplusplus/coc-native';
import { buildChatTurnSendOptions, buildMcpOAuthHandler } from './chat-turn-runner';
import { chatPluginDirectories } from '../plugins';
import { enabledSandboxPlugins } from '../sandboxes/sandbox-plugins';
import { resolveChatEnvironmentVariables } from '../environments/chat-environment';
import { resolveChatMcpServersForWorkspace } from './mcp-tool-enforcement';
import { resolveRepoGroupChatContext, appendRepoGroupContext, persistRepoGroupContextOnUserTurn } from '../workspaces/repo-group-chat-context';
import { resolveRemoteRepoRefsBlock, appendRemoteRepoRefs } from '@plusplusoneplusplus/coc-native';
import type { RepoGroupChatContext } from '@plusplusoneplusplus/coc-native';
import type { SystemOneAddonDeps } from './prompt-builder';
import type { CreatePullRequestToolDeps } from '../llm-tools/create-pull-request-tool';
import { OwnerScriptUnavailableError, runScriptWithOwnerTools, type OwnerScriptRunner, type OwnerScriptTools } from './owner-script-runner';
import { resolveReplyText } from '@plusplusoneplusplus/coc-native';
import type { ServerTurns } from './server-turns';
import { stoppedReplies } from './stopped-replies';
import { checkGoalWithChatModel, parseGoalCommand, runGoalRounds } from '../goal/goal-loop';
import type { AutoFolderContext } from '@plusplusoneplusplus/coc-native';
/** Log prefix for every line this executor writes. */
const CHAT_EXECUTOR_LOG_LABEL = '[ChatModeExecutor]';

// ============================================================================
// Types
// ============================================================================

/**
 * Re-exported from the runtime contract module so existing importers keep
 * working. New code should import it from `./executor-runtime-contracts`.
 */
export type { CronInfraDeps } from './executor-runtime-contracts';

export interface ChatModeExecutorOptions {
    /** Default working directory for AI sessions */
    workingDirectory?: string;
    /** Whether to auto-approve AI permission requests (default: true) */
    approvePermissions?: boolean;
    /** The AI service instance to use for sending messages */
    aiService: ISDKService;
    /**
     * Live configuration port for queue-owned settings (timeout, follow-up
     * suggestions, Ask User). Supplied by the server composition layer, where
     * it is backed by the authoritative `RuntimeConfigService`.
     *
     * When omitted, the three direct options below are folded into a fixed
     * adapter instead. That fallback never touches disk, so a caller without a
     * config service gets exactly the values it passed — never an unrelated
     * `~/.coc/config.yaml`.
     */
    queueConfig?: QueueRuntimeConfig;
    /** Default timeout in ms for tasks that do not specify their own timeoutMs. Ignored when `queueConfig` is supplied. */
    defaultTimeoutMs?: number;
    /** Default idle timeout in ms for AI turns. Ignored when `queueConfig` is supplied. */
    defaultIdleTimeoutMs?: number;
    /** Follow-up suggestions configuration. Ignored when `queueConfig` is supplied. */
    followUpSuggestions?: { enabled: boolean; count: number };
    /** Ask-user interactive tool configuration. Ignored when `queueConfig` is supplied. */
    askUser?: { enabled: boolean };
    /** Resolve skill configuration for a workspace */
    resolveSkillConfig: (
        wsId: string | undefined,
        workDir?: string,
        context?: { chatId?: string },
    ) => Promise<{ skillDirectories?: string[]; disabledSkills?: string[] }>;
    /** Resolve workspace ID for a root path */
    resolveWorkspaceIdForPath: (rootPath: string) => Promise<string>;
    /** Active AI provider. Used to detect provider mismatches on follow-up resume. */
    provider?: 'copilot' | 'codex' | 'claude' | 'freehand';
    /**
     * Late-bound runtime capabilities (cron, `send_message`, MCP OAuth,
     * the WebSocket server, the global system prompt, provider routing, the
     * turn-performance store and the shared abort registry).
     *
     * Passed by identity from the queue bridge through the executor registry,
     * so a capability added to the contract reaches every chat executor without
     * a per-field forwarding edit. Omitted entirely → every capability is
     * absent and the dependent tools are simply not offered.
     */
    runtime?: ChatExecutorRuntime;
}

/** Return type for the AI call result. */
export interface ChatModeExecutionResult {
    response: string;
    sessionId?: string;
    toolCalls?: unknown[];
    /** Merged timeline captured from the executor session before cleanup. */
    timeline: TimelineItem[];
    /** Follow-up suggestions emitted via suggest_follow_ups tool, if any. */
    pendingSuggestions?: string[];
    /** Token consumption data returned by the SDK, if available. */
    tokenUsage?: TokenUsage;
    /** Model that the provider actually used. Omitted means provider default. */
    effectiveModel?: string;
    /** Concrete provider that ran the turn, recorded on the assistant turn. */
    provider?: ChatProvider;
    /** Provider segment the turn ran in; absent when no session was reported. */
    segmentId?: string;
}

/** Mode-specific AI call parameters supplied by each concrete executor. */
export interface ChatModeAIOptions {
    agentMode: AgentMode | undefined;
    systemMessage: SystemMessageConfig | undefined;
    tools: Tool<unknown>[];
    /** Prompt with any mode-specific suffix already appended. */
    effectivePrompt: string;
    /** Built-in tool names to suppress for this session. */
    excludedTools?: string[];
    /** Pin the warm provider client (project orchestrator chats). */
    pinWarm?: boolean;
    /** Clean up resources (e.g. script MCP clients) after execution. */
    dispose?: () => void;
    /**
     * Dangerous-command guard wiring for this turn. Set by the ask-mode path,
     * which can ask the user. Autopilot and Ralph are explicitly
     * user-authorized and are not gated. Any other turn that leaves it out
     * refuses a dangerous command while the guard is on.
     */
    dangerousCommandGuard?: DangerousCommandGuardOptions;
}

/** What a turn's tools are built from (`buildTurnTools`). */
export interface TurnToolsInput {
    workspaceId: string | undefined;
    workingDirectory: string | undefined;
    /** The message; a `/browser` command in it turns browser mode on. */
    query: string;
    provider: ChatProvider;
    signal?: AbortSignal;
    /** The turn may change files, so it may open pull requests too. */
    writes: boolean;
    /** The messaging app's request this turn answers. */
    relayRequestId?: string;
    sessionCarriesHistory?: boolean;
    browserInputAllowed?: boolean;
    browserActivation?: boolean;
    askUser: Parameters<ChatBaseExecutor['buildAskUserWiring']>[1];
    /** `coc-server` writes the turn's timeline: its tools note there what they did. */
    timelineElsewhere?: boolean;
}

/** A turn `coc-server` asks the tools of. */
export interface TurnToolsRequest {
    chatId: string;
    taskId: string;
    /** The chat's first message. */
    first: boolean;
    payload: ChatPayload;
    provider: ChatProvider;
    mode: ChatMode;
    workingDirectory: string | undefined;
    sessionCarriesHistory: boolean;
}

export interface OpenTurnTools {
    context: Pick<ChatTurnContext, 'tools' | 'parts' | 'dispose'>;
    /** Asks the user on a card of the chat; a card the turn's end takes away is a `deny`. */
    askApproval: NonNullable<InteractiveAskUserHandles['askApproval']>;
    close: () => Promise<void>;
}

export type OwnToolsTurn = Pick<TurnToolsInput, 'query' | 'provider' | 'signal' | 'timelineElsewhere'>;

/** The tools of a first message whose kind of chat does not get the standard ones. */
export interface OwnTools {
    tools: Tool<unknown>[];
    toolGuidance: string;
    parts?: ChatTurnContext['parts'];
    dispose?: () => void;
}

// ============================================================================
// ChatBaseExecutor
// ============================================================================

export abstract class ChatBaseExecutor extends BaseExecutor {
    protected readonly approvePermissions: boolean;
    protected defaultWorkingDirectory?: string;
    protected readonly aiService: ISDKService;
    /**
     * Configuration port for the queue-owned settings below. Held by identity,
     * never snapshotted, so an admin edit reaches the next turn without a
     * restart.
     */
    protected readonly queueConfig: QueueRuntimeConfig;
    /**
     * Live reads of the queue-owned settings. These are accessors rather than
     * fields so every call site — here and in the ten subclasses — resolves the
     * value at the point it takes effect (turn build / execution start) instead
     * of at construction. All three are classified `live` in
     * `admin-setting-definitions.ts`.
     */
    protected get defaultTimeoutMs(): number { return this.queueConfig.getDefaultTimeoutMs(); }
    protected get defaultIdleTimeoutMs(): number { return this.queueConfig.getDefaultIdleTimeoutMs(); }
    protected get followUpSuggestions(): { enabled: boolean; count: number } { return this.queueConfig.getFollowUpSuggestions(); }
    protected get askUser(): { enabled: boolean } { return this.queueConfig.getAskUser(); }
    /**
     * CoC-managed plugin folders for a chat turn, or `undefined` while the
     * `plugins.enabled` flag is off (the provider then loads as before).
     * Project = the chat's workspace; chat = its process id.
     */
    protected async resolveChatPluginDirectories(
        provider: ChatProvider,
        workspaceId: string | undefined,
        processId: string,
    ): Promise<string[] | undefined> {
        const forwarded = await enabledSandboxPlugins(this.dataDir ?? path.join(os.homedir(), '.coc'), workspaceId, processId);
        if (forwarded) {
            if (!this.queueConfig.getPlugins().enabled) {
                throw new Error('Remote sandbox plugins require plugins.enabled on this server');
            }
            if (provider !== 'claude' && provider !== 'copilot') return undefined;
            return forwarded.plugins.filter(plugin => plugin.manifest.providers.includes(provider)).map(plugin => plugin.dir);
        }
        if (!this.queueConfig.getPlugins().enabled) return undefined;
        return chatPluginDirectories(
            this.dataDir ?? path.join(os.homedir(), '.coc'),
            provider,
            { projectId: workspaceId, chatId: processId },
            err => getLogger().warn(LogCategory.AI, `[ChatModeExecutor] Could not read CoC plugins; loading none: ${err instanceof Error ? err.message : String(err)}`),
        );
    }
    /** The chat's saved-environment variables (sandbox's environment, else its project's). */
    protected async resolveChatEnvironmentVariables(workspaceId: string | undefined): Promise<Record<string, string> | undefined> {
        if (!this.dataDir) return undefined;
        return resolveChatEnvironmentVariables(this.store, this.dataDir, workspaceId);
    }
    /** The `dangerousCommandGuard.enabled` admin flag, read per turn. */
    protected get dangerousCommandGuardEnabled(): boolean { return this.queueConfig.getDangerousCommandGuard().enabled; }
    protected readonly resolveSkillConfigFn: (
        wsId: string | undefined,
        workDir?: string,
        context?: { chatId?: string },
    ) => Promise<{ skillDirectories?: string[]; disabledSkills?: string[] }>;
    protected readonly resolveWorkspaceIdForPathFn: (rootPath: string) => Promise<string>;
    /**
     * Late-bound runtime capabilities, held by identity. Always defined —
     * {@link EMPTY_EXECUTOR_RUNTIME} when the caller supplied none — so call
     * sites read `this.runtime.getX?.()` without a second optional hop.
     */
    protected readonly runtime: ChatExecutorRuntime;
    /** Active AI provider — used to guard against provider mismatches on follow-up resume. */
    protected readonly provider: 'copilot' | 'codex' | 'claude' | 'freehand';
    private readonly providerModels: ProviderModels;

    constructor(store: ProcessStore, options: ChatModeExecutorOptions, dataDir?: string) {
        super(store, dataDir);
        this.approvePermissions = options.approvePermissions !== false;
        this.defaultWorkingDirectory = options.workingDirectory;
        this.aiService = options.aiService;
        this.providerModels = new ProviderModels(options.aiService);
        // A caller that supplies no port keeps exactly the values it passed.
        // `askUser` stays opt-in here (rather than following DEFAULT_CONFIG)
        // because a caller with no config service has not enabled the feature.
        this.queueConfig = options.queueConfig ?? createFixedQueueRuntimeConfig({
            defaultTimeoutMs: options.defaultTimeoutMs,
            defaultIdleTimeoutMs: options.defaultIdleTimeoutMs,
            followUpSuggestions: options.followUpSuggestions,
            askUser: options.askUser ?? { enabled: false },
        });
        this.resolveSkillConfigFn = options.resolveSkillConfig;
        this.resolveWorkspaceIdForPathFn = options.resolveWorkspaceIdForPath;
        this.runtime = options.runtime ?? EMPTY_EXECUTOR_RUNTIME;
        this.provider = options.provider ?? 'copilot';
        this.getTurnPerformanceRecorder = this.runtime.getTurnPerformanceStore;
    }

    rebindWorkingDirectory(workingDirectory: string): void {
        this.defaultWorkingDirectory = workingDirectory;
    }

    /**
     * Register this turn in the shared bridge registry (when wired) so a cancel
     * can abort the in-flight `sendMessage` before any `sdkSessionId` exists,
     * and so the bridge aborts against `provider` — the provider this turn is
     * really being sent to, which during a cross-provider switch is not yet the
     * provider persisted on the process. Always returns a controller so the
     * signal can be passed to the SDK unconditionally. `server` runs the turn
     * when it is coc-server's.
     */
    protected registerTurnAbortController(
        processId: string,
        provider: ChatProvider,
        server?: ServerTurns,
        /** What the stopped reply records beyond its text, as the turn's own reply does. */
        attribution?: () => Partial<ConversationTurn>,
        /** The queue task the turn runs for. */
        taskId?: string,
    ): AbortController {
        const controller = new AbortController();
        // A new turn is new work: drop any status line (intent, todo step,
        // tool activity, "reply finished, still running") an earlier turn or
        // a server restart left behind.
        this.clearLiveStatus(processId, true);
        this.runtime.inFlightTurns?.set(processId, {
            provider,
            controller,
            ...(server ? { server } : {}),
            steer: (steeringId, dispatch) => controller.signal.aborted
                ? Promise.resolve(false)
                : this.steerRunningTurn(processId, steeringId, dispatch),
        });
        if (!server) {stoppedReplies().begin(processId, { controller, task: taskId }, this.stoppedReplyWriter(processId, attribution));}
        this.runtime.onTurnStarted?.(processId);
        return controller;
    }

    /** Messages queued for the chat go in now: the agent is idle, only background tasks run. */
    protected override onBackgroundAgentIdle(processId: string): void {
        this.runtime.onAgentIdle?.(processId);
    }

    /** Record the live session of this turn so a steer can reach it before the id is persisted. */
    protected noteTurnSession(processId: string, controller: AbortController, sessionId: string): void {
        const turn = this.runtime.inFlightTurns?.get(processId);
        if (turn?.controller === controller) turn.sessionId = sessionId;
    }

    /** Remove this turn unless a newer turn has already replaced it. */
    protected releaseTurnAbortController(processId: string, controller: AbortController): void {
        if (this.runtime.inFlightTurns?.get(processId)?.controller === controller) {
            this.runtime.inFlightTurns.delete(processId);
            stoppedReplies().done(processId, { controller });
        }
    }

    /**
     * Resolve the admin-configured global system prompt for injection into a
     * user-facing agent session. Reads live from RuntimeConfigService via the
     * injected callback so admin edits apply without a restart. Returns
     * `undefined` when unset so the default path is inert.
     */
    protected resolveGlobalSystemPrompt(): string | undefined {
        return this.runtime.getGlobalSystemPrompt?.();
    }

    /**
     * Whether this executor's turns should keep the provider client process warm
     * after a clean completion (warm-client keep-alive). Interactive chat-process
     * turns (manual ask, queued follow-up, autopilot, ralph) opt in so the next
     * turn reuses a live process; one-shot background executors
     * (task-generation, note-create, resolve-comments) inherit the cold default so
     * they never hold a child process past their single run. The SDK service only
     * acts on this for providers that can stay warm (Copilot/Codex); Claude
     * ignores it and stays cold. Default: cold.
     */
    protected keepClientWarm(): boolean {
        return false;
    }

    /**
     * Resolve the ISDKService to use for a given provider.
     * Uses the injected resolveAiServiceForProvider callback when present;
     * otherwise falls back to this.aiService (backward-compatible test path).
     * In production, resolveAiServiceForProvider is always provided by the server
     * and performs live enablement + registry lookup.
     */
    protected getAiServiceForProvider(provider: ChatProvider): ISDKService {
        if (this.runtime.resolveAiServiceForProvider) {
            return this.runtime.resolveAiServiceForProvider(provider);
        }
        // Fallback: use the default aiService injected at construction time.
        // This preserves backward compatibility for tests that inject aiService
        // directly without the resolveAiServiceForProvider callback.
        // In production, resolveAiServiceForProvider is always injected.
        return this.aiService;
    }

    /** Run a script with any chat's unattended CoC tools, narrowed to `allowTools`. No provider turn starts. */
    readonly runOwnerScript: OwnerScriptRunner = async ({ workspaceId, processId, code, state, allowTools, signal, includeMcpTools, completeMcpResults, toolOperation }) => {
        signal?.throwIfAborted();
        const owner = await getProcessInfo(this.store, processId, workspaceId);
        signal?.throwIfAborted();
        if (!this.dataDir || owner?.id !== processId || owner.type !== 'chat'
            || owner.metadata?.workspaceId !== workspaceId || owner.archived) {
            throw new OwnerScriptUnavailableError();
        }
        return runScriptWithOwnerTools({
            code, state, allowTools, signal, includeMcpTools, completeMcpResults, toolOperation,
            ownerTools: this.buildOwnerScriptTools(owner, workspaceId, this.dataDir),
        });
    };

    /** The owner chat's capabilities as an unattended background turn would get them. */
    private buildOwnerScriptTools(owner: AIProcess, workspaceId: string, dataDir: string): OwnerScriptTools {
        const provider = resolveRecordedProvider(owner) ?? this.provider;
        const workingDirectory = owner.workingDirectory ?? this.defaultWorkingDirectory;
        const cron = this.buildCronToolDeps(owner.id);
        return {
            dataDir, store: this.store,
            workspaceId, processId: owner.id, workingDirectory,
            followUpSuggestions: this.followUpSuggestions,
            enqueueChat: this.runtime.getEnqueueChat?.(),
            launchRalph: this.runtime.getLaunchRalph?.(),
            sendMessage: this.runtime.getSendMessage?.(),
            sendToConversationRuntime: this.runtime.getSendToConversationRuntime?.(),
            scheduleWakeup: cron.scheduleWakeup, cronTools: cron.cronTools,
            systemOne: this.buildSystemOneDeps(owner.id, workspaceId, workingDirectory),
            kustoRuntime: this.runtime.getKustoRuntime?.(),
            canvasExtensionRuntime: this.runtime.getCanvasExtensionRuntime?.(),
            browserRuntime: this.runtime.getBrowserControlRuntime?.(),
            browserState: this.runtime.getBrowserToolState?.(),
            includeToolScripting: provider !== 'codex',
        };
    }

    /**
     * Build per-request cron tool deps from the late-bound cron infrastructure.
     * Returns `scheduleWakeup` deps (always) and `cronTools` deps (always,
     * but gated by skill activation in buildChatTurnContext).
     */
    protected buildCronToolDeps(processId: string): {
        scheduleWakeup?: import('../llm-tools/cron-tools').WakeupToolDeps;
        cronTools?: import('../llm-tools/cron-tools').CronToolDeps;
    } {
        const infra = this.runtime.getCronInfra?.();
        if (!infra) return {};
        return {
            scheduleWakeup: {
                executor: infra.executor,
                processId,
                resolveWorkspaceId: infra.resolveWorkspaceId,
                enqueueWakeup: infra.enqueueWakeup,
            },
            cronTools: {
                store: infra.store,
                executor: infra.executor,
                processId,
                resolveWorkspaceId: infra.resolveWorkspaceId,
                emit: infra.emit,
            },
        };
    }

    /**
     * Build `system_one` deps: the shared decision service plus a tool-call
     * ledger bound to this process only. Undefined (tool not offered) when the
     * decision service or working directory is missing.
     */
    protected buildSystemOneDeps(
        processId: string,
        workspaceId: string | undefined,
        workingDirectory: string | undefined,
    ): SystemOneAddonDeps | undefined {
        const service = this.runtime.getDecisionService?.();
        if (!service || !workingDirectory) return undefined;
        return {
            service,
            workingDirectory,
            getLedger: () => createToolCallLedger({
                getLiveTimeline: () => this.getTimelineBuffer(processId),
                getStoredTurns: async () => (await this.store.getProcess(processId, workspaceId))?.conversationTurns,
            }),
        };
    }

    /**
     * Build `create_pull_request` deps for a write-capable turn. Callers pass
     * the result only in autopilot/Ralph turns; ask mode never gets the tool.
     * Undefined when the chat has no workspace.
     */
    protected buildCreatePullRequestDeps(
        processId: string,
        workspaceId: string | undefined,
        workingDirectory: string | undefined,
    ): CreatePullRequestToolDeps | undefined {
        if (!workspaceId) return undefined;
        return {
            workspaceId, processId, workingDirectory, store: this.store, dataDir: this.dataDir,
            getCreateTrigger: () => this.runtime.getTriggerInfra?.()?.createTrigger,
            autoRepairProjectThreads: () => this.runtime.getTriggerInfra?.()?.autoRepairProjectThreads?.() ?? true,
        };
    }

    protected async getModelMetadataForReasoning(
        modelId: string | undefined,
        provider?: ChatProvider,
        service?: ISDKService,
    ): Promise<ModelInfo | undefined> {
        return this.providerModels.forTurn(provider ?? 'copilot', service, modelId);
    }

    protected async assertChatImageModel(
        provider: ChatProvider,
        service: ISDKService,
        modelId: string | undefined,
        attachments: readonly Attachment[] | undefined,
    ): Promise<void> {
        if (provider !== 'copilot' || !getChatImageAttachments(attachments).length) return;
        // Use this provider's service, never the shared default-provider cache:
        // its catalog may belong to a different provider with the same model ID.
        const model = modelId ? await this.providerModels.inCatalog(provider, service, modelId) : undefined;
        assertCopilotImageModel(modelId, model);
    }

    // ========================================================================
    // Template method — subclasses provide mode-specific AI options
    // ========================================================================

    /**
     * Build mode-specific AI call options: agent mode, system message, tools,
     * and the final effective prompt (with any mode suffix appended).
     */
    protected abstract buildModeOptions(
        task: QueuedTask,
        prompt: string,
        workingDirectory: string | undefined,
        signal?: AbortSignal,
    ): Promise<ChatModeAIOptions>;

    // ========================================================================
    // Shared helper — auto-folder context (used by ask mode)
    // ========================================================================

    /**
     * Resolve the target root directory and list existing sub-folders.
     *
     * Ask mode uses `notes/Plans/` (auto-created) so generated plans land in
     * the Notes tab rather than the Tasks tree. All other modes use tasks root.
     */
    protected async buildAutoFolderContext(
        workingDirectory: string,
        workspaceId?: string,
        mode: 'ask' = 'ask',
    ): Promise<AutoFolderContext> {
        return resolveAutoFolderContext({
            dataDir: this.dataDir,
            workingDirectory,
            workspaceId,
            mode,
            resolveWorkspaceIdForPath: this.resolveWorkspaceIdForPathFn,
        });
    }

    // ========================================================================
    // Turn scaffolding — shared by both chat turn paths
    // ========================================================================

    /**
     * Apply the prompt decorations both chat turn paths share: the
     * selected-skills directive, the repo-group member listing, and the
     * remote repo references (`#repo@server`, see coc-native `remote-repo-refs.ts`).
     *
     * The skills directive always rides the prompt (it names the skills the
     * user picked for *this* message). The repo-group listing is conditional,
     * and that is the one real difference between the paths — so the decision
     * is an input, not a branch in here:
     *
     * - First turn: always. It opens a new SDK session, which is exactly the
     *   case a follow-up re-injects for.
     * - Follow-up: only when the session cannot already hold the block — see
     *   `shouldInjectRepoGroupContext`.
     *
     * Also records the injection on the user turn, so the chat's disclosure
     * never claims the model was told something it was not.
     *
     * The mode directive is deliberately not handled here: the two paths decide
     * whether to send one very differently, and they prepend it at different
     * points. It commutes with this decoration (one prepends, one appends), so
     * a caller may apply it before or after.
     */
    protected async decorateChatTurnPrompt(input: {
        processId: string;
        prompt: string;
        workspaceId: string | undefined;
        selectedSkillNames: string[] | undefined;
        skillDirectories?: string[];
        disabledSkills?: string[];
        /**
         * Whether the resolved repo-group listing rides this turn's prompt.
         * Receives the resolved context so a follow-up can consult it.
         */
        shouldInjectRepoGroup: (context: RepoGroupChatContext | undefined) => boolean;
        /** This turn's image data URLs; their ids ride the prompt so the agent can forward them. */
        images?: readonly unknown[];
    }): Promise<{
        prompt: string;
        /**
         * The resolved context, injected or not. Member roots are granted as
         * `additionalDirectories` on *every* turn — that is a permission
         * option, not conversation state.
         */
        repoGroupContext: RepoGroupChatContext | undefined;
    }> {
        const withSkills = prependSelectedSkillsDirective(
            input.prompt,
            input.selectedSkillNames,
            resolveSelectedSkillReferences(
                input.selectedSkillNames,
                input.skillDirectories,
                input.disabledSkills,
            ),
        );

        const repoGroupContext = await resolveRepoGroupChatContext(
            this.store,
            this.dataDir,
            input.workspaceId,
        );
        const injectedRepoGroupContext = input.shouldInjectRepoGroup(repoGroupContext)
            ? repoGroupContext
            : undefined;
        await persistRepoGroupContextOnUserTurn(this.store, input.processId, injectedRepoGroupContext);

        // `#repo@server` handles from the composer's `#` picker: tell the model
        // which remote repos the user means. Scanned on the user's own text, so
        // a follow-up that does not mention one pays nothing.
        const remoteRepoRefs = await resolveRemoteRepoRefsBlock(
            this.runtime.getSendToConversationRuntime?.()?.workspaceDirectory,
            input.prompt,
        );

        return {
            prompt: appendRemoteRepoRefs(appendRepoGroupContext(withSkills, injectedRepoGroupContext), remoteRepoRefs)
                + chatImageIdsBlock(input.images),
            repoGroupContext,
        };
    }

    /**
     * Open a chat turn: clear the previous turn's streaming state, register the
     * flush handler that drains a partial turn if the process is stopped, and
     * start TTFT/TPS timing before any output can arrive.
     *
     * `enqueuedAt` is the queue-enqueue timestamp, supplied only by the
     * first-turn path (a follow-up is dispatched directly and has no queue
     * wait to reconstruct).
     */
    protected beginChatTurn(processId: string, opts: { enqueuedAt?: number } = {}): void {
        this.resetSessionStreamingState(processId);
        this.store.registerFlushHandler?.(
            processId,
            () => this.flushConversationTurn(processId, true),
            () => this.liveStreamingTurn(processId),
        );
        this.turnPerformance.begin(processId, opts);
    }

    /**
     * Close a chat turn. Runs from the `finally` of both paths, so every step
     * must be safe on the success, error, and abort paths alike.
     *
     * Order matters: the output buffer is read before `cleanupSession` drops
     * it, and the flush handler is unregistered before the final persist so a
     * late stop cannot re-enter a half-torn-down session.
     */
    protected async finalizeChatTurn(
        processId: string,
        opts: {
            controller: AbortController;
            /** `ChatModeAIOptions.dispose` / `ChatTurnContext.dispose`. */
            dispose?: () => void;
            workspaceId?: string;
            /** Temp dir holding decoded image attachments, if this turn made one. */
            imageTempDir?: string;
            attachments?: readonly Attachment[];
            images?: readonly unknown[];
            /** False when the turn settled before its images passed the image policy. */
            imagesAccepted?: boolean;
            /** Cleanup for a prompt rewritten to a paste file, if any. */
            pasteCleanup?: () => void;
            logLabel: string;
        },
    ): Promise<void> {
        this.releaseTurnAbortController(processId, opts.controller);
        // Timing state is settled on both success and error paths; this is
        // a leak guard for throws that bypass both settles.
        this.turnPerformance.abandon(processId);
        // Background tasks cannot outlive the turn; drop the replay snapshot
        // on every exit path, including a drain-cap abort that never settles.
        // Tell live viewers too: a Stop must not leave "Waiting for background
        // tasks" and its task list on screen.
        if (this.backgroundTasks.get(processId)) {
            this.backgroundTasks.clear(processId);
            try {
                this.store.emitProcessEvent(processId, {
                    type: 'background-tasks',
                    backgroundAgents: [],
                    backgroundShells: [],
                    backgroundTotalActive: 0,
                    backgroundWaitingForDrain: false,
                });
            } catch {
                // Non-fatal
            }
        }
        // An idle chat is doing nothing: its intent or tool line is stale.
        // Unless a command the agent started still runs: say so instead.
        const commands = this.backgroundCommands.get(processId);
        if (commands.length > 0) this.writeResidualLiveStatus(processId, formatResidualTasksStatus(commands));
        else this.clearLiveStatus(processId);
        // Rejected images never reached the provider, so no child can need them.
        if (opts.imagesAccepted) cleanupChatAttachmentTempDir(opts.imageTempDir, opts.attachments, opts.images);
        else if (opts.imageTempDir) cleanupTempDir(opts.imageTempDir);
        if (opts.pasteCleanup) { opts.pasteCleanup(); }
        opts.dispose?.();
        // A turn that ended on its own can leave a question open: a Codex
        // code-mode `exec` returns before the user answers and the model ends
        // the turn. Keep such questions (detached) so the answer starts a
        // resume turn. Stop cancels them.
        const keepQuestions = !opts.controller.signal.aborted
            && this.getAskUserHandles(processId)?.hasPending?.() === true;
        this.cancelAskUserHandles(processId);
        try {
            await this.settlePendingAskUserAtTurnEnd(processId, keepQuestions);
        } catch (err) {
            getLogger().debug(
                LogCategory.AI,
                `${opts.logLabel} Failed to clear pending ask-user for ${processId}: ${err instanceof Error ? err.message : String(err)}`,
            );
        }
        const buffer = this.getOutputBuffer(processId);
        this.cleanupSession(processId);
        this.store.unregisterFlushHandler?.(processId);
        await this.persistOutput(processId, buffer, opts.workspaceId);
    }

    /**
     * Build the `askUser` block passed to `buildChatTurnContext`.
     *
     * Shared by the ask, autopilot, and follow-up paths so the `ask_user` tool
     * is registered identically in every chat mode. That constancy is the
     * point: the tool block is serialized before `system` and `messages`, so a
     * one-tool difference between modes invalidates the whole conversation's
     * prefix cache when a user toggles the mode pill mid-chat.
     *
     * Mode never gates registration. Only `isInteractive` varies, and it is
     * evaluated at call time, so the schema stays byte-identical.
     */
    /**
     * `send_message` runtime for one turn. A turn a WhatsApp/Teams
     * connector started (located through the ask_user relay's connector
     * receipts) records its origin on chats it hands off, so they post
     * completion notices back. Mirrored desktop turns use their captured,
     * request-scoped origin without changing process-wide metadata.
     */
    protected sendToConversationRuntimeFor(
        processId: string, requestId: string | undefined, workspaceId?: string,
    ): SendToConversationRuntimeOptions | undefined {
        const runtime = this.runtime.getSendToConversationRuntime?.();
        if (!runtime || !requestId) return runtime;
        return {
            ...runtime,
            messagingOrigin: () => this.runtime.getAskUserQuestionRelay?.()?.locateOrigin?.({
                processId, requestId, ...(workspaceId ? { workspaceId } : {}),
            }),
        };
    }

    protected buildAskUserWiring(
        processId: string,
        opts: {
            computeTurnIndex: () => number;
            isInteractive?: () => boolean;
            /**
             * Connector request id, read when questions are emitted. Handed-off
             * jobs use their persisted messagingOrigin even without a request
             * receipt; approvals never leave the dashboard.
             */
            questionRelayRequestId?: () => string | undefined;
        },
    ): { enabled: boolean; deps: AskUserToolDeps } {
        /** Where a card also goes, when a messaging app started the turn or the job. */
        const relayOf = (process: AIProcess | undefined, questions: AskUserSSEPayload[]) => {
            const origin = isMessagingJobOrigin(process?.metadata?.messagingOrigin)
                ? process.metadata.messagingOrigin : undefined;
            const requestId = opts.questionRelayRequestId?.() ?? (origin ? questions[0]?.batchId : undefined);
            return { origin, requestId, relay: this.runtime.getAskUserQuestionRelay?.() };
        };
        /** Show stored questions on the pages and in the messaging app. */
        const showCard = async (shown: AskUserSSEPayload[], { origin, requestId, relay }: ReturnType<typeof relayOf>, control?: AskUserEmitControl) => {
            for (const askUser of shown) {
                this.store.emitProcessEvent(processId, { type: 'ask-user', askUser });
            }
            // Approvals and secrets are answered in the dashboard only.
            const questions = shown.filter(question => !question.approval && question.type !== 'sensitive-input');
            if (requestId && questions.length > 0) {
                await relay?.relay({ processId, requestId, origin, questions, control });
            }
        };
        /** Show what is left open once questions were closed. */
        const showRemaining = (remaining: PendingAskUserQuestion[] | undefined) => {
            if (!remaining) {
                this.store.emitProcessEvent(processId, { type: 'ask-user-cleared' });
                return;
            }
            const next = remaining[0].batchId;
            for (const question of remaining.filter(q => q.batchId === next)) {
                this.store.emitProcessEvent(processId, { type: 'ask-user', askUser: question });
            }
        };
        return {
            enabled: this.askUser.enabled,
            deps: {
                served: {
                    processId,
                    posted: async questions => showCard(questions, relayOf(await getProcessInfo(this.store, processId), questions)),
                    closed: showRemaining,
                },
                emitQuestions: async (questionPayloads, control) => {
                    let questionsToEmit = questionPayloads;
                    const process = await getProcessInfo(this.store, processId);
                    const target = relayOf(process, questionsToEmit);
                    const { origin, requestId, relay } = target;
                    // A connector-started turn has nobody at the desktop
                    // dashboard, the only place a secret can be pasted.
                    if (control && requestId && await relay?.owns?.({ processId, requestId, origin })) {
                        for (const question of questionsToEmit) {
                            if (question.type === 'sensitive-input') control.resolveUnavailable(question.questionId);
                        }
                        questionsToEmit = questionsToEmit.filter(question => question.type !== 'sensitive-input');
                        if (questionsToEmit.length === 0) return;
                    }
                    // A posted ask_user batch (no control) is detached from the
                    // start: no tool call waits on it, and its answer wakes the
                    // chat. Earlier posted batches stay open beside it.
                    const persisted = control ? questionsToEmit : questionsToEmit.map(question => ({ ...question, detached: true }));
                    const earlier = (process?.pendingAskUser ?? []).filter(question => question.detached);
                    await this.store.updateProcess(processId, { pendingAskUser: [...earlier, ...persisted] });
                    await showCard(questionsToEmit, target, control);
                },
                closeQuestions: async (requests) => {
                    const process = await getProcessInfo(this.store, processId);
                    const { remaining, result } = closeAskUserQuestions(process?.pendingAskUser, requests);
                    if (result.closed.length === 0) return result;
                    // The model already has the answer in the conversation, so
                    // closing needs no resume turn: just stop waiting on the card.
                    await this.store.updateProcess(processId, { pendingAskUser: remaining });
                    // The card stays on its message, showing the answer given in chat.
                    const batchOf = new Map((process?.pendingAskUser ?? []).map(q => [q.questionId, q.batchId]));
                    await noteAskUserAnswers(this.store, processId, result.closed.flatMap(item => item.answer
                        ? [{ questionId: item.questionId, batchId: batchOf.get(item.questionId), answer: item.answer, inChat: true }]
                        : []), process?.pendingAskUser).catch(() => { /* the close itself went through */ });
                    showRemaining(remaining);
                    return result;
                },
                computeTurnIndex: opts.computeTurnIndex,
                ...(opts.isInteractive ? { isInteractive: opts.isInteractive } : {}),
                isSensitiveInputEnabled: () => this.queueConfig.getSensitiveInput().enabled,
                onUnavailable: (questionCount) => {
                    getLogger().debug(
                        LogCategory.AI,
                        `[ChatModeExecutor] ask_user called on a non-interactive turn for ${processId}; ` +
                        `resolved ${questionCount} question(s) as unavailable.`,
                    );
                },
            },
        };
    }

    /**
     * Build the dangerous-command guard block for a turn.
     *
     * The approval prompt rides the `ask_user` channel, so it resolves the
     * handles lazily: they are registered right after the turn's tool context
     * is built, and a Ralph grill terminal round clears them mid-turn.
     */
    protected buildDangerousCommandGuardWiring(
        processId: string,
        opts: {
            isInteractive: () => boolean;
            /**
             * Mode gate, ANDed with the admin flag. Ask mode only — a follow-up
             * reads it off the turn's current mode pill, which can differ from
             * the mode the chat was opened in.
             */
            enabled?: boolean;
        },
    ): DangerousCommandGuardOptions {
        return buildDangerousCommandGuardWiring({
            processId,
            enabled: this.dangerousCommandGuardEnabled && opts.enabled !== false,
            isInteractive: opts.isInteractive,
            getAskApproval: () => this.getAskUserHandles(processId)?.askApproval,
            onDecision: (record) => {
                // The command text is deliberately not logged or persisted — it
                // can carry secrets. Rule id and decision are enough to audit.
                getLogger().info(
                    LogCategory.AI,
                    `[ChatModeExecutor] Dangerous-command guard for ${processId}: ` +
                    `rule ${record.ruleId} → ${record.decision}` +
                    `${record.fromSessionApproval ? ' (standing session approval)' : ''}.`,
                );
                // AC-08: the decision has to outlive the turn, so it also lands
                // on the process record. Fire-and-forget — the model's answer
                // must not wait on a database write.
                void recordDangerousCommandDecision(this.store, processId, record);
            },
        });
    }

    /**
     * Whether CoC's custom `ask_user` tool is actually in the turn's final tool
     * bundle. Read from the filtered array, not from `this.askUser.enabled`, so
     * a workspace that disabled the tool (or a context that excluded it) never
     * receives prompt text claiming it is available.
     *
     * One documented exception, shared with the mode-invariant tool block: the
     * Ralph grill terminal round strips `ask_user` *after* the system message is
     * assembled. Rewriting the prompt there would churn the cached prefix for a
     * single round, so the block stays; with the tool genuinely gone, a Codex
     * lookup simply finds nothing.
     */
    protected askUserSurvivedFiltering(tools: { name: string }[]): boolean {
        return tools.some(tool => tool.name === 'ask_user');
    }

    /**
     * Assemble the first-turn system message for a chat task.
     *
     * Shared by every first-turn path (ask and autopilot) so a chat's session
     * prefix is the same whichever executor opened it. Whichever executor runs
     * turn 1 defines the prefix the follow-up path must reproduce; if the two
     * builders disagree, the first follow-up rewrites the prefix and the
     * conversation's cache is lost.
     *
     * The message carries no mode input by design — see
     * `buildChatTurnSystemMessage` (coc-native `executor-prompts.ts`).
     */
    protected async buildFirstTurnSystemMessage(input: {
        task: QueuedTask;
        workingDirectory: string | undefined;
        toolGuidance: string;
        /** Whether `ask_user` survived the turn's tool filtering — see `askUserSurvivedFiltering`. */
        askUserAvailable: boolean;
        /** Whether the CoC decision-card tools are in the turn's final tool bundle. */
        decisionToolsAvailable: boolean;
    }): Promise<SystemMessageConfig | undefined> {
        const payload = input.task.payload as unknown as ChatPayload;
        return buildChatTurnSystemMessage({
            workingDirectory: input.workingDirectory,
            provider: payload.provider ?? this.provider,
            globalSystemPrompt: this.resolveGlobalSystemPrompt(),
            toolGuidance: input.toolGuidance,
            askUserAvailable: input.askUserAvailable,
            decisionToolsAvailable: input.decisionToolsAvailable,
            notePath: payload.context?.noteChat?.notePath,
        });
    }

    /**
     * Build the tools of a chat turn, and register its question handles so
     * answers and approvals find it. The one place both chat turn paths, and
     * the turns `coc-server` runs ({@link openTurnTools}), wire them.
     */
    protected async buildTurnTools(processId: string, input: TurnToolsInput): Promise<ChatTurnContext> {
        const { workspaceId, workingDirectory, signal } = input;
        const cronDeps = this.buildCronToolDeps(processId);
        const ctx = await buildChatTurnContext({
            sessionCarriesHistory: input.sessionCarriesHistory,
            dataDir: this.dataDir,
            store: this.store,
            workspaceId,
            processId,
            query: input.query,
            followUpSuggestions: this.followUpSuggestions,
            enqueueChat: this.runtime.getEnqueueChat?.(),
            launchRalph: this.runtime.getLaunchRalph?.(),
            sendMessage: this.runtime.getSendMessage?.(),
            sendToConversationRuntime: this.sendToConversationRuntimeFor(processId, input.relayRequestId, workspaceId),
            scheduleWakeup: cronDeps.scheduleWakeup,
            cronTools: cronDeps.cronTools,
            systemOne: this.buildSystemOneDeps(processId, workspaceId, workingDirectory),
            kustoRuntime: this.runtime.getKustoRuntime?.(),
            canvasExtensionRuntime: this.runtime.getCanvasExtensionRuntime?.(),
            ownerScriptRunner: this.runtime.getOwnerScriptRunner?.(),
            browserRuntime: this.runtime.getBrowserControlRuntime?.(),
            browserInputAllowed: input.browserInputAllowed,
            browserState: this.runtime.getBrowserToolState?.(),
            browserSignal: signal,
            browserActivation: input.browserActivation,
            // Write-capable modes only: ask mode is read-only and never opens PRs.
            appPreview: input.writes,
            createPullRequest: input.writes ? this.buildCreatePullRequestDeps(processId, workspaceId, workingDirectory) : undefined,
            includeToolScripting: input.provider !== 'codex',
            ...this.timelineNotes(processId, input.timelineElsewhere),
            workingDirectory,
            // Registered in every mode, so the tool block stays the same and a
            // mid-chat mode switch keeps the conversation's prefix cache.
            askUser: this.buildAskUserWiring(processId, input.askUser),
        });
        this.setAskUserHandles(processId, {
            askApproval: ctx.askUser!.askApproval,
            answerQuestion: ctx.askUser!.answerQuestion,
            skipQuestion: ctx.askUser!.skipQuestion,
            answerQuestions: ctx.askUser!.answerQuestions,
            cancelAll: ctx.askUser!.cancelAll,
            hasPending: ctx.askUser!.hasPending,
            offersAskUser: this.askUserSurvivedFiltering(ctx.tools),
        });
        return ctx;
    }

    /** What a first message's payload says about its tools. */
    private firstTurnTools(taskId: string, payload: ChatPayload, isAsk: boolean) {
        const relayRequestId = payload.relayRequestId ?? taskId;
        return {
            workspaceId: payload.workspaceId,
            relayRequestId,
            browserActivation: 'resumedFrom' in payload ? false : undefined,
            writes: !isAsk,
            // An autopilot chat open in the dashboard is attended, so its questions are answerable.
            askUser: {
                computeTurnIndex: () => 1,
                ...(isAsk ? { questionRelayRequestId: () => relayRequestId } : { isInteractive: () => true }),
            },
        };
    }

    /** What a later message's payload says about its tools; `turnSource` when no one wrote it. */
    protected laterTurnTools(
        process: AIProcess, mode: ChatMode, computeTurnIndex: () => number,
        { turnSource, relayRequestId, browserDemo }: { turnSource?: TurnSource; relayRequestId?: string; browserDemo?: { inputAllowed: false } },
    ) {
        const writes = mode === 'autopilot' || mode === 'ralph';
        return {
            relayRequestId,
            browserInputAllowed: browserDemo ? false : undefined,
            writes,
            askUser: {
                computeTurnIndex,
                // A machine-triggered turn (cron / wakeup / trigger) can ask its phone origin
                // when handed off; other unattended turns short-circuit at call time.
                isInteractive: () => turnSource === undefined || isMessagingJobOrigin(process.metadata?.messagingOrigin),
                questionRelayRequestId: () => writes ? undefined : relayRequestId,
            },
        };
    }

    /** The own tools of this executor's first messages; none for the standard ones. */
    protected buildOwnTools(
        _processId: string, _payload: ChatPayload, _workingDirectory: string | undefined, _turn: OwnToolsTurn,
    ): Promise<OwnTools> | undefined {
        return undefined;
    }

    /**
     * What a bundle of own tools gets beside them, once the browser is on: the
     * browser tool and the chat's project tools (decision cards, thread tools,
     * PR queries). Only the ones the bundle lacks, or a duplicate list would
     * differ from the follow-up's and restart a live Claude session.
     */
    private async addBrowserTools(
        processId: string, payload: ChatPayload, prompt: string, tools: Tool<unknown>[], signal: AbortSignal, timelineElsewhere?: boolean,
    ): Promise<ChatTurnContext | undefined> {
        if (tools.some(tool => tool.name === 'browser') || !this.runtime.getBrowserControlRuntime?.()?.getEnabled()) return undefined;
        const context = await buildChatTurnContext({
            browserOnly: true, dataDir: this.dataDir, store: this.store,
            workspaceId: payload.workspaceId, processId, query: prompt,
            browserRuntime: this.runtime.getBrowserControlRuntime?.(),
            browserState: this.runtime.getBrowserToolState?.(),
            browserSignal: signal,
            browserActivation: 'resumedFrom' in payload ? false : undefined,
            ...this.timelineNotes(processId, timelineElsewhere),
        });
        const present = new Set(tools.map(tool => tool.name));
        tools.push(...context.tools.filter(tool => !present.has(tool.name)));
        return context;
    }

    /**
     * The tools of a turn that `coc-server` runs (`front-turn-tools.ts`). They
     * and its approval cards work as for a turn that runs here, until `close`.
     */
    async openTurnTools(request: TurnToolsRequest): Promise<OpenTurnTools> {
        const { chatId, payload, mode, workingDirectory } = request;
        const process = await getProcessInfo(this.store, chatId);
        if (!process) {throw new Error(`Process not found: ${chatId}`);}
        const abort = new AbortController();
        const own = request.first ? await this.buildOwnTools(chatId, payload, workingDirectory, {
            query: payload.prompt, provider: request.provider, signal: abort.signal, timelineElsewhere: true,
        }) : undefined;
        if (own) {
            const browser = await this.addBrowserTools(chatId, payload, payload.prompt, own.tools, abort.signal, true);
            const dispose = () => {
                own.dispose?.();
                browser?.dispose();
            };
            return {
                context: {
                    tools: own.tools,
                    parts: own.parts ?? { projectThreadsDigest: '', ...browser?.parts, toolGuidance: own.toolGuidance },
                    dispose,
                },
                // As for these chats here, nothing asks the user.
                askApproval: async () => 'deny',
                close: async () => {
                    abort.abort();
                    dispose();
                },
            };
        }
        let input: Pick<TurnToolsInput, 'relayRequestId' | 'browserInputAllowed' | 'browserActivation' | 'writes' | 'askUser'>;
        if (request.first) {
            input = this.firstTurnTools(request.taskId, payload, mode === 'ask');
        } else {
            const context = payload.context as Record<string, unknown> | undefined;
            const turnIndex = await this.store.getNextTurnIndex!(chatId);
            const demo = context?.browserDemo as { inputAllowed?: unknown } | undefined;
            input = this.laterTurnTools(process, mode, () => turnIndex, {
                turnSource: readAutomationTurnSource(context),
                relayRequestId: payload.relayRequestId,
                ...(demo?.inputAllowed === false ? { browserDemo: { inputAllowed: false } } : {}),
            });
        }
        const workspaceId = request.first ? payload.workspaceId
            : process.metadata?.workspaceId as string | undefined
                ?? (workingDirectory ? await this.resolveWorkspaceIdForPathFn(workingDirectory) : undefined);
        const context = await this.buildTurnTools(chatId, {
            ...input, workspaceId, workingDirectory, query: payload.prompt, provider: request.provider,
            sessionCarriesHistory: request.sessionCarriesHistory, signal: abort.signal, timelineElsewhere: true,
        });
        const handles = this.getAskUserHandles(chatId)!;
        return {
            context,
            askApproval: handles.askApproval!,
            close: async () => {
                abort.abort();
                context.dispose();
                handles.cancelAll();
                // The chat's next turn may have registered its own by now.
                if (this.getAskUserHandles(chatId) !== handles) {return;}
                this.clearAskUserHandles(chatId);
                await this.settlePendingAskUserAtTurnEnd(chatId, false);
            },
        };
    }

    /**
     * Build the first-turn options for a standard chat turn.
     *
     * Shared by ask and autopilot so the two modes cannot drift: the tool
     * bundle, the system message, and the whole context build are identical,
     * and only the three things that genuinely differ branch on `mode`.
     *
     * What `mode` changes, and nothing else:
     * - `agentMode` — the SDK's protocol-level write enforcement.
     * - The plan-save / auto-folder context and the Ralph grilling directive,
     *   which are ask-only concerns (autopilot writes wherever the task says).
     * - `ask_user` interactivity: an autopilot chat open in the dashboard is
     *   attended, so its questions are always answerable. Registration itself
     *   never varies — see `buildAskUserWiring`.
     *
     * Notably NOT mode-dependent: Memory V2. Autopilot used to opt out, which
     * made its tool block and system message differ from ask mode's and cost
     * the conversation's prefix cache the moment a user toggled the mode pill.
     */
    protected async buildStandardModeOptions(
        task: QueuedTask,
        prompt: string,
        mode: 'ask' | 'autopilot',
        workingDirectory: string | undefined,
        signal?: AbortSignal,
    ): Promise<ChatModeAIOptions> {
        const payload = task.payload as unknown as ChatPayload;
        const isAsk = mode === 'ask';

        // Resolved for the two consumers that still need it: the Ralph grilling
        // directive's `.goal.md` destination and the ask directive's `.plan.md`
        // destination. Artifact-bound chats want neither, so they skip the
        // mkdir + readdir entirely. Autopilot carries no save-location contract
        // at all, so it never resolves one.
        const autoFolderContext = isAsk && workingDirectory && !suppressesAutoFolder({ payload: task.payload })
            ? await this.buildAutoFolderContext(workingDirectory, payload.workspaceId, mode)
            : undefined;

        const processId = toQueueProcessId(task.id);

        const ctx = await this.buildTurnTools(processId, {
            ...this.firstTurnTools(task.id, payload, isAsk),
            query: prompt, workingDirectory, signal,
            provider: payload.provider ?? this.provider,
        });

        // Grilling is an ask-mode contract (it produces a `.goal.md` spec for a
        // later Ralph run); an autopilot first turn never enters it.
        const isGrilling = isAsk && payload.context?.ralph?.phase === 'grilling';

        const systemMessage = await this.buildFirstTurnSystemMessage({
            task,
            workingDirectory,
            toolGuidance: ctx.toolGuidance,
            askUserAvailable: this.askUserSurvivedFiltering(ctx.tools),
            decisionToolsAvailable: ctx.tools.some(tool => tool.name === 'request_decision')
                && ctx.tools.some(tool => tool.name === 'close_decision'),
        });

        // When this is a Ralph grilling session, prepend the grilling directive
        // (skill pointer, machine contract, and output destination) to the user
        // prompt so the model receives it on every grilling turn.
        const grilledPrompt = isGrilling
            ? `${buildRalphGrillSuffix(autoFolderContext)}\n\n${prompt}`
            : prompt;

        // The read-only constraint and the mode-specific repo instructions ride
        // the user turn, not the system prompt, so a mid-chat mode switch does
        // not invalidate the conversation's prefix cache. A first turn always
        // injects — there is no session that could already hold the block — and
        // records it, so the first follow-up can tell the model already has it
        // (see `shouldInjectChatModeDirective`).
        //
        // The plan destination rides inside the read-only section: it explains
        // the plan-file exception those rules already carve out. Grilling turns
        // and artifact-bound chats resolve to `undefined` so the model never
        // holds two competing save targets.
        // Orchestrators have their own read-only delegation policy, not Ask-mode prose.
        const modeDirective = ctx.orchestrator ? undefined : buildChatModeDirective({
            mode,
            modeInstructions: await loadChatModeInstructions(workingDirectory, mode),
            planSaveContext: suppressesPlanSaveGuidance({ payload: task.payload })
                ? undefined
                : autoFolderContext,
        });
        await persistChatModeContextOnUserTurn(this.store, processId, modeDirective);
        const effectivePrompt = prependChatModeDirective(
            ctx.browserPrompt ? `${ctx.browserPrompt}\n\n${grilledPrompt}` : grilledPrompt,
            modeDirective);

        return {
            agentMode: (isAsk ? 'interactive' : 'autopilot') as AgentMode,
            systemMessage,
            tools: ctx.tools,
            effectivePrompt,
            excludedTools: ctx.excludedTools,
            pinWarm: ctx.orchestrator,
            dispose: ctx.dispose,
            // Ask mode only. Autopilot's shell calls are already
            // user-authorized by the mode itself, so gating them would prompt
            // for something the user just asked for.
            ...(isAsk
                ? {
                    dangerousCommandGuard: this.buildDangerousCommandGuardWiring(processId, {
                        isInteractive: () => true,
                    }),
                }
                : {}),
        };
    }

    /**
     * Metric `turnIndex` for the response this turn is about to append: the
     * count of assistant turns already persisted for the process (see
     * computeAssistantResponseOrdinal). 0 for a brand-new chat; historical
     * turns on a cold resume keep that resume out of the new-session bucket.
     * Never throws — an ordinal lookup failure must not fail the turn.
     */
    private async computeTurnPerformanceOrdinal(processId: string, workspaceId?: string): Promise<number> {
        try {
            const proc = await this.store.getProcess(processId, workspaceId);
            return computeAssistantResponseOrdinal(proc?.conversationTurns);
        } catch {
            return 0;
        }
    }

    // ========================================================================
    // Shared execute — AI call lifecycle
    // ========================================================================

    protected async beginToolInventoryCapture(
        processId: string, provider: ChatProvider, signal: AbortSignal,
        expectedWorkspaceId?: string, assistantTurnIndex?: number,
    ) {
        const inventoryStore = this.runtime.getToolInventoryStore?.();
        if (!inventoryStore) return undefined;
        // Header only when the caller knows the turn index or the store can
        // count turns: this runs on every turn and a long chat is megabytes.
        const slim = assistantTurnIndex !== undefined || typeof this.store.getNextTurnIndex === 'function';
        const process = slim
            ? await getProcessInfo(this.store, processId, expectedWorkspaceId)
            : await this.store.getProcess(processId, expectedWorkspaceId);
        const workspaceId = process?.metadata?.workspaceId;
        if (!process || typeof workspaceId !== 'string' || !workspaceId) {
            throw new Error('Conversation tool inventory owner not found');
        }
        const turnIndex = assistantTurnIndex
            ?? (slim ? await this.store.getNextTurnIndex!(processId)
                : (process.conversationTurns ?? []).reduce((max, turn) => Math.max(max, turn.turnIndex), -1) + 1);
        const turn = inventoryStore.beginTurn(workspaceId, processId, provider, turnIndex);
        const notify = (state: 'pending' | 'captured') => {
            this.runtime.getWsServer?.()?.broadcastProcessEvent({
                type: 'tool-inventory-changed', workspaceId, processId, turnId: turn.turnId, state,
            });
        };
        notify('pending');
        let active = true;
        const onToolInventory: NonNullable<SendMessageOptions['onToolInventory']> = inventory => {
            if (!active || signal.aborted) {
                getLogger().debug(LogCategory.AI, '[ToolInventory] Ignoring capture after turn cancellation or settlement');
                return;
            }
            if (!inventoryStore.record(turn, inventory)) {
                getLogger().debug(LogCategory.AI, '[ToolInventory] Ignoring superseded or duplicate capture');
            } else {
                notify('captured');
            }
        };
        return { onToolInventory, dispose: () => { active = false; } };
    }

    /**
     * Execute a chat-mode AI task.
     *
     * Flow:
     * 1. Register turn cancellation and resolve working directory from task payload
     * 2. Call buildModeOptions() to get mode-specific params
     * 3. Initialize session, register flush handler
     * 4. Rehydrate and save images to temp files
     * 5. Check AI availability
     * 6. Resolve skill configuration
     * 7. Set up tool-call capture
     * 8. Send message via AI SDK with streaming callbacks
     * 9. Return { response, sessionId, toolCalls }
     * 10. In finally: retain images, cleanup other attachments/session, persist output
     */
    async execute(task: QueuedTask, prompt: string, preparedSandbox?: SandboxInfo): Promise<ChatModeExecutionResult> {
        const processId = toQueueProcessId(task.id);
        const payload = { ...task.payload } as unknown as ChatPayload;
        const provider = payload.provider ?? this.provider;
        // Set once the turn knows its provider segment.
        const attribution: { current?: () => Partial<ConversationTurn> } = {};
        const turnAbort = this.registerTurnAbortController(processId, provider, undefined, () => attribution.current?.() ?? {}, task.id);
        let inventoryCapture: Awaited<ReturnType<ChatBaseExecutor['beginToolInventoryCapture']>>;
        try {
            const sandbox = await executionSandbox(payload.workspaceId ?? task.repoId, this.runtime.prepareChatWorkspace, preparedSandbox);
            if (sandbox) {
                Object.assign(payload, sandboxExecutionPaths(sandbox, payload));
            }
            inventoryCapture = await this.beginToolInventoryCapture(
                processId, provider, turnAbort.signal,
                payload.workspaceId,
            );
            // The turn fills in its own copy of the payload (sandbox paths, images).
            return await this.executeTurn({ ...task, payload: payload as unknown as Record<string, unknown> }, prompt, turnAbort, inventoryCapture, attribution);
        } finally {
            inventoryCapture?.dispose();
            this.releaseTurnAbortController(processId, turnAbort);
        }
    }

    private async executeTurn(
        task: QueuedTask, prompt: string, turnAbort: AbortController,
        inventoryCapture?: Awaited<ReturnType<ChatBaseExecutor['beginToolInventoryCapture']>>,
        attribution?: { current?: () => Partial<ConversationTurn> },
    ): Promise<ChatModeExecutionResult> {
        const processId = toQueueProcessId(task.id);
        const payload = task.payload as unknown as ChatPayload;
        const workingDirectory = payload.workingDirectory || payload.folderPath || this.defaultWorkingDirectory;

        let { agentMode, systemMessage, tools, effectivePrompt, excludedTools, pinWarm, dispose: modeDispose, dangerousCommandGuard } = await this.buildModeOptions(task, prompt, workingDirectory, turnAbort.signal);
        if (agentMode !== 'autopilot') {
            // The specialized chat executors have nobody to ask, so a dangerous command is refused.
            dangerousCommandGuard ??= this.buildDangerousCommandGuardWiring(processId, { isInteractive: () => false });
        }
        // Specialized chat executors keep their own bundles but share the browser turn context.
        const browser = await this.addBrowserTools(processId, payload, prompt, tools, turnAbort.signal);
        if (browser?.browserPrompt) effectivePrompt = `${browser.browserPrompt}\n\n${effectivePrompt}`;

        this.persistSystemPromptAsync(processId, task.type, systemMessage?.content);

        // task.createdAt is the enqueue timestamp, so queue wait stays
        // reconstructable from the raw row.
        this.beginChatTurn(processId, { enqueuedAt: task.createdAt });

        // Load externalized images from the blob store before image decoding
        Object.assign(payload, await rehydrateImagesIfNeeded(payload));

        let attachments: Attachment[] | undefined;
        let imageTempDir: string | undefined;
        let pasteCleanup: (() => void) | undefined;
        const payloadRecord = payload as unknown as Record<string, unknown>;
        const payloadImages = payloadRecord?.images;

        // Honor pre-decoded SDK attachments + temp dir set by the API layer
        // (e.g. /api/queue for new chats, or drainPendingMessages for buffered
        // follow-ups). When present we skip the legacy data-URL decode path
        // entirely so we don't double-write or leak the existing temp dir.
        const preBuiltAttachments = Array.isArray(payloadRecord?.attachments)
            ? (payloadRecord.attachments as unknown[]).filter(
                (a): a is Attachment =>
                    !!a
                    && typeof a === 'object'
                    && (a as Record<string, unknown>).type === 'file'
                    && typeof (a as Record<string, unknown>).path === 'string',
            )
            : undefined;
        const preBuiltTempDir = typeof payloadRecord?.imageTempDir === 'string'
            ? payloadRecord.imageTempDir as string
            : undefined;

        if (preBuiltAttachments?.length
            || (preBuiltTempDir && path.basename(preBuiltTempDir).startsWith('incoming-'))) {
            attachments = preBuiltAttachments;
            imageTempDir = preBuiltTempDir;
        } else if (Array.isArray(payloadImages) && payloadImages.length > 0) {
            const validImages = payloadImages
                .filter((img: unknown) => typeof img === 'string')
                .slice(0, 10) as string[];
            if (validImages.length > 0) {
                const saved = saveImagesToTempFiles(validImages);
                imageTempDir = saved.tempDir;
                attachments = saved.attachments.length > 0 ? saved.attachments : undefined;
            }
        }

        // Resolve the AI provider for this chat task's selected provider, or
        // the server-level default provider when the task does not override it.
        // Hoisted (with the mode and the policy fields below) so the error
        // path can settle the turn-performance event with real attribution.
        const taskProvider: ChatProvider = payload.provider ?? this.provider;
        const chatMode = normalizeChatModeOrDefault(payload.mode);
        let policyModelId: string | undefined;
        let policyReasoningEffort: string | undefined;

        // Provider segment this turn's response belongs to, known once the
        // provider reports its session. Handed back with the result so the
        // lifecycle runner can attribute the assistant turn it appends.
        let turnSegmentId: string | undefined;
        if (attribution) {attribution.current = () => turnProviderAttribution(taskProvider, turnSegmentId);}
        let imagesAccepted = false;
        try {
            await assertIncomingImageFiles(payloadRecord.attachments, payloadImages, preBuiltTempDir,
                this.dataDir ?? path.join(os.homedir(), '.coc'), payload.workspaceId, turnAbort.signal);
            assertChatImageTransport(taskProvider, attachments, workingDirectory);
            // Rewrite large prompts to file-path references
            const effectiveDataDir = this.dataDir ?? path.join(os.homedir(), '.coc');
            const wsId = payload.workspaceId;
            if (wsId) {
                const rewritten = await rewriteLargePrompt(effectivePrompt, effectiveDataDir, wsId);
                if (rewritten) {
                    effectivePrompt = rewritten.rewrittenPrompt;
                    pasteCleanup = rewritten.cleanup;
                }
            }

            const effectiveAiService: ISDKService = this.getAiServiceForProvider(taskProvider);

            const availability = await effectiveAiService.isAvailable();
            if (!availability.available) {
                const label = taskProvider === 'codex' ? 'Codex' : taskProvider === 'claude' ? 'Claude' : taskProvider === 'freehand' ? 'Freehand' : 'Copilot';
                throw new Error(`${label} SDK not available: ${availability.error || 'unknown reason'}`);
            }

            const timeoutMs = task.config.timeoutMs ?? this.defaultTimeoutMs;
            const idleTimeoutMs = this.defaultIdleTimeoutMs;
            const taskWorkspaceId = payload.workspaceId;
            const { skillDirectories, disabledSkills } = await this.resolveSkillConfigFn(
                taskWorkspaceId,
                workingDirectory,
                { chatId: processId },
            );
            const decorated = await this.decorateChatTurnPrompt({
                processId,
                prompt: effectivePrompt,
                workspaceId: taskWorkspaceId,
                selectedSkillNames: resolvePayloadSkillNames(payload as unknown as ChatPayload),
                skillDirectories,
                disabledSkills,
                // Unconditional: this path only ever opens a brand-new SDK
                // session, which is exactly the first-turn case the follow-up
                // path re-injects for.
                shouldInjectRepoGroup: () => true,
                images: payloadImages as unknown[] | undefined,
            });
            effectivePrompt = decorated.prompt;
            const repoGroupContext = decorated.repoGroupContext;

            const toolEventHandler = this.buildToolEventHandler(
                processId,
                () => 1,
            );

            // Model, reasoning effort, and Copilot long-context tier all resolve
            // through the shared turn-policy resolver so first turns and
            // follow-ups cannot drift apart. A first turn fails loudly on an
            // unsupported effort (no per-turn override to drop).
            const policy = await resolveChatTurnPolicy({
                provider: taskProvider,
                requestedModel: task.config.model,
                dataDir: this.dataDir,
                workspaceId: payload.workspaceId,
                defaultModelMode: chatMode === 'autopilot' || chatMode === 'ralph' ? 'task' : 'ask',
                onCoerced: ({ requestedModel, source }) => {
                    getLogger().warn(
                        LogCategory.AI,
                        source === 'default'
                            ? `[ChatModeExecutor] Dropping default model '${requestedModel}' for provider '${taskProvider}'; using provider default.`
                            : `[ChatModeExecutor] Dropping model '${requestedModel}' for provider '${taskProvider}'; using provider default.`,
                    );
                },
                requestedEffort: task.config.reasoningEffort,
                // `pinWarm` is set exactly for project orchestrator chats, which
                // run at a fixed, lowest effort.
                lowestEffort: pinWarm,
                getModelMetadata: (modelId) =>
                    this.getModelMetadataForReasoning(modelId, taskProvider, effectiveAiService),
            });
            const effectiveModel = policy.resolvedModel;
            policyModelId = policy.modelId;
            policyReasoningEffort = policy.reasoningEffort;
            await this.assertChatImageModel(taskProvider, effectiveAiService, policy.modelId, attachments);
            imagesAccepted = true;

            // Guard: CoC uses its custom ask_user tool (SSE/widget flow).
            // The SDK's native onUserInputRequest must NOT be set at the same time.
            assertNoAskUserConflict({ tools: tools.length > 0 ? tools : undefined });

            // AC-04 — Apply the per-repo MCP allow-lists (server-level
            // `enabledMcpServers` + per-tool `enabledMcpTools`) to the
            // dashboard chat/session path. When resolved, the explicit map is
            // sent with `loadDefaultMcpConfig: false` so disabled tools/servers
            // never reach the agent. `undefined` preserves the SDK default load.
            const resolvedMcpServers = await resolveChatMcpServersForWorkspace({
                store: this.store,
                dataDir: this.dataDir,
                workspaceId: payload.workspaceId,
                workingDirectory,
            });
            const pluginDirectories = await this.resolveChatPluginDirectories(taskProvider, payload.workspaceId, processId);
            // Copilot and Claude compact in the background themselves. A first
            // turn has no reported window yet, so the model's known one stands
            // in; the follow-up computes the same options, and a live Claude
            // session (pinned orchestrators) is not restarted for a changed
            // environment after its first turn.
            const nativeCompaction = await resolveTurnNativeCompaction({
                store: this.store,
                dataDir: this.dataDir,
                processId,
                provider: taskProvider,
                orchestrator: !!pinWarm,
                process: await Promise.resolve(this.store.getProcess(processId)).catch(() => undefined),
                modelId: policy.modelId,
                modelMetadata: policy.modelMetadata,
            });
            const environmentVariables = turnEnvironmentVariables(
                await this.resolveChatEnvironmentVariables(payload.workspaceId), nativeCompaction);
            const { codexThreadConfig } = nativeCompaction;

            // Everything that is not first-turn-specific comes from the shared
            // builder; a first turn adds only its attachments. `timeoutMs` is
            // passed already-resolved because this path prefers the task's own
            // budget while a follow-up (which has no task config) cannot.
            const sendOptions = {
                ...buildChatTurnSendOptions({
                    dataDir: this.dataDir ?? path.join(os.homedir(), '.coc'),
                    prompt: effectivePrompt,
                    agentMode,
                    policy,
                    workingDirectory,
                    ...(repoGroupContext ? {
                        additionalDirectories: repoGroupContext.additionalDirectories,
                        readOnlyDirectories: repoGroupContext.readOnlyDirectories,
                    } : {}),
                    signal: turnAbort.signal,
                    timeoutMs,
                    idleTimeoutMs,
                    keepWarm: this.keepClientWarm(),
                    warmKey: processId,
                    processId,
                    pinWarm,
                    systemMessage,
                    tools,
                    excludedTools,
                    skillDirectories,
                    disabledSkills,
                    ...(pluginDirectories ? { pluginDirectories } : {}),
                    ...(environmentVariables ? { environmentVariables } : {}),
                    ...(nativeCompaction.backgroundCompactionThreshold !== undefined
                        ? { backgroundCompactionThreshold: nativeCompaction.backgroundCompactionThreshold }
                        : {}),
                    ...(codexThreadConfig ? { codexThreadConfig } : {}),
                    mcpServers: resolvedMcpServers,
                    approvePermissions: this.approvePermissions,
                    ...(dangerousCommandGuard ? { dangerousCommandGuard } : {}),
                    onSessionCreated: (sessionId: string) => {
                        this.noteTurnSession(processId, turnAbort, sessionId);
                        // One store write binds provider and session id
                        // together, so the pair can never be split by a crash
                        // between two separate updates.
                        const binding = advanceActiveProviderSession(undefined, {
                            provider: taskProvider,
                            sessionId,
                            turnIndex: 0,
                        }).binding;
                        turnSegmentId = binding.segmentId;
                        this.store.emitProcessEvent(processId, {
                            type: 'provider-session',
                            activeProviderSession: binding,
                            turnIndex: 1,
                        });
                        this.store.updateProcess(processId, activeProviderSessionUpdate(binding)).catch(() => {
                            // Non-fatal: store may be a stub
                        });
                    },
                    onStreamingChunk: this.buildStreamingChunkHandler(processId, CHAT_EXECUTOR_LOG_LABEL),
                    onToolEvent: toolEventHandler,
                    onTokenUsage: this.buildMidTurnTokenUsageHandler(processId),
                    onBackgroundTasksChanged: this.buildBackgroundTaskHandler(processId),
                    onCompaction: this.buildCompactionHandler(processId),
                    onToolInventory: inventoryCapture?.onToolInventory,
                    onMcpOAuthRequired: buildMcpOAuthHandler({
                        store: this.store,
                        processId,
                        workspaceId: payload.workspaceId,
                        originalMessage: prompt,
                        manager: this.runtime.getMcpOauthManager?.(),
                        logLabel: CHAT_EXECUTOR_LOG_LABEL,
                    }),
                }),
                attachments,
            };

            let result: SDKInvocationResult;
            const goalCondition = parseGoalCommand(prompt);
            result = await (goalCondition
                ? runGoalRounds({
                    condition: goalCondition,
                    sendOptions,
                    aiService: effectiveAiService,
                    check: checkGoalWithChatModel(effectiveAiService, policy.modelId),
                    signal: turnAbort.signal,
                    onGoalCheck: this.buildGoalCheckHandler(processId),
                })
                : effectiveAiService.sendMessage(sendOptions))
                .finally(() => inventoryCapture?.dispose()) as SDKInvocationResult;
            await this.settleSteering(processId);
            this.settleStoppedTools(processId, turnAbort.signal);

            if (!result.success) {
                throw new Error(result.error || 'AI execution failed');
            }
            // The window Claude reported for this turn's model, so the next
            // chat's first turn starts with the same environment.
            if (taskProvider === 'claude') rememberClaudeContextWindow(this.dataDir, policy.modelId, result.tokenUsage?.tokenLimit);

            // Capture session state BEFORE the finally block runs cleanup.
            // (return value expressions are evaluated before finally executes)
            const finalTimeline = mergeConsecutiveContentItems(
                this.getTimelineBuffer(processId) ?? [],
            );
            const pendingSuggestions = this.getPendingSuggestions(processId);

            this.settleTurnPerformance(processId, {
                turnIndex: await this.computeTurnPerformanceOrdinal(processId, payload.workspaceId),
                workspaceId: payload.workspaceId,
                provider: taskProvider,
                model: result.effectiveModel ?? policy.modelId,
                effortTier: policy.reasoningEffort,
                mode: chatMode,
                kind: task.type,
                tokenUsage: result.tokenUsage,
                status: 'completed',
            });

            return {
                response: resolveReplyText(result.response, result.toolCalls) || '(Task completed via tool execution — no text response produced)',
                sessionId: result.sessionId,
                toolCalls: result.toolCalls,
                timeline: finalTimeline,
                pendingSuggestions,
                tokenUsage: result.tokenUsage,
                effectiveModel: result.effectiveModel ?? policy.modelId,
                ...turnProviderAttribution(taskProvider, turnSegmentId),
            };
        } catch (err) {
            await this.settleSteering(processId);
            this.settleStoppedTools(processId, turnAbort.signal);
            // Settle before the interrupted-turn append below so the ordinal
            // counts only the assistant turns that preceded this response.
            this.settleTurnPerformance(processId, {
                turnIndex: await this.computeTurnPerformanceOrdinal(processId, payload.workspaceId),
                workspaceId: payload.workspaceId,
                provider: taskProvider,
                model: policyModelId,
                effortTier: policyReasoningEffort,
                mode: chatMode,
                kind: task.type,
                status: turnAbort.signal.aborted ? 'cancelled' : 'errored',
            });

            const partial = this.capturePartialTurn(processId);

            // A reply the user stopped is always settled as a Stopped turn, even
            // with no output: otherwise its streaming placeholder is left behind.
            if (partial.hasPartial || turnAbort.signal.aborted) {
                const errorMsg = err instanceof Error ? err.message : String(err);
                try {
                    await this.appendFinalConversationTurn(
                        processId,
                        (turnIndex) => ({
                            role: 'assistant' as const,
                            content: partial.content || (turnAbort.signal.aborted ? '' : `Error: ${errorMsg}`),
                            timestamp: new Date(),
                            turnIndex,
                            timeline: partial.timeline,
                            interrupted: true,
                            interruptionReason: turnAbort.signal.aborted ? USER_STOP_INTERRUPTION_REASON : errorMsg,
                            ...(partial.suggestions ? { suggestions: partial.suggestions } : {}),
                            ...turnProviderAttribution(taskProvider, turnSegmentId),
                        }),
                        { filterStreaming: true },
                        { controller: turnAbort, task: task.id },
                    );
                } catch (appendErr) {
                    getLogger().warn(
                        LogCategory.AI,
                        `${CHAT_EXECUTOR_LOG_LABEL} Failed to persist interrupted turn for ${processId}: ${appendErr instanceof Error ? appendErr.message : String(appendErr)}`,
                    );
                }
            }
            throw err;
        } finally {
            await this.finalizeChatTurn(processId, {
                controller: turnAbort,
                dispose: modeDispose,
                workspaceId: payload.workspaceId,
                imageTempDir,
                attachments,
                images: payload.images,
                imagesAccepted,
                pasteCleanup,
                logLabel: CHAT_EXECUTOR_LOG_LABEL,
            });
        }
    }
}

function resolvePayloadSkillNames(payload: ChatPayload): string[] | undefined {
    const topLevelSkills = (payload as unknown as { skills?: unknown }).skills;
    if (Array.isArray(topLevelSkills)) {
        return topLevelSkills.filter((skill): skill is string => typeof skill === 'string');
    }
    return (payload as ChatPayload).context?.skills;
}

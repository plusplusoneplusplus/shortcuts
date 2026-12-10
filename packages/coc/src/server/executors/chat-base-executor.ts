import { withSentinelTargetContext } from '../shared/sentinel-target-reference';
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
import type {
    AgentMode,
    Attachment,
    ModelInfo,
    ISDKService,
    SDKInvocationResult,
    SendMessageOptions,
    SystemMessageConfig,
    TokenUsage,
} from '@plusplusoneplusplus/coc-agent-sdk';
import type {
    AIProcess,
    AutoFolderContext,
    ProcessOutputEvent,
    ProcessStore,
    QueuedTask,
    TimelineItem,
} from '@plusplusoneplusplus/forge';
import type { DangerousCommandGuardOptions, Tool } from '@plusplusoneplusplus/coc-agent-sdk';
import { buildDangerousCommandGuardWiring } from './dangerous-command-guard-wiring';
import { recordDangerousCommandDecision } from './dangerous-command-audit';
import {
    approveAllPermissions,
    findClaudeCatalogModel,
    modelMetadataStore,
    resolveModelForProvider,
} from '@plusplusoneplusplus/coc-agent-sdk';
import {
    getLogger,
    LogCategory,
} from '@plusplusoneplusplus/coc-workflow';
import {
    mergeConsecutiveContentItems,
    rewriteLargePrompt,
    toQueueProcessId,
} from '@plusplusoneplusplus/forge';
import { toForwardSlashes } from '@plusplusoneplusplus/coc-agent-sdk/platform/path-utils';
import { advanceActiveProviderSession, activeProviderSessionUpdate, turnProviderAttribution, resolveRecordedProvider } from '../processes/active-provider-session';
import type { ChatMode, ChatPayload, ChatProvider, PrClassificationPayload } from '../tasks/task-types';
import { getForEachContext, getMapReduceContext, isForEachGenerationContext, isMapReduceGenerationContext, normalizeChatMode, normalizeChatModeOrDefault } from '../tasks/task-types';
import { saveImagesToTempFiles, cleanupTempDir, rehydrateImagesIfNeeded } from './image-store';
import { BaseExecutor } from './base-executor';
import {
    assertNoAskUserConflict,
    prependSelectedSkillsDirective,
    resolveSelectedSkillReferences,
} from './prompt-builder';
import { computeAssistantResponseOrdinal } from './turn-performance-tracker';
import { EMPTY_EXECUTOR_RUNTIME } from './executor-runtime-contracts';
import type { ChatExecutorRuntime } from './executor-runtime-contracts';
import { createFixedQueueRuntimeConfig } from '../queue/queue-runtime-config';
import type { QueueRuntimeConfig } from '../queue/queue-runtime-config';
import { buildMemoryV2Addon } from './memory-v2-addon';
import type { MemoryV2Addon } from './memory-v2-addon';
import { resolveAutoFolderContext, suppressesAutoFolder, suppressesPlanSaveGuidance } from './auto-folder-utils';
import { buildChatTurnContext } from './chat-turn-context-builder';
import { isMessagingJobOrigin } from '../messaging/job-notices';
import type { AskUserToolDeps } from '../llm-tools/ask-user-tool';
import type { SendToConversationRuntimeOptions } from '../llm-tools/send-to-conversation-tool';
import type { SentinelTodosToolDeps } from '../llm-tools/sentinel-todos-tool';
import type { SentinelRefrainDefaults, SentinelRefrainsToolDeps } from '../llm-tools/sentinel-refrains-tool';
import { createSubmitCodaFindingsTool } from '../llm-tools/submit-coda-findings-tool';
import { getCodaChildContext } from '../sentinel-coda/coda-runs';
import { buildChatTurnSystemMessage } from './chat-turn-system-message';
import { buildChatModeDirective, loadChatModeInstructions, persistChatModeContextOnUserTurn, prependChatModeDirective } from './chat-mode-directive';
import { resolveAdditionalInstructionsBlock, withAdditionalInstructions } from '../processes/sentinel-additional-instructions';
import { resolveChatTurnPolicy } from './chat-turn-policy-resolver';
import { assertIncomingImageFiles, assertChatImageTransport, assertCopilotImageModel, cleanupChatAttachmentTempDir, getChatImageAttachments } from './chat-image-policy';
import { buildChatTurnSendOptions, buildMcpOAuthHandler } from './chat-turn-runner';
import { resolveChatMcpServersForWorkspace } from './mcp-tool-enforcement';
import { resolveRepoGroupChatContext, appendRepoGroupContext, persistRepoGroupContextOnUserTurn } from '../workspaces/repo-group-chat-context';
import type { RepoGroupChatContext } from '../workspaces/repo-group-chat-context';
import { attachRalphGrillMetadataToAskUserPayloads, buildRalphGrillPlanningCompletedProgress, buildRalphGrillPlanningStartedProgress, buildRalphGrillProcessStateFromPlan, buildRalphMultiAgentGrillDirective, formatRalphGrillQuestionPlanForPrompt, planRalphGrillCandidateQuestions } from '../ralph/grill-planning';
import type { RalphGrillPlanningProgress, RalphGrillQuestionPlanningResult, RalphGrillSetup } from '../ralph/grill-planning';
import { createToolCallLedger } from './tool-call-ledger';
import type { SystemOneAddonDeps } from './prompt-builder';
import type { CreatePullRequestToolDeps } from '../llm-tools/create-pull-request-tool';
import { readAutomationTurnSource } from '../processes/automation-turn-source';
import { runRefrainGateWithOwnerTools, type RefrainGateOwnerRunner } from '../sentinel-refrains/refrain-gate-owner-runner';
import { OwnerScriptUnavailableError, runScriptWithOwnerTools, type OwnerScriptRunner, type OwnerScriptTools } from './owner-script-runner';
/** Log prefix for every line this executor writes. */
const CHAT_EXECUTOR_LOG_LABEL = '[ChatModeExecutor]';

// ============================================================================
// Ralph grilling-phase system message suffix
// ============================================================================

/** Default user-message suffix prepended when `payload.context.ralph.phase === 'grilling'`. */
export const RALPH_GRILL_SUFFIX = `\
Load and follow the \`ultra-ralph\` skill, \`grill\` section. The skill file is at ~/.coc/skills/ultra-ralph/SKILL.md.

Machine contract (parser-required): After gathering answers and before ending, emit exactly one plain-text goal spec block starting with \`## Goal\`.`;

export interface RalphGrillSuffixOptions {
    workItemGoal?: {
        workspaceId?: string;
        workItemId?: string;
        title?: string;
    };
    grill?: RalphGrillSetup;
}

/**
 * Build the Ralph grilling-phase directive that is prepended to the user
 * message (never the system message) on every grilling turn.
 *
 * When an {@link AutoFolderContext} is supplied (resolved to the repo's
 * `notes/Plans` root for ask mode), an explicit goal-file save-location
 * directive is appended so the model persists the final spec as a
 * `*.goal.md` file under `~/.coc/.../notes/Plans/`. This keeps the goal file
 * out of the repository working tree and lets the Notes/scratchpad UI open and
 * manually edit it. The directive lives here in CoC so the generic `grill-me`
 * skill stays host-agnostic.
 */
export function buildRalphGrillSuffix(autoFolderContext?: AutoFolderContext, options: RalphGrillSuffixOptions = {}): string {
    const multiAgentDirective = buildRalphMultiAgentGrillDirective(options.grill);
    const baseSuffix = multiAgentDirective
        ? `${RALPH_GRILL_SUFFIX}\n\n${multiAgentDirective}`
        : RALPH_GRILL_SUFFIX;

    if (options.workItemGoal) {
        const title = options.workItemGoal.title?.trim();
        const goalLabel = title ? ` "${title}"` : '';
        return `${baseSuffix}\n\nWork Item Goal${goalLabel}: this grilling session is bound to a local Goal item in the Work Items system. Do not create or require a Notes-backed \`.goal.md\` file for this workflow. When the user is done, emit the final \`## Goal\` spec in chat so the Work Item workflow can save it as an immutable Goal content version.`;
    }
    if (!autoFolderContext) return baseSuffix;

    const root = toForwardSlashes(autoFolderContext.tasksRoot);
    const filtered = autoFolderContext.existingFolders.filter(
        f => f !== 'archive' && !f.startsWith('archive/'),
    );
    const folderList = filtered.length > 0 ? filtered.join(', ') : '(none yet)';
    const fileBlock = `\
Goal file: persist the final goal spec as a file at \`${root}/<chosen-folder>/<descriptive-name>.goal.md\` so it appears in the Notes tab and can be opened and edited manually. Pick the most relevant existing folder or create a new kebab-case one (≤3 words). Existing folders: ${folderList}. Do not write the goal file into the repository working tree.`;

    return `${baseSuffix}\n\n${fileBlock}`;
}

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
    resolveSkillConfig: (wsId: string | undefined, workDir?: string) => Promise<{ skillDirectories?: string[]; disabledSkills?: string[] }>;
    /** Resolve workspace ID for a root path */
    resolveWorkspaceIdForPath: (rootPath: string) => Promise<string>;
    /** Active AI provider. Used to detect provider mismatches on follow-up resume. */
    provider?: 'copilot' | 'codex' | 'claude' | 'opencode' | 'freehand';
    /** Enables the gated multi-agent Ralph grilling prompt contract. */
    ralphMultiAgentGrillEnabled?: boolean;
    /**
     * Late-bound runtime capabilities (cron, `send_to_conversation`, MCP OAuth,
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
    /** Clean up resources (e.g. raw memory DB handles) after execution. */
    dispose?: () => void;
    /**
     * Dangerous-command guard wiring for this turn. Set only by the ask-mode
     * path — autopilot and Ralph are explicitly user-authorized and are not
     * gated. Omitted (or `{ enabled: false }`) leaves the turn exactly as it
     * was before the guard existed.
     */
    dangerousCommandGuard?: DangerousCommandGuardOptions;
    /** Optional gated Ralph grilling preflight plan generated by actual separate agents. */
    ralphGrillPlanning?: {
        setup: RalphGrillSetup;
        sourcePrompt: string;
        state: {
            plan?: RalphGrillQuestionPlanningResult;
        };
    };
}

// ============================================================================
// ChatBaseExecutor
// ============================================================================

export abstract class ChatBaseExecutor extends BaseExecutor {
    protected readonly approvePermissions: boolean;
    protected readonly defaultWorkingDirectory?: string;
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
    /** The `dangerousCommandGuard.enabled` admin flag, read per turn. */
    protected get dangerousCommandGuardEnabled(): boolean { return this.queueConfig.getDangerousCommandGuard().enabled; }
    protected readonly resolveSkillConfigFn: (wsId: string | undefined, workDir?: string) => Promise<{ skillDirectories?: string[]; disabledSkills?: string[] }>;
    protected readonly resolveWorkspaceIdForPathFn: (rootPath: string) => Promise<string>;
    /**
     * Late-bound runtime capabilities, held by identity. Always defined —
     * {@link EMPTY_EXECUTOR_RUNTIME} when the caller supplied none — so call
     * sites read `this.runtime.getX?.()` without a second optional hop.
     */
    protected readonly runtime: ChatExecutorRuntime;
    /** Active AI provider — used to guard against provider mismatches on follow-up resume. */
    protected readonly provider: 'copilot' | 'codex' | 'claude' | 'opencode' | 'freehand';
    protected readonly ralphMultiAgentGrillEnabled: boolean;
    /**
     * Per-provider model-metadata cache for reasoning-effort resolution. The
     * shared `modelMetadataStore` is warmed from the default provider only, so
     * non-default providers (Codex/Claude) resolve from their own `listModels()`
     * result, cached here to avoid re-spawning a CLI on every turn.
     */
    private readonly providerReasoningModelCache = new Map<ChatProvider, ModelInfo[]>();
    /** Each Sentinel chat's latest resolved turn settings, inherited by jobs `sentinel_jobs` creates. */
    private readonly sentinelRefrainDefaults = new Map<string, SentinelRefrainDefaults>();

    constructor(store: ProcessStore, options: ChatModeExecutorOptions, dataDir?: string) {
        super(store, dataDir);
        this.approvePermissions = options.approvePermissions !== false;
        this.defaultWorkingDirectory = options.workingDirectory;
        this.aiService = options.aiService;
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
        this.ralphMultiAgentGrillEnabled = options.ralphMultiAgentGrillEnabled === true;
        this.getTurnPerformanceRecorder = this.runtime.getTurnPerformanceStore;
    }

    /**
     * Register this turn in the shared bridge registry (when wired) so a cancel
     * can abort the in-flight `sendMessage` before any `sdkSessionId` exists,
     * and so the bridge aborts against `provider` — the provider this turn is
     * really being sent to, which during a cross-provider switch is not yet the
     * provider persisted on the process. Always returns a controller so the
     * signal can be passed to the SDK unconditionally.
     */
    protected registerTurnAbortController(processId: string, provider: ChatProvider): AbortController {
        const controller = new AbortController();
        this.runtime.inFlightTurns?.set(processId, {
            provider,
            controller,
            steer: (steeringId, dispatch) => controller.signal.aborted
                ? Promise.resolve(false)
                : this.steerRunningTurn(processId, steeringId, dispatch),
        });
        return controller;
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
     * turn reuses a live process; one-shot background executors (classification,
     * task-generation, note-create, resolve-comments) inherit the cold default so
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

    /** Resolve the current Sentinel's unattended CoC capabilities without a provider turn. */
    readonly runRefrainGate: RefrainGateOwnerRunner = async ({ workspaceId, processId, code, state, signal }) => {
        signal?.throwIfAborted();
        const owner = await this.store.getProcess(processId, workspaceId);
        signal?.throwIfAborted();
        if (!this.dataDir
            || owner?.id !== processId || owner.type !== 'chat'
            || owner.metadata?.workspaceId !== workspaceId || owner.metadata.mode !== 'sentinel'
            || owner.status === 'cancelled' || owner.status === 'cancelling') {
            throw new Error('Gate script owner is unavailable');
        }
        return runRefrainGateWithOwnerTools({ code, state, signal, ownerTools: this.buildOwnerScriptTools(owner, workspaceId, this.dataDir) });
    };

    /** Run a script with any chat's unattended CoC tools, narrowed to `allowTools`. No provider turn starts. */
    readonly runOwnerScript: OwnerScriptRunner = async ({ workspaceId, processId, code, state, allowTools, signal, includeMcpTools, completeMcpResults, toolOperation }) => {
        signal?.throwIfAborted();
        const owner = await this.store.getProcess(processId, workspaceId);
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
        const mode = owner.metadata?.mode as ChatMode | undefined;
        const provider = resolveRecordedProvider(owner) ?? this.provider;
        const workingDirectory = owner.workingDirectory ?? this.defaultWorkingDirectory;
        const cron = this.buildCronToolDeps(owner.id);
        return {
            dataDir, store: this.store,
            workspaceId, processId: owner.id, workingDirectory,
            followUpSuggestions: this.followUpSuggestions,
            sentinelNextSteps: normalizeChatMode(mode) === 'sentinel' && this.queueConfig.getSentinelNextStepsEnabled(),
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
            sentinelTodos: this.buildSentinelTodoDeps(owner.id, workspaceId, mode),
            // Background turns do not acquire attended Sentinel job authority.
            sentinelRefrains: this.buildSentinelRefrainsDeps(owner.id, workspaceId, mode, provider, true),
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
            getRegisterPrOutcome: () => this.runtime.getRegisterPrOutcome?.(),
        };
    }

    protected async getModelMetadataForReasoning(
        modelId: string | undefined,
        provider?: ChatProvider,
        service?: ISDKService,
    ): Promise<ModelInfo | undefined> {
        if (provider && provider !== 'copilot') {
            return service ? this.getProviderReasoningModel(provider, service, modelId) : undefined;
        }

        if (modelId) {
            let model = modelMetadataStore.getModel(modelId);
            if (!model && !modelMetadataStore.isInitialized()) {
                await modelMetadataStore.initialize(this.aiService as unknown as { listModels(): Promise<ModelInfo[]> });
                model = modelMetadataStore.getModel(modelId);
            }
            if (model) {
                return model;
            }
        }

        return undefined;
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
        const model = modelId ? await this.getProviderReasoningModel(provider, service, modelId) : undefined;
        assertCopilotImageModel(modelId, model);
    }

    private async getProviderReasoningModel(
        provider: ChatProvider,
        service: ISDKService,
        modelId: string | undefined,
    ): Promise<ModelInfo | undefined> {
        let models = this.providerReasoningModelCache.get(provider);
        if (!models) {
            if (typeof service.listModels !== 'function') {
                return undefined;
            }
            try {
                models = await service.listModels() as unknown as ModelInfo[];
                this.providerReasoningModelCache.set(provider, models);
            } catch {
                // Leave the cache unset so a later turn can retry discovery.
                return undefined;
            }
        }
        // Claude catalogs use CLI alias ids ('default'/'opus'/'haiku') while
        // configs and effort tiers may carry family aliases ('sonnet') or
        // legacy dashed/dotted ids — bridge those shapes. Other providers
        // match by exact id only.
        if (provider === 'claude') {
            return findClaudeCatalogModel(models, modelId);
        }
        return modelId ? models.find(m => m.id === modelId) : undefined;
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

    /** Build Memory V2 addon (redesigned coc-memory system). */
    protected buildMemoryV2Addon(
        workspaceId: string | undefined,
        query?: string,
        processId?: string,
    ): Promise<MemoryV2Addon> {
        return buildMemoryV2Addon(this.dataDir, workspaceId, query, processId);
    }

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
     * Apply the two prompt decorations both chat turn paths share: the
     * selected-skills directive and the repo-group member listing.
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

        return {
            prompt: appendRepoGroupContext(withSkills, injectedRepoGroupContext),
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
        this.store.registerFlushHandler?.(processId, () => this.flushConversationTurn(processId, true));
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
        this.backgroundTasks.clear(processId);
        // Rejected images never reached the provider, so no child can need them.
        if (opts.imagesAccepted) cleanupChatAttachmentTempDir(opts.imageTempDir, opts.attachments, opts.images);
        else if (opts.imageTempDir) cleanupTempDir(opts.imageTempDir);
        if (opts.pasteCleanup) { opts.pasteCleanup(); }
        opts.dispose?.();
        // Cancel any pending ask-user questions before cleanup
        this.cancelAskUserHandles(processId);
        try {
            await this.clearPendingAskUser(processId);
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
     * `sentinel_todos` wiring for one turn: Sentinel chats only. The owner is this chat,
     * so the tool can never write another chat's ledger.
     */
    protected buildSentinelTodoDeps(
        processId: string,
        workspaceId: string | undefined,
        mode: ChatMode | undefined,
    ): SentinelTodosToolDeps | undefined {
        if (normalizeChatMode(mode) !== 'sentinel' || !workspaceId) return undefined;
        const service = this.runtime.getSentinelTodos?.();
        return service ? {
            service, owner: { workspaceId, processId },
            getRefrains: () => this.runtime.getSentinelRefrainCommands?.()?.jobs,
            triggers: this.runtime.getTriggerInfra?.()?.sentinelOvertures,
        } : undefined;
    }

    /**
     * `sentinel_jobs` wiring for one turn: only the Sentinel chat that owns the
     * jobs, and only on turns a person started — gate notices, PR outcome reviews,
     * read-only and automation (cron/wakeup/trigger) turns get no new job
     * authority. Every call is still owner- and flag-checked server-side.
     */
    protected buildSentinelRefrainsDeps(
        processId: string,
        workspaceId: string | undefined,
        mode: ChatMode | undefined,
        provider: ChatProvider,
        unattended: boolean,
    ): SentinelRefrainsToolDeps | undefined {
        if (unattended || normalizeChatMode(mode) !== 'sentinel' || !workspaceId) return undefined;
        const commands = this.runtime.getSentinelRefrainCommands?.();
        if (!commands) return undefined;
        this.sentinelRefrainDefaults.set(processId, { provider });
        return { ...commands, owner: { workspaceId, processId }, defaults: () => this.sentinelRefrainDefaults.get(processId) ?? { provider } };
    }

    /** Records the turn's resolved model/effort for a chat wired with `sentinel_jobs`. */
    protected recordSentinelRefrainDefaults(processId: string, provider: ChatProvider, model: string | undefined, effort: string | undefined): void {
        if (!this.sentinelRefrainDefaults.has(processId)) return;
        this.sentinelRefrainDefaults.set(processId, { provider, ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
    }

    /**
     * `submit_scrub_findings` for a Coda child chat; its
     * first turn starting marks the run running. Other chats get nothing.
     */
    protected buildCodaFindingsTool(task: QueuedTask): Tool<any> | undefined {
        const context = getCodaChildContext(task.payload);
        const service = context && this.runtime.getSentinelCoda?.();
        if (!context) return undefined;
        if (!service) throw new Error('Sentinel Coda is disabled');
        service.markRunning(context);
        return createSubmitCodaFindingsTool({ service, context });
    }

    /**
     * `send_to_conversation` runtime for one turn. A turn a WhatsApp/Teams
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
            ralphGrillPlanningState?: { plan?: RalphGrillQuestionPlanningResult };
            /**
             * Connector request id, read when questions are emitted. Handed-off
             * jobs use their persisted messagingOrigin even without a request
             * receipt; approvals never leave the dashboard.
             */
            questionRelayRequestId?: () => string | undefined;
        },
    ): { enabled: boolean; deps: AskUserToolDeps } {
        return {
            enabled: this.askUser.enabled,
            deps: {
                emitQuestions: async (questionPayloads, control) => {
                    let enrichedQuestionPayloads = attachRalphGrillMetadataToAskUserPayloads(
                        questionPayloads,
                        opts.ralphGrillPlanningState?.plan,
                    );
                    const process = await this.store.getProcess(processId);
                    const origin = isMessagingJobOrigin(process?.metadata?.messagingOrigin)
                        ? process.metadata.messagingOrigin : undefined;
                    const requestId = opts.questionRelayRequestId?.() ?? (origin ? enrichedQuestionPayloads[0]?.batchId : undefined);
                    const relay = this.runtime.getAskUserQuestionRelay?.();
                    // A connector-started turn has nobody at the desktop
                    // dashboard, the only place a secret can be pasted.
                    if (requestId && relay?.owns?.({ processId, requestId, origin })) {
                        for (const question of enrichedQuestionPayloads) {
                            if (question.type === 'sensitive-input') control.resolveUnavailable(question.questionId);
                        }
                        enrichedQuestionPayloads = enrichedQuestionPayloads.filter(question => question.type !== 'sensitive-input');
                        if (enrichedQuestionPayloads.length === 0) return;
                    }
                    await this.store.updateProcess(processId, { pendingAskUser: enrichedQuestionPayloads });
                    for (const questionPayload of enrichedQuestionPayloads) {
                        this.store.emitProcessEvent(processId, {
                            type: 'ask-user',
                            askUser: questionPayload,
                        });
                    }
                    // Approvals and secrets are answered in the dashboard only.
                    const questions = enrichedQuestionPayloads.filter(question =>
                        !question.approval && question.type !== 'sensitive-input');
                    if (requestId && questions.length > 0) {
                        relay?.relay({ processId, requestId, origin, questions, control });
                    }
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
     * `chat-turn-system-message.ts`.
     */
    protected async buildFirstTurnSystemMessage(input: {
        task: QueuedTask;
        workingDirectory: string | undefined;
        memoryV2: MemoryV2Addon;
        toolGuidance: string;
        /** Whether `ask_user` survived the turn's tool filtering — see `askUserSurvivedFiltering`. */
        askUserAvailable: boolean;
    }): Promise<SystemMessageConfig | undefined> {
        const payload = input.task.payload as unknown as ChatPayload;
        return buildChatTurnSystemMessage({
            workingDirectory: input.workingDirectory,
            provider: payload.provider ?? this.provider,
            globalSystemPrompt: this.resolveGlobalSystemPrompt(),
            sentinel: normalizeChatMode(payload.mode) === 'sentinel',
            forEachGeneration: (() => {
                const context = getForEachContext({ payload });
                return isForEachGenerationContext(context) ? context : null;
            })(),
            mapReduceGeneration: (() => {
                const context = getMapReduceContext({ payload });
                return isMapReduceGenerationContext(context) ? context : null;
            })(),
            memoryV2: input.memoryV2,
            toolGuidance: input.toolGuidance,
            askUserAvailable: input.askUserAvailable,
            notePath: payload.context?.noteChat?.notePath,
        });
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
        const codaContext = getCodaChildContext(task.payload);

        // Resolved for the two consumers that still need it: the Ralph grilling
        // directive's `.goal.md` destination and the ask directive's `.plan.md`
        // destination. Artifact-bound chats want neither, so they skip the
        // mkdir + readdir entirely. Autopilot carries no save-location contract
        // at all, so it never resolves one.
        const autoFolderContext = isAsk && workingDirectory && !suppressesAutoFolder({ payload: task.payload })
            ? await this.buildAutoFolderContext(workingDirectory, payload.workspaceId, mode)
            : undefined;

        const processId = toQueueProcessId(task.id);

        const cronDeps = this.buildCronToolDeps(processId);

        const ralphGrillPlanningState: { plan?: RalphGrillQuestionPlanningResult } = {};
        const ctx = await buildChatTurnContext({
            dataDir: this.dataDir,
            store: this.store,
            workspaceId: payload.workspaceId,
            processId,
            query: prompt,
            followUpSuggestions: this.followUpSuggestions,
            sentinelNextSteps: isAsk && normalizeChatMode(payload.mode) === 'sentinel' && this.queueConfig.getSentinelNextStepsEnabled(),
            enqueueChat: this.runtime.getEnqueueChat?.(),
            launchRalph: this.runtime.getLaunchRalph?.(),
            sendMessage: this.runtime.getSendMessage?.(),
            sendToConversationRuntime: this.sendToConversationRuntimeFor(processId, payload.relayRequestId ?? task.id, payload.workspaceId),
            scheduleWakeup: cronDeps.scheduleWakeup,
            cronTools: cronDeps.cronTools,
            systemOne: this.buildSystemOneDeps(processId, payload.workspaceId, workingDirectory),
            kustoRuntime: this.runtime.getKustoRuntime?.(),
            canvasExtensionRuntime: this.runtime.getCanvasExtensionRuntime?.(),
            ownerScriptRunner: this.runtime.getOwnerScriptRunner?.(),
            browserRuntime: this.runtime.getBrowserControlRuntime?.(),
            browserState: this.runtime.getBrowserToolState?.(),
            browserSignal: signal,
            browserActivation: 'resumedFrom' in payload ? false : undefined,
            // Autopilot-only: ask mode is read-only and never opens PRs.
            createPullRequest: isAsk ? undefined : this.buildCreatePullRequestDeps(processId, payload.workspaceId, workingDirectory),
            // Sentinel runs on the ask path; only it gets the to-do ledger tool.
            sentinelTodos: isAsk ? this.buildSentinelTodoDeps(processId, payload.workspaceId, payload.mode) : undefined,
            sentinelRefrains: isAsk ? this.buildSentinelRefrainsDeps(processId, payload.workspaceId, payload.mode,
                payload.provider ?? this.provider, !!codaContext || !!readAutomationTurnSource(payload.context as Record<string, unknown> | undefined)) : undefined,
            codaFindings: isAsk ? this.buildCodaFindingsTool(task) : undefined,
            // Registered in autopilot too, so the tool block is identical to
            // ask mode and a mid-chat mode switch does not invalidate the
            // conversation's prefix cache. An autopilot chat open in the
            // dashboard is attended, so the question is answerable.
            onLlmToolApprovalDecision: (record) => this.recordLlmToolApproval(processId, record),
            includeToolScripting: (payload.provider ?? this.provider) !== 'codex',
            onNestedToolEvent: this.buildNestedToolEventHandler(processId),
            workingDirectory,
            askUser: this.buildAskUserWiring(processId, {
                computeTurnIndex: () => 1,
                ...(codaContext ? { isInteractive: () => false } : {}),
                ...(isAsk
                    ? { ralphGrillPlanningState, questionRelayRequestId: () => payload.relayRequestId ?? task.id }
                    : { isInteractive: () => true }),
            }),
        });
        this.setAskUserHandles(processId, {
            askApproval: ctx.askUser!.askApproval,
            answerQuestion: ctx.askUser!.answerQuestion,
            skipQuestion: ctx.askUser!.skipQuestion,
            answerQuestions: ctx.askUser!.answerQuestions,
            cancelAll: ctx.askUser!.cancelAll,
            hasPending: ctx.askUser!.hasPending,
        });

        // Grilling is an ask-mode contract (it produces a `.goal.md` spec for a
        // later Ralph run); an autopilot first turn never enters it.
        const isGrilling = isAsk && payload.context?.ralph?.phase === 'grilling';
        const workItemGoalGrilling = payload.context?.workItemGoalGrilling;
        const ralphGrillSetup = isAsk && this.ralphMultiAgentGrillEnabled
            ? payload.context?.ralph?.grill
            : undefined;

        const systemMessage = await this.buildFirstTurnSystemMessage({
            task,
            workingDirectory,
            memoryV2: ctx.memoryV2,
            toolGuidance: ctx.toolGuidance,
            askUserAvailable: this.askUserSurvivedFiltering(ctx.tools),
        });

        // When this is a Ralph grilling session, prepend the grilling directive
        // (skill pointer, machine contract, and output destination) to the user
        // prompt so the model receives it on every grilling turn.
        const grilledPrompt = isGrilling
            ? `${buildRalphGrillSuffix(autoFolderContext, { workItemGoal: workItemGoalGrilling, grill: ralphGrillSetup })}\n\n${prompt}`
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
        // A sentinel chat runs on the ask path (same permissions and tools) but
        // its directive adds the dispatcher rules, so it names its own mode.
        const directiveMode: ChatMode = isAsk && normalizeChatMode(payload.mode) === 'sentinel' ? 'sentinel' : mode;
        const modeDirective = buildChatModeDirective({
            mode: directiveMode,
            modeInstructions: await loadChatModeInstructions(workingDirectory, directiveMode),
            planSaveContext: suppressesPlanSaveGuidance({ payload: task.payload })
                ? undefined
                : autoFolderContext,
        });
        await persistChatModeContextOnUserTurn(this.store, processId, modeDirective);
        // Initial Sentinel context also carries the chat's saved additional
        // instructions (kept out of the recorded marker).
        const additionalInstructions = directiveMode === 'sentinel'
            ? await resolveAdditionalInstructionsBlock(
                this.store, processId, this.queueConfig.getSentinelAdditionalInstructionsEnabled())
            : undefined;
        const effectivePrompt = prependChatModeDirective(
            ctx.browserPrompt ? `${ctx.browserPrompt}\n\n${grilledPrompt}` : grilledPrompt,
            withAdditionalInstructions(modeDirective, additionalInstructions));

        return {
            agentMode: (isAsk ? 'interactive' : 'autopilot') as AgentMode,
            systemMessage,
            tools: ctx.tools,
            effectivePrompt,
            excludedTools: ctx.excludedTools,
            dispose: ctx.dispose,
            // Ask mode only. Autopilot's shell calls are already
            // user-authorized by the mode itself, so gating them would prompt
            // for something the user just asked for.
            ...(isAsk
                ? {
                    dangerousCommandGuard: this.buildDangerousCommandGuardWiring(processId, {
                        // Coda children run unattended, including manual starts.
                        isInteractive: () => !codaContext,
                    }),
                }
                : {}),
            ...(isGrilling && ralphGrillSetup?.enabled === true
                ? { ralphGrillPlanning: { setup: ralphGrillSetup, sourcePrompt: prompt, state: ralphGrillPlanningState } }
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

    private emitRalphGrillPlanningProgress(processId: string, progress: RalphGrillPlanningProgress): void {
        try {
            this.store.emitProcessEvent(processId, {
                type: 'ralph-grill-planning',
                ralphGrillPlanning: progress,
            } as unknown as ProcessOutputEvent);
        } catch (err) {
            getLogger().debug(
                LogCategory.AI,
                `[ChatModeExecutor] Failed to emit Ralph grill planning progress for ${processId}: ${err instanceof Error ? err.message : String(err)}`,
            );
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
        const process = await this.store.getProcess(processId, expectedWorkspaceId);
        const workspaceId = process?.metadata?.workspaceId;
        if (!process || typeof workspaceId !== 'string' || !workspaceId) {
            throw new Error('Conversation tool inventory owner not found');
        }
        const turnIndex = assistantTurnIndex ?? ((process.conversationTurns ?? [])
            .reduce((max, turn) => Math.max(max, turn.turnIndex), -1) + 1);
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
    async execute(task: QueuedTask, prompt: string): Promise<ChatModeExecutionResult> {
        const processId = toQueueProcessId(task.id);
        const provider = (task.payload as unknown as ChatPayload).provider ?? this.provider;
        const turnAbort = this.registerTurnAbortController(processId, provider);
        let inventoryCapture: Awaited<ReturnType<ChatBaseExecutor['beginToolInventoryCapture']>>;
        try {
            inventoryCapture = await this.beginToolInventoryCapture(
                processId, provider, turnAbort.signal,
                (task.payload as unknown as ChatPayload).workspaceId,
            );
            return await this.executeTurn(task, prompt, turnAbort, inventoryCapture);
        } finally {
            inventoryCapture?.dispose();
            this.releaseTurnAbortController(processId, turnAbort);
        }
    }

    private async executeTurn(
        task: QueuedTask, prompt: string, turnAbort: AbortController,
        inventoryCapture?: Awaited<ReturnType<ChatBaseExecutor['beginToolInventoryCapture']>>,
    ): Promise<ChatModeExecutionResult> {
        const processId = toQueueProcessId(task.id);
        const payload = task.payload as unknown as ChatPayload;
        const workingDirectory = payload.workingDirectory || payload.folderPath || this.defaultWorkingDirectory;

        let { agentMode, systemMessage, tools, effectivePrompt, excludedTools, dispose: modeDispose, ralphGrillPlanning, dangerousCommandGuard } = await this.buildModeOptions(task, prompt, workingDirectory, turnAbort.signal);
        // Specialized chat executors keep their own bundles but share the browser turn context.
        if (!getCodaChildContext(task.payload) && !tools.some(tool => tool.name === 'browser')
            && this.runtime.getBrowserControlRuntime?.()?.getEnabled()) {
            const browser = await buildChatTurnContext({
                browserOnly: true, dataDir: this.dataDir, store: this.store,
                workspaceId: payload.workspaceId, processId, query: prompt,
                browserRuntime: this.runtime.getBrowserControlRuntime?.(),
                browserState: this.runtime.getBrowserToolState?.(),
                browserSignal: turnAbort.signal,
                browserActivation: 'resumedFrom' in payload ? false : undefined,
                onLlmToolApprovalDecision: record => this.recordLlmToolApproval(processId, record),
            });
            tools.push(...browser.tools);
            if (browser.browserPrompt) effectivePrompt = `${browser.browserPrompt}\n\n${effectivePrompt}`;
        }

        this.persistSystemPromptAsync(processId, task.type, systemMessage?.content);

        // task.createdAt is the enqueue timestamp, so queue wait stays
        // reconstructable from the raw row.
        this.beginChatTurn(processId, { enqueuedAt: task.createdAt });

        // Rehydrate externalized images from blob store before image decoding
        await rehydrateImagesIfNeeded(payload as unknown as Record<string, unknown>);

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
        let imagesAccepted = false;
        try {
            await assertIncomingImageFiles(payloadRecord.attachments, payloadImages, preBuiltTempDir,
                this.dataDir ?? path.join(os.homedir(), '.coc'), payload.workspaceId, turnAbort.signal);
            assertChatImageTransport(taskProvider, attachments, workingDirectory);
            if (chatMode === 'sentinel' && this.queueConfig.getSentinelTargetAutocompleteEnabled()) effectivePrompt = withSentinelTargetContext(effectivePrompt);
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
                const label = taskProvider === 'codex' ? 'Codex' : taskProvider === 'claude' ? 'Claude' : taskProvider === 'opencode' ? 'OpenCode' : taskProvider === 'freehand' ? 'Freehand' : 'Copilot';
                throw new Error(`${label} SDK not available: ${availability.error || 'unknown reason'}`);
            }

            const timeoutMs = task.config.timeoutMs ?? this.defaultTimeoutMs;
            const idleTimeoutMs = this.defaultIdleTimeoutMs;
            const taskWorkspaceId = payload.workspaceId;
            const { skillDirectories, disabledSkills } = await this.resolveSkillConfigFn(taskWorkspaceId, workingDirectory);
            const decorated = await this.decorateChatTurnPrompt({
                processId,
                prompt: effectivePrompt,
                workspaceId: taskWorkspaceId,
                selectedSkillNames: resolvePayloadSkillNames(payload as unknown as ChatPayload | PrClassificationPayload),
                skillDirectories,
                disabledSkills,
                // Unconditional: this path only ever opens a brand-new SDK
                // session, which is exactly the first-turn case the follow-up
                // path re-injects for.
                shouldInjectRepoGroup: () => true,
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
                getModelMetadata: (modelId) =>
                    this.getModelMetadataForReasoning(modelId, taskProvider, effectiveAiService),
            });
            const effectiveModel = policy.resolvedModel;
            policyModelId = policy.modelId;
            policyReasoningEffort = policy.reasoningEffort;
            this.recordSentinelRefrainDefaults(processId, taskProvider, policy.resolvedModel, policy.reasoningEffort);
            await this.assertChatImageModel(taskProvider, effectiveAiService, policy.modelId, attachments);
            imagesAccepted = true;

            if (ralphGrillPlanning?.setup.enabled === true) {
                this.emitRalphGrillPlanningProgress(
                    processId,
                    buildRalphGrillPlanningStartedProgress(
                        ralphGrillPlanning.setup,
                        this.getRalphGrillState(processId),
                    ),
                );
                const questionPlan = await planRalphGrillCandidateQuestions(
                    {
                        aiService: effectiveAiService,
                        resolveAiServiceForProvider: this.runtime.resolveAiServiceForProvider,
                        resolveModelForProvider,
                    },
                    {
                        setup: ralphGrillPlanning.setup,
                        prompt: ralphGrillPlanning.sourcePrompt,
                        defaultProvider: taskProvider,
                        ...(effectiveModel ? { defaultModel: effectiveModel } : {}),
                        ...(policy.reasoningEffort ? { reasoningEffort: policy.reasoningEffort } : {}),
                        workingDirectory,
                        timeoutMs,
                        skillDirectories,
                        disabledSkills,
                        previousState: this.getRalphGrillState(processId),
                    },
                );
                ralphGrillPlanning.state.plan = questionPlan;
                this.setRalphGrillState(processId, buildRalphGrillProcessStateFromPlan(
                    questionPlan,
                    this.getRalphGrillState(processId),
                ));
                this.emitRalphGrillPlanningProgress(
                    processId,
                    buildRalphGrillPlanningCompletedProgress(questionPlan),
                );
                const questionPlanBlock = formatRalphGrillQuestionPlanForPrompt(questionPlan);
                if (questionPlanBlock) {
                    effectivePrompt = `${effectivePrompt}\n\n${questionPlanBlock}`;
                }
                if (questionPlan.terminal) {
                    tools = tools.filter(tool => tool.name !== 'ask_user');
                    this.clearAskUserHandles(processId);
                }
            }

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
                    systemMessage,
                    tools,
                    excludedTools,
                    skillDirectories,
                    disabledSkills,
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
            result = await effectiveAiService.sendMessage(sendOptions)
                .finally(() => inventoryCapture?.dispose()) as SDKInvocationResult;
            await this.settleSteering(processId);

            if (!result.success) {
                throw new Error(result.error || 'AI execution failed');
            }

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
                response: result.response || '(Task completed via tool execution — no text response produced)',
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

            if (partial.hasPartial) {
                const errorMsg = err instanceof Error ? err.message : String(err);
                try {
                    await this.appendFinalConversationTurn(
                        processId,
                        (turnIndex) => ({
                            role: 'assistant' as const,
                            content: partial.content || `Error: ${errorMsg}`,
                            timestamp: new Date(),
                            turnIndex,
                            timeline: partial.timeline,
                            interrupted: true,
                            interruptionReason: errorMsg,
                            ...(partial.suggestions ? { suggestions: partial.suggestions } : {}),
                            ...turnProviderAttribution(taskProvider, turnSegmentId),
                        }),
                        { filterStreaming: true },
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

function resolvePayloadSkillNames(payload: ChatPayload | PrClassificationPayload): string[] | undefined {
    const topLevelSkills = (payload as unknown as { skills?: unknown }).skills;
    if (Array.isArray(topLevelSkills)) {
        return topLevelSkills.filter((skill): skill is string => typeof skill === 'string');
    }
    return (payload as ChatPayload).context?.skills;
}

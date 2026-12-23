/**
 * `registerAllRoutes` consolidates all registerXxxRoutes calls so that
 * `createExecutionServer` only deals with infrastructure setup.
 */

import { createChatReadOps, type ChatReadOps } from '../processes/chat-read-ops';
import { createChatActivityWatch, type ChatActivityWatch } from '../rpc/chat-activity';
import { EnvironmentStore } from '@plusplusoneplusplus/coc-native';
import { getOrCreateServerIdentity } from '@plusplusoneplusplus/coc-native';
import * as fs from 'fs';
import * as path from 'path';
import type { BackgroundScheduler } from '../schedule/background-scheduler';
import { createProjectChatReconciler, PROJECT_CHATS_RECONCILE_MS } from '../workspaces/project-chat-ownership';
import {
    archiveResolvedThreads,
    pullRequestTaskIdsFromDatabase,
    RESOLVED_THREAD_ARCHIVE_EVERY_MS,
    type ResolvedThreadArchiverDeps,
} from '../workspaces/resolved-thread-archiver';
import { CanvasStore } from '../canvas/canvas-store';
import { getServerLogger } from '../logging/server-logger';
import type { Route } from '../types';
import type { ProcessStore, TaskQueueManager, CreateTaskInput, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import type { ISDKService } from '../../agents';
import { sdkServiceRegistry, CopilotSDKService, CodexSDKService, ClaudeSDKService, SDK_PROVIDER_CLAUDE, SDK_PROVIDER_CODEX, SDK_PROVIDER_FREEHAND, setWslAgentFolders } from '../../agents';
import { toQueueProcessId } from '@plusplusoneplusplus/forge';
import type { ProcessWebSocketServer } from '../streaming/websocket';
import type { MultiRepoQueueRouter } from '../queue/multi-repo-queue-router';
import type { SqliteQueuePersistence } from '../queue/sqlite-queue-persistence';
import type { ScheduleManager } from '../schedule/schedule-manager';
import type { RepoEventPoller } from '../schedule/repo-events/repo-event-poller';
import { registerApiRoutes } from '../core/api-handler';
import { registerQueueRoutes } from '../queue/queue-handler';
import type { QueueOps } from '../queue/queue-ops';
import { claimProjectOrchestrator, decodeChatPayloadAttachments, prepareTaskForEnqueue } from './queue-enqueue';
import { enqueueViaBridge, validateAndParseTask } from './queue-shared';
import type { QueueGlobalState } from './queue-shared';
import { buildChatTaskSpec, type EnqueueChatFn, type SendMessageFn, type SendToConversationEffortTier, type SendToConversationRuntimeOptions } from '../llm-tools/send-to-conversation-tool';
import { cancelConversation } from '../processes/cancel-conversation';
import { featureFlags } from '../feature-flags';
import { BrowserToolStateStore } from '../llm-tools/browser-tools';
import { createSendMessageCapability } from '../processes/send-message-capability';
import type { PeerChannel } from '../peers/peer-channel';
import { registerThreadMessages } from '../peers/thread-messages';
import { registerSandboxChanges } from '../peers/sandbox-changes';
import { registerThreadRuns, startThreadRuns } from '../peers/thread-runs';
import { registerThreadStart, startedSandbox, THREAD_START, THREAD_START_TIMEOUT_MS, type ThreadStartResult } from '../peers/thread-start';
import { DelegatedJobStore } from '../delegation/delegated-job-store';
import { RemoteDelegationRequestStore } from '../delegation/remote-delegation-request-store';
import { createThreadRunReporter, DEFAULT_THREAD_RESULT_BATCHING } from '../sandboxes/thread-run-reports';
import { createRemoteDelegationOps, type RemoteDelegationOps } from '../delegation/remote-delegation-ops';
import { RemoteDelegationAdmissionStore } from '../delegation/remote-delegation-admission-store';
import { RemoteDelegationResults } from '../delegation/remote-delegation-results';
import { RemoteDelegationReturn } from '../delegation/remote-delegation-return';
import { RalphSessionStore } from '@plusplusoneplusplus/coc-native';
import { DelegatedJobResults } from '../delegation/delegated-job-results';
import { DelegatedJobReviews } from '../delegation/delegated-job-reviews';
import { ProcessMessageDeliveryService } from '../processes/process-message-delivery-service';
import { compactProcess } from '../processes/compact-process';
import { registerTaskRoutes } from '../tasks/tasks-handler';
import { createTasksFileOps, type TasksFileOps } from '../tasks/tasks-file-ops';
import { createLanguageServerOps } from '../language-servers';
import { createFrontVoiceOps } from '../voice/front-voice';
import { createVoiceOps, type VoiceOps } from '../voice/voice-ops';
import { registerAdminRoutes, type AdminDataOps } from '../admin/admin-handler';
import { createTaskCommentKind } from '../tasks/comments/task-comments-handler';
import { createDiffCommentKind } from '../tasks/comments/diff-comments-handler';
import { createCommentOps, type CommentOps } from '../comments/comment-ops';
import { createNoteChatOps, type NoteChatOps } from '../notes/note-chat-binding-ops';
import { createArtifactCommentKind } from '../canvas/canvas-comments-handler';
import { createPageCommentKind, setPageCommentListener } from '../comments/page-comments';
import { createSideNoteOps, type SideNoteOps } from '../processes/chat-sidenotes/side-note-ops';
import { registerCanvasRoutes } from '../canvas/canvas-routes';
import type { CanvasExtensionRuntime } from '../canvas-extensions/instance-service';
import { createSkillOps } from '../skills/skill-ops';
import { createMcpConfigOps, type McpConfigOps } from './mcp-config-ops';
import { createMcpExtensions } from '../rpc/mcp-extensions';
import type { ChangeFeed } from '../rpc/change-feed';
import { createLlmToolExtensions } from '../rpc/llm-tool-extensions';
import { createLlmToolsConfigOps } from '../llm-tools/llm-tools-config-ops';
import type { FileServiceDeps } from '../rpc/file-service';
import { createProjectFileOps, type ProjectFileOps } from '@plusplusoneplusplus/coc-native';
import { createPullRequestActions, warmPullRequestWorkspaceCache, type PullRequestActions } from '../repos/pr-routes';
import { RepoTreeService } from '../repos/tree-service';
import { createChatTerminalLauncher, type LaunchChatTerminal } from '../processes/process-resume-handler';
import { createNoteCommentKind, registerNotesImageRoutes } from '../notes/notes-handler';
import { createNotesRootOps, type NotesRootOps } from '@plusplusoneplusplus/coc-native';
import { readRepoPreferences, updateRepoPreferences } from '../preferences-handler';
import { createFilePreviewOps, type FilePreviewOps } from '../tasks/file-preview-ops';
import { registerScheduleRoutes } from '../schedule/schedule-handler';
import { createScheduleExtras, type ScheduleExtras } from '../schedule/schedule-extras';
import { createStatsOps, type StatsOps } from '../admin/stats-ops';
import type { TurnPerformanceStore } from '@plusplusoneplusplus/coc-native';
import { createPromptSuggestionOps, type PromptSuggestionOps } from '../processes/prompt-suggestion-ops';
import { TaskGroupService } from '../task-groups/task-group-service';
import { syncRalphSessionToTaskGroup } from '../task-groups/feature-sync';
import { registerRalphSessionChangeListener } from '@plusplusoneplusplus/coc-native';
import { createChatUpdates, type ChatUpdates, type ChatUpdateStore } from '../processes/chat-updates';
import { createChatActions, type ChatActions } from '../processes/chat-actions';
import { createChatSettingsOps, type ChatSettingsOps } from '../processes/chat-settings-ops';
import { createChatListOps, type ChatListStore } from '../processes/chat-list-ops';
import { createTurnActions, type TurnActions } from '../processes/turn-actions-ops';
import { createAutoPulls, type AutoPulls } from '../git/auto-pull-service';
import { createSafePullDepsFactory } from '../git/safe-pull';
import type { NotesGitTimerManager } from '../notes/git/notes-git-timer-manager';
import { createRepoChatHistoryOps, tryDeleteHistoryEntry, type RepoChatHistoryOps } from '../processes/repo-chat-history-ops';
import { createFrontTerminalOps } from '../terminal/front-terminals';
import { createTerminalOps, type TerminalOps } from '../terminal/terminal-ops';
import { resolveWorkspaceMcp } from '../workspaces/workspace-mcp-resolver';
import { registerRepoGroupRoutes } from '../workspaces/repo-group-handler';
import { createProjectActivityOps, type ProjectActivityOps } from '../workspaces/project-activity-ops';
import { readRepoQueueSnapshot } from './queue-stats';
import { DEFAULT_CONFIG, getResolvedConfigWithSource, loadConfigFile, updateConfigFile, getConfigFilePath } from '../../config';
import type { ResolvedCLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import type { RuntimeConfigService } from '../../config/runtime-config-service';
import { type ChatMode, type ChatProvider } from '../tasks/task-types';
import type { TerminalSessionManager } from '@plusplusoneplusplus/coc-native';
import { createRemoteServers, frontOwnedRemoteServers, type RemoteServers } from '../servers/remote-servers';
import { createWorkspaceDirectory, type RemoteServerSource } from '../servers/workspace-directory';
import { RemoteServerStore } from '../servers/remote-server-store';
import { DevTunnelConnector } from '../servers/devtunnel-connector';
import type { FrontRemoteServers } from '../servers/front-remote-servers';
import type { SshConnector } from '../servers/ssh-connector';
import { createRalphSessionOps, type RalphSessionOps } from '../ralph/ralph-session-ops';
import { prepareRalphGrilling } from '../ralph/grilling-ops';
import { launchRalphSession, type LaunchRalphFn } from '../ralph/ralph-launch-service';
import { createRemoteDelegationLaunch } from '../delegation/remote-delegation-launch';
import type { GitServiceDeps } from '../rpc/git-service';
import { RemoteProjectChats, projectCopySource } from '../sandboxes/remote-project-chats';
import { pluginSnapshotForSandbox } from '../sandboxes/sandbox-plugin-snapshot';
import { isRepoGroupWorkspaceId, readRepoGroup, updateRepoGroup } from '../workspaces/repo-group-workspace';
import { createProjectPauseOps } from '../workspaces/project-pause';
import { createProjectUsageOps } from '../workspaces/project-usage';
import { createChatPullRequests, type ChatPullRequests } from '../rpc/chat-pull-requests';
import { createProjectNotifier } from '../workspaces/project-notifications';
import { createCocClient, createCocTransport, ProjectService } from '@plusplusoneplusplus/coc-api';
import { threadReminderJob } from '../workspaces/thread-reminders';
import { resolveRequestedThreads, THREAD_RESOLVE_POLL_MS } from '../processes/thread-auto-resolve';
import { resolveOwningProject } from '../workspaces/repo-group-chat-context';
import { queueFirstChatOnce } from '../sandboxes/first-chat';
import { isSandboxWorkspaceId, readSandboxRecordByWorkspace, SANDBOX_WORKSPACE_PREFIX, SandboxService } from '../sandboxes/sandbox-service';
import { createServerList } from '../servers/server-list';
import { createServerActions } from '../servers/server-actions';
import { createSandboxActions } from '../servers/sandbox-actions';
import { WslSandboxLocation } from '../sandboxes/sandbox-wsl';
import { createLocalSandboxClient } from '../rpc/sandbox-service';
import { createSandboxGitCredentials } from '../sandboxes/sandbox-git-credentials';
import { backfillSandboxPullRequests } from '../sandboxes/sandbox-pr-record';
import { createSandboxBranchMergedReader, createSandboxPullRequestStateReader, SANDBOX_PR_STATE_POLL_MS } from '../sandboxes/sandbox-pr-state';
import { createDecisionService, type DecisionService } from '../decisions/decision-service';
import { DreamIdleScheduler } from '../dreams/dream-idle-scheduler';
import type { CronStore } from '../cron/cron-types';
import type { CronExecutor, CronEventEmit } from '../cron/cron-executor';
import type { WakeupStore } from '../cron/wakeup-types';
import type { WakeupExecutor } from '../cron/wakeup-executor';
import type { ChatAutomationDeps } from '../rpc/chat-automations';
import { createPrRepairOwnerValidator } from '../triggers/pr-repair-owner';
import { createProcessWorkspaceResolver } from '../processes/process-workspace-resolver';
import type { TriggerStore } from '../triggers/trigger-store';
import type { TriggerManager, TriggerEventEmit } from '../triggers/trigger-manager';
import { createClaudeMcpOAuthStore, createCodexMcpOAuthStore, createMcpOauthOps, type McpOauthOps } from '../mcp-oauth';
import type { McpOauthManager } from '../mcp-oauth';
import { fromProjectUsageResponse, type ProjectServiceDeps } from '../rpc/project-service';
import type { SandboxServiceDeps } from '../rpc/sandbox-service';
import type { ProviderExtensionDeps } from '../rpc/provider-extensions';
import type { ExtensionServiceDeps } from '../rpc/extension-service';
import type { SettingServiceDeps } from '../rpc/setting-service';
import { checkSdkAvailability } from '../agent-providers/sdk-availability';
import { AgentProvidersQuotaCache } from '../agent-providers/quota-cache';
import type { AgentProvidersRouteContext } from '../agent-providers/agent-providers-routes';
import { QuotaPauseWatcher } from '../agent-providers/quota-pause-watcher';
import { UsageLimitRetryService, type UsageLimitRetryWakeups } from '../agent-providers/usage-limit-retry';
import { RestartResumeService } from '../agent-providers/restart-resume';
import type { AutoProviderAvailabilityMap, AutoProviderResolutionResult } from '@plusplusoneplusplus/coc-shared/coc';
import { ChatLayout, LOCAL_SANDBOX_SERVER_ID, storeOwner } from '@plusplusoneplusplus/coc-native';
import { resolveAutoAgentProvider } from '@plusplusoneplusplus/coc-native';
import { createNotesMirrorOps, type NotesMirrorOps } from '../sync/notes-mirror-ops';
import type { SyncEngine } from '../sync/sync-engine';
import { createTeamsMessaging } from '../messaging/teams-messaging-handler';
import { TeamsMessagingManager } from '../messaging/teams-messaging-manager';
import { createWhatsAppMessaging } from '../messaging/whatsapp-messaging-handler';
import type { MessagingConnectionOps } from '../rpc/messaging-connections';
import { createChatMessageOps, type ChatMessageOps } from '../processes/chat-message-ops';
import type { WhatsAppMessagingManager } from '../messaging/whatsapp-messaging-manager';
import { WhatsAppBindings, WhatsAppBindingReleaseError } from '../messaging/whatsapp-bindings';
import { incomingImageTaskPayload, type PreparedIncomingImages } from '../messaging/incoming-images';
import { WhatsAppCommandRouter } from '../messaging/whatsapp-command-router';
import type { MessagingChatMode } from '@plusplusoneplusplus/coc-native';
import { createMessagingChatModeResolver } from '../messaging/messaging-chat-mode';
import { createProjectOrchestratorLookup, projectOrchestratorContext } from '../messaging/project-orchestrator';
import { WhatsAppAnswerRelay, createWhatsAppNoticeTransport, createWhatsAppQuestionTransport } from '../messaging/whatsapp-answer-relay';
import { MessagingJobNotices, type ConnectorEcho } from '../messaging/job-notices';
import { createAutoCompactionOrigins } from '../messaging/auto-compaction-origins';
import { AskUserQuestionRelayHub, type AskUserQuestionRelay } from '../messaging/ask-user-relay';
import { createTeamsIc3OwnCommandLaunch } from '../messaging/teams-ic3-own-command-launch';
import { createTeamsIc3OwnCommandsRuntime } from '../messaging/teams-ic3-own-commands-runtime';
import { createTeamsReactionLaunch } from '../messaging/teams-reaction-launch';
import { createTeamsReactionExecution } from '../messaging/teams-reaction-execution';
import { createTeamsReactionRuntime } from '../messaging/teams-reaction-runtime';
import { sendTeamsReactionResult } from '../messaging/teams-reaction-reply';
import { resolveTeamsReactionOutcome } from '../messaging/teams-reaction-outcome';
import type { ResolveDefaultProviderOptions } from './queue-shared';
import { ActiveWorkspaceTracker } from '../dashboard/active-workspace-tracker';
import { ActiveWorkspaceBackgroundRefresher } from '../dashboard/active-workspace-background-refresher';
import { registerDreamArea } from './dream-wiring';
import type { DreamOps } from '../dreams/dream-ops';

export interface RegisterRoutesOptions {
    store: ProcessStore;
    /** Server-wide owner for background timers (Sentinel schedules, idle dreams, ...). */
    backgroundScheduler: BackgroundScheduler;
    /** Change signals for dashboards' `changes` streams (absent in some tests). */
    changeFeed?: ChangeFeed;
    /** Typed events to and from other CoC servers (absent in some tests). */
    peerChannel?: PeerChannel;
    bridge: MultiRepoQueueRouter;
    queueFacade: TaskQueueManager;
    scheduleManager: ScheduleManager;
    /** Source status and skip log for schedules' repo-event triggers. */
    repoEventPoller?: RepoEventPoller;
    notesGitTimerManager: NotesGitTimerManager;
    dataDir: string;
    configPath: string | undefined;
    globalWorkspaceRootPath: string;
    resolvedAiService: ISDKService;
    /** Shared decision service (decision API + `system_one` tool). Defaults to one with no Copilot service, which answers 503. */
    decisionService?: DecisionService;
    getWsServer: () => ProcessWebSocketServer;
    queuePersistence: SqliteQueuePersistence;
    getTerminalSessionManager?: () => TerminalSessionManager | undefined;
    resolvedConfig?: ResolvedCLIConfig;
    runtimeConfigService?: RuntimeConfigService;
    canvasExtensionRuntime?: CanvasExtensionRuntime;
    remoteServerStore?: RemoteServerStore;
    /** Instead of the store and the connectors, when `coc-server` owns the remote servers. */
    frontRemoteServers?: FrontRemoteServers;
    remoteServerConnector?: DevTunnelConnector;
    remoteServerSshConnector?: SshConnector;
    getLocalBaseUrl?: () => string | undefined;
    cronStore?: CronStore;
    cronExecutor?: CronExecutor;
    /** Durable one-shot wakeups, listed and cancelled as chat automations. */
    wakeupStore?: WakeupStore;
    wakeupExecutor?: WakeupExecutor;
    /** Durable wakeups for usage-limit auto-retry; undefined when Cron & Wakeups is off. */
    usageLimitRetryWakeups?: UsageLimitRetryWakeups;
    /** Chats the startup sweep failed mid-turn; each gets a "continue" resume. */
    restartInterruptedProcessIds?: readonly string[];
    /** Called once those resumes are scheduled (or there is nothing to schedule them with). */
    onRestartResumesScheduled?: () => void;
    triggerStore?: TriggerStore;
    triggerManager?: TriggerManager;
    triggerEmit?: TriggerEventEmit;
    mcpOauthManager?: McpOauthManager;
    resolveAiServiceForProvider?: (provider: ChatProvider) => ISDKService;
    cronEmit?: CronEventEmit;
    hostname?: string;
    syncEngines?: Map<string, SyncEngine>;
    /** Late-bound accessor for the turn-performance metric store (TTFT/TPS stats route). */
    getTurnPerformanceStore?: () => TurnPerformanceStore | undefined;
    toolInventoryStore?: import('./api-shared').ApiRouteContext['toolInventoryStore'];
    /**
     * Publish the bound in-process enqueue capability back to the server layer so
     * the late-bound getter passed to the queue infrastructure (created before
     * routes) can hand it to executors. Powers the `send_message`
     * tool. The callback runs the same machinery ChatService.CreateChat (`task`) uses
     * (`prepareTaskForEnqueue` + `enqueueViaBridge`) against the shared global
     * queue state.
     */
    setEnqueueChat?: (fn: EnqueueChatFn) => void;
    /**
     * Publish the bound in-process follow-up delivery capability back to the
     * server layer so the late-bound getter passed to the queue infrastructure
     * can hand it to executors. Powers the post mode of `send_message`
     * (posting `content` into an existing conversation). The callback wraps the
     * same `ProcessMessageDeliveryService.deliver` path `POST /api/processes/:id/message`
     * uses against the shared store + queue bridge.
     */
    setSendMessage?: (fn: SendMessageFn) => void;
    setBrowserControl?: (getRuntime: () => import('@plusplusoneplusplus/coc-shared/coc').BrowserControlRuntime | undefined, state: BrowserToolStateStore) => void;
    setSendToConversationRuntime?: (runtime: SendToConversationRuntimeOptions) => void;
    /**
     * Publish the bound in-process Ralph launch (the `POST /api/ralph-launch`
     * path over the resolved-defaults bridge) for `send_message`
     * mode "ralph".
     */
    setLaunchRalph?: (fn: LaunchRalphFn) => void;
    /** Publish the WhatsApp/Teams ask_user question relay to the executor runtime. */
    setAskUserQuestionRelay?: (relay: AskUserQuestionRelay) => void;
}

/**
 * Dependencies the Connect RPC services need from the REST route setup.
 * One field per line, in alphabetical order, so parallel PRs adding services
 * insert at different places and don't conflict.
 */
export interface RpcRouteDeps {
    admin: AdminDataOps;
    chatActions: ChatActions;
    chatActivity: ChatActivityWatch;
    chatAutomations: ChatAutomationDeps;
    chatGroups: TaskGroupService;
    /** Follow-up message and note retarget ops (rpc/chat-service.ts). */
    chatMessages: ChatMessageOps;
    /** PR badges for chats, shared by the chat list and project usage. */
    chatPullRequests?: ChatPullRequests;
    chatReads: ChatReadOps;
    chatSettings: ChatSettingsOps;
    chatTerminal: LaunchChatTerminal;
    chatUpdates: ChatUpdates;
    comments: CommentOps;
    delegation: RemoteDelegationOps;
    noteChats: NoteChatOps;
    dreams: DreamOps;
    extensions: ExtensionServiceDeps;
    filePreviews: FilePreviewOps;
    gitWrites: Pick<GitServiceDeps, 'bridge' | 'getGitWorktreeExecutionEnabled'>;
    /** Teams/WhatsApp connection ops (rpc/messaging-connections.ts). */
    messagingConnections: MessagingConnectionOps;
    notesMirror: NotesMirrorOps;
    notesRoots: NotesRootOps;
    preferences: Omit<SettingServiceDeps, 'runtimeConfig'>;
    projectActivity: ProjectActivityOps;
    projectFiles: ProjectFileOps;
    projects: ProjectServiceDeps;
    promptSuggestions: PromptSuggestionOps;
    providers?: ProviderExtensionDeps;
    pullRequestActions: PullRequestActions;
    queue: QueueOps;
    ralphSessions: RalphSessionOps;
    remoteServers: RemoteServers;
    repoChatHistory: RepoChatHistoryOps;
    repoFiles: FileServiceDeps['repos'];
    sandboxes: SandboxServiceDeps;
    scheduleExtras: ScheduleExtras;
    sideNotes: SideNoteOps;
    stats: StatsOps;
    tasks: TasksFileOps;
    terminals: TerminalOps;
    turnActions: TurnActions;
    voice: VoiceOps;
}

/** What registerAllRoutes hands back to server startup. One field per line. */
export interface RegisteredRoutes {
    teamsMessagingManager: TeamsMessagingManager;
    whatsappMessagingManager: WhatsAppMessagingManager;
    autoPullManager: AutoPulls;
    agentProvidersQuotaCache?: AgentProvidersQuotaCache;
    quotaPauseWatcher?: QuotaPauseWatcher;
    activeWorkspaceBackgroundRefresher: ActiveWorkspaceBackgroundRefresher;
    dreamIdleScheduler: DreamIdleScheduler;
    repoTreeService: RepoTreeService;
    startupReady: Promise<void>;
    teamsIc3OwnCommands?: ReturnType<typeof createTeamsIc3OwnCommandsRuntime>;
    teamsReactions?: { dispose(): Promise<void> };
    canvasMutations: ReturnType<typeof registerCanvasRoutes>;
    mcpConfig: McpConfigOps;
    remoteServerRuntime: RemoteServerSource;
    rpc: RpcRouteDeps;
    /** The servers sandboxes here were made for, once recovery and the PR backfill are done. */
    sandboxOrigins: Promise<Array<string | undefined>>;
}

export function registerAllRoutes(routes: Route[], opts: RegisterRoutesOptions): RegisteredRoutes {
    let sandboxOrigins: Promise<Array<string | undefined>> = Promise.resolve([]);
    const {
        store, bridge, queueFacade, scheduleManager, repoEventPoller,
        notesGitTimerManager,
        dataDir, configPath, globalWorkspaceRootPath,
        resolvedAiService, getWsServer, queuePersistence,
    } = opts;
    let agentProvidersQuotaCache: AgentProvidersQuotaCache | undefined;
    let quotaPauseWatcher: QuotaPauseWatcher | undefined;
    // Server-side per-repo git auto-pull. Constructed here (rather than in the
    // composition root) so the preferences routes below can re-arm a repo's
    // timer the moment its `autoPull` preference changes; the caller owns
    // `startAll()` and `dispose()`.
    const autoPullManager = createAutoPulls({ dataDir, processStore: store, getWsServer });
    const concreteDefaultProvider = (): ChatProvider => {
        const defaultProvider = opts.runtimeConfigService?.config.defaultProvider
            ?? opts.resolvedConfig?.defaultProvider;
        if (defaultProvider === 'codex') return 'codex';
        if (defaultProvider === 'claude') return 'claude';
        if (defaultProvider === 'freehand') return 'freehand';
        return 'copilot';
    };
    const concreteDefaultProviderResolution = (provider: ChatProvider = concreteDefaultProvider()): AutoProviderResolutionResult => ({
        provider,
        selectedByAuto: false,
        fallbackUsed: false,
        decisions: [],
        warnings: [],
    });
    const getAutoProviderAvailability = async (): Promise<AutoProviderAvailabilityMap> => {
        const config = opts.runtimeConfigService?.config ?? opts.resolvedConfig;
        const codexEnabled = config?.codex?.enabled ?? false;
        const claudeEnabled = config?.claude?.enabled ?? false;
        const availability: AutoProviderAvailabilityMap = {
            copilot: { enabled: true, available: true },
        };

        if (!codexEnabled) {
            availability.codex = { enabled: false, available: false, reason: 'Codex provider is disabled.' };
        } else {
            const svc = sdkServiceRegistry.get(SDK_PROVIDER_CODEX);
            availability.codex = svc
                ? { enabled: true, ...(await svc.isAvailable()) }
                : { enabled: true, available: false, reason: 'Codex SDK service is not registered.' };
        }

        if (!claudeEnabled) {
            availability.claude = { enabled: false, available: false, reason: 'Claude provider is disabled.' };
        } else {
            const svc = sdkServiceRegistry.get(SDK_PROVIDER_CLAUDE);
            availability.claude = svc
                ? { enabled: true, ...(await svc.isAvailable()) }
                : { enabled: true, available: false, reason: 'Claude SDK service is not registered.' };
        }

        if (!(config?.freehand?.enabled ?? false)) {
            availability.freehand = { enabled: false, available: false, reason: 'Freehand provider is disabled.' };
        } else {
            const svc = sdkServiceRegistry.get(SDK_PROVIDER_FREEHAND);
            availability.freehand = svc
                ? { enabled: true, ...(await svc.isAvailable()) }
                : { enabled: true, available: false, reason: 'Freehand provider is not registered.' };
        }

        return availability;
    };
    const resolveDefaultProvider = async (options?: ResolveDefaultProviderOptions): Promise<AutoProviderResolutionResult> => {
        const config = opts.runtimeConfigService?.config ?? opts.resolvedConfig;
        const forceAuto = options?.forceAuto === true;
        if (!config) {
            return concreteDefaultProviderResolution();
        }
        const autoRoutingEnabled = config.features.autoAgentProviderRouting === true;
        if (!forceAuto && !autoRoutingEnabled) {
            return concreteDefaultProviderResolution(config.defaultProvider);
        }
        if (config.features.autoAgentProviderRouting !== true) {
            return {
                selectedByAuto: true,
                fallbackUsed: false,
                decisions: [],
                warnings: [],
                error: 'Auto provider routing requires features.autoAgentProviderRouting: true',
            };
        }
        if (!agentProvidersQuotaCache) {
            return {
                selectedByAuto: true,
                fallbackUsed: false,
                decisions: [],
                warnings: [],
                error: 'Auto provider routing requires the provider quota cache.',
            };
        }
        const quotaData = await agentProvidersQuotaCache.get({ refreshIfStale: true });
        return resolveAutoAgentProvider(config.agentProviderRouting.auto, {
            providerAvailability: await getAutoProviderAvailability(),
            quotaData,
            quotaStale: agentProvidersQuotaCache.isStale(),
        });
    };
    const isAutoProviderRoutingActive = (): boolean => {
        const config = opts.runtimeConfigService?.config ?? opts.resolvedConfig;
        return config?.features.autoAgentProviderRouting === true;
    };
    const resolveConcreteDefaultProvider = async (): Promise<ChatProvider> => {
        const resolution = await resolveDefaultProvider();
        if (!resolution.provider) {
            throw new Error(resolution.error ?? 'Default provider resolution did not select a concrete provider.');
        }
        return resolution.provider;
    };
    const getEffortTiersForProvider = (provider: ChatProvider) => {
        const configPath = opts.runtimeConfigService?.configPath ?? opts.configPath;
        const fileConfig = configPath ? loadConfigFile(configPath) : undefined;
        return (
            fileConfig?.models?.providers?.[provider]?.effortTiers
            ?? opts.runtimeConfigService?.config.models?.providers?.[provider]?.effortTiers
            ?? opts.resolvedConfig?.models?.providers?.[provider]?.effortTiers
        );
    };
    const validateSendToConversationProvider = async (provider: ChatProvider): Promise<void> => {
        const availability = await getAutoProviderAvailability();
        const status = availability[provider];
        if (!status) {
            throw new Error(`Provider '${provider}' is not recognized by the server.`);
        }
        if (!status.enabled) {
            throw new Error(status.reason ?? `Provider '${provider}' is disabled.`);
        }
        if (!status.available) {
            throw new Error(status.reason ?? `Provider '${provider}' is unavailable.`);
        }
    };
    const getRalphEnabled = () => (opts.runtimeConfigService?.config ?? opts.resolvedConfig)?.ralph?.enabled === true;
    const prepareEnqueueTask = async (input: CreateTaskInput): Promise<void> => {
        await prepareRalphGrilling(input, { dataDir, store, enabled: getRalphEnabled() });
        await prepareTaskForEnqueue(input, {
            dataDir,
            browserControlEnabled: () => (opts.runtimeConfigService?.config ?? opts.resolvedConfig)?.browserControl?.enabled === true,
            getDefaultProvider: concreteDefaultProvider,
            resolveDefaultProvider,
            isAutoProviderRoutingActive,
            getEffortTiersForProvider,
        });
        // Wire attachments (`dataUrl`) from in-process callers — send_message
        // images, a sandbox thread's first message — become temp files like a
        // composer upload. A no-op for payloads that carry none.
        decodeChatPayloadAttachments(input.payload as Record<string, unknown>);
    };
    const enqueueWithResolvedDefaults = async (input: CreateTaskInput, admissionHeld = false): Promise<string> => {
        await prepareEnqueueTask(input);
        const taskId = await (admissionHeld ? bridge.enqueueAdmitted(input) : bridge.enqueue(input));
        await claimProjectOrchestrator(input, taskId, { dataDir, store, bridge });
        return taskId;
    };
    const bridgeWithResolvedDefaults = Object.create(bridge) as MultiRepoQueueRouter;
    Object.defineProperty(bridgeWithResolvedDefaults, 'enqueue', {
        value: enqueueWithResolvedDefaults,
        configurable: true,
        writable: true,
    });
    Object.defineProperty(bridgeWithResolvedDefaults, 'enqueueAdmitted', {
        value: (input: CreateTaskInput) => enqueueWithResolvedDefaults(input, true),
        configurable: true,
        writable: true,
    });
    bridge.setResolveDefaultProvider(resolveDefaultProvider);

    // Shared global queue state — passed to both the HTTP queue routes and the
    // in-process `send_message` enqueue capability so they observe the
    // same global pause flags. Created here (rather than inside
    // `registerQueueRoutes`) so the tool path can reuse it.
    const queueGlobalState: QueueGlobalState = {
        globalPaused: false,
        globalPausedUntil: undefined,
        globalAutopilotPaused: false,
        globalAutopilotPausedUntil: undefined,
        resumeInProgress: new Set(),
    };

    // Publish the bound enqueue capability so executors (created before routes)
    // can offer the `send_message` tool. Reuses the exact machinery
    // ChatService.CreateChat (`task`) uses: provider/effort defaults resolution, then route +
    // enqueue via the per-repo queue manager.
    const delegatedJobs = new DelegatedJobStore(store.getDatabase(), dataDir);
    const remoteDelegationRequests = new RemoteDelegationRequestStore(dataDir, delegatedJobs);
    const decisionService = opts.decisionService ?? createDecisionService(undefined);
    const previousRemoveWorkspace = store.removeWorkspace;
    const canvasRemoveWorkspace: ProcessStore['removeWorkspace'] = async id => opts.canvasExtensionRuntime
        ? opts.canvasExtensionRuntime.hosts.removeWorkspace(id, () => previousRemoveWorkspace.call(store, id))
        : previousRemoveWorkspace.call(store, id);
    store.removeWorkspace = canvasRemoveWorkspace;
    // Bound after the WhatsApp connector is wired below.
    let autoCompactionOrigins: ReturnType<typeof createAutoCompactionOrigins> | undefined;
    const jobNotices = new MessagingJobNotices({
        dataDir, store, queue: queueFacade, delegatedJobs,
        locateAutoCompactionOrigin: async (proc, turnIndex) => autoCompactionOrigins?.locate(proc, turnIndex),
        authorizeAutoCompactionOrigin: async (origin, owner) => autoCompactionOrigins?.authorize(origin, owner) ?? 'wait',
    });
    const delegatedJobReviews = new DelegatedJobReviews({
        jobs: delegatedJobs, store, queue: queueFacade,
        getRetainedTask: (workspaceId, taskId) => queuePersistence.getRetainedTerminalTask(workspaceId, taskId),
        queueMessagingResult: result => jobNotices.queueResult(result),
        reconcileMessagingNotices: () => jobNotices.reconcile(),
        delivery: new ProcessMessageDeliveryService({ store, bridge: bridgeWithResolvedDefaults }),
        recoverPendingMessages: (workspaceId, processId) => bridge.recoverPendingMessages(workspaceId, processId),
    });
    const delegatedJobResults = new DelegatedJobResults({
        jobs: delegatedJobs, store, dataDir, queue: queueFacade, sessions: new RalphSessionStore({ dataDir }),
        onResult: job => delegatedJobReviews.schedule(job),
    });
    // Quarantine interrupted outbound sends before recovered results can add new receipts.
    const delegatedResultsRestored = jobNotices.restore().catch(error =>
        console.error('[job-notices] Could not restore notices:', error))
        .then(() => delegatedJobResults.restore()).catch(error =>
        console.error('[delegated-job-results] Could not restore results:', error));
    opts.setEnqueueChat?.(async (input: CreateTaskInput): Promise<string> => {
        await prepareEnqueueTask(input);
        return enqueueViaBridge(input, bridge, queueGlobalState, globalWorkspaceRootPath, store);
    });
    opts.setLaunchRalph?.((input) => launchRalphSession(input, {
        bridge: bridgeWithResolvedDefaults,
        getRalphEnabled,
        dataDir,
        store,
        getGitWorktreeExecutionEnabled,
    }));

    // Bound once the sandbox service exists (below): a parked sandbox is restored before a turn.
    const chatWorkspacePreparer: { prepare?: (workspaceId: string | undefined) => Promise<unknown> } = {};
    const prepareChatWorkspace = async (workspaceId: string | undefined) => { await chatWorkspacePreparer.prepare?.(workspaceId); };
    // Publish the bound follow-up delivery capability so executors can offer the
    // post mode of `send_message` (posting into an existing conversation).
    opts.setSendMessage?.(createSendMessageCapability(store, bridge, prepareChatWorkspace));

    // Live getters via runtimeConfigService so admin changes take effect
    // without restart. cronEnabled stays startup-captured
    // (restartRequired — cron executor infrastructure wires at startup).
    const getLiveFeatureFlags = () => featureFlags(opts.runtimeConfigService?.config ?? opts.resolvedConfig);
    const isKustoEnabled = (): boolean => getLiveFeatureFlags().kustoEnabled;
    const isBrowserControlEnabled = () => getLiveFeatureFlags().browserControlEnabled;
    opts.setBrowserControl?.(() => {
        const browserControl = getWsServer()?.browserControl;
        browserControl?.setEnabledGetter(isBrowserControlEnabled);
        browserControl?.setHumanTakeoverEnabledGetter(() => (opts.runtimeConfigService?.config ?? opts.resolvedConfig)?.browserControl?.humanTakeoverEnabled === true);
        browserControl?.setCursorOverlayEnabledGetter(() => (
            opts.runtimeConfigService?.config ?? opts.resolvedConfig
        )?.browserControl?.cursorOverlayEnabled !== false);
        browserControl?.setNavigationApprovalEnabledGetter(() => (
            opts.runtimeConfigService?.config ?? opts.resolvedConfig
        )?.browserControl?.navigationApprovalEnabled !== false);
        return browserControl;
    }, new BrowserToolStateStore(dataDir));
    const activeWorkspaceTracker = new ActiveWorkspaceTracker();
    const createCopilotMcpClient = opts.resolvedConfig?.mcpOauth?.enabled && resolvedAiService instanceof CopilotSDKService
        ? async (cwd: string) => {
            const availability = await resolvedAiService.isAvailable();
            if (!availability.available) throw new Error('Copilot SDK unavailable');
            return resolvedAiService.createClient(cwd);
        } : undefined;
    // Claude Code and Codex sign in to MCP servers themselves; read their stores for status.
    const mcpTokenStore = resolvedAiService instanceof ClaudeSDKService ? createClaudeMcpOAuthStore()
        : resolvedAiService instanceof CodexSDKService ? createCodexMcpOAuthStore()
        : undefined;
    registerApiRoutes(routes, store, bridge, dataDir, getWsServer, undefined, opts.resolvedConfig?.cron?.enabled ?? false, getLiveFeatureFlags, activeWorkspaceTracker, opts.toolInventoryStore, createCopilotMcpClient, mcpTokenStore, prepareChatWorkspace);
    // The follow-up message and note retarget ops ChatService calls.
    const chatMessages = createChatMessageOps({ store, bridge, dataDir, getLiveFeatureFlags, prepareChatWorkspace });
    const repoTreeService = new RepoTreeService(dataDir, undefined, store);
    repoTreeService.trackWorkspaces(store);
    const pullRequestActions = createPullRequestActions(dataDir, repoTreeService, store);
    const remoteServers = opts.frontRemoteServers ? frontOwnedRemoteServers(opts.frontRemoteServers, { getLocalBaseUrl: opts.getLocalBaseUrl }) : createRemoteServers({
        store: opts.remoteServerStore ?? new RemoteServerStore(store.getDatabase()),
        connector: opts.remoteServerConnector ?? new DevTunnelConnector(),
        sshConnector: opts.remoteServerSshConnector,
        getLocalBaseUrl: opts.getLocalBaseUrl,
        onTopologyChanged: (serverId, action) => {
            getWsServer().broadcastProcessEvent({
                type: 'server-topology-changed',
                serverId,
                action,
                timestamp: Date.now(),
            });
        },
    });
    const remoteServerRuntime = remoteServers.runtime;
    // Local + remote repo directory behind `list_workspaces`, `send_message`
    // name / remote clone-key targets, and messaging `list remotes`.
    const remoteReturn = new RemoteDelegationReturn({
        requests: remoteDelegationRequests, jobs: delegatedJobs, store, remotes: remoteServerRuntime,
        enabled: () => false,
        onResult: job => delegatedJobReviews.schedule(job),
    });
    const remoteReturnReady = delegatedResultsRestored.then(() => remoteReturn.recover());
    remoteReturn.start();
    const workspaceDirectory = createWorkspaceDirectory({ store, dataDir, serverIdentity: getOrCreateServerIdentity(dataDir), remoteServers: remoteServerRuntime, remoteResults: remoteReturn, peers: opts.peerChannel });
    const remoteAdmissions = new RemoteDelegationAdmissionStore(dataDir);
    const remoteDelivery = new ProcessMessageDeliveryService({ store, bridge });
    const remoteLaunch = createRemoteDelegationLaunch({
        queue: { bridge, store, dataDir, state: queueGlobalState, globalWorkspaceRootPath,
            getDefaultProvider: concreteDefaultProvider, resolveDefaultProvider, isAutoProviderRoutingActive,
            getEffortTiersForProvider, validateProvider: validateSendToConversationProvider,
            browserControlEnabled: () => getLiveFeatureFlags().browserControlEnabled },
        getRalphEnabled,
        getRetainedTask: (workspaceId, taskId) => queuePersistence.getRetainedTerminalTask(workspaceId, taskId),
    });
    const remoteResults = new RemoteDelegationResults({
        admissions: remoteAdmissions, store, dataDir, queue: queueFacade,
        sessions: new RalphSessionStore({ dataDir }),
        getRetainedTask: (workspaceId, taskId) => queuePersistence.getRetainedTerminalTask(workspaceId, taskId),
        findChild: async row => {
            if (row.kind !== 'follow-up') return remoteLaunch.findChild(row);
            const retained = queuePersistence.getRetainedTerminalTask(row.destination.workspaceId, row.executionId)
                ?? queuePersistence.getRetainedTerminalTask(row.destination.workspaceId, `pending-${row.targetProcessId}-${row.executionId}`);
            if (retained?.type === 'chat' && retained.payload.workspaceId === row.destination.workspaceId
                && retained.processId === row.targetProcessId && retained.payload.processId === row.targetProcessId
                && retained.payload.relayRequestId === row.executionId) return { processId: row.targetProcessId! };
            return await remoteDelivery.findRemoteFollowUpReceipt(row.destination.workspaceId, row.targetProcessId!, row.executionId)
                ? { processId: row.targetProcessId! } : undefined;
        },
    });
    const remoteResultsReady = remoteResults.restore();
    const remoteDelegation = createRemoteDelegationOps({
        admissions: remoteAdmissions, store,
        delivery: remoteDelivery, launch: remoteLaunch,
        results: { ready: remoteResultsReady, capture: () => remoteResults.restore() },
    });
    // Connectors register their completion/result transports below.
    const sendToConversationRuntime: SendToConversationRuntimeOptions = {
        serverIdentity: getOrCreateServerIdentity(dataDir),
        cancelConversation: (processId, workspaceId) => cancelConversation(store, bridge, processId, workspaceId),
        isAutoProviderRoutingAvailable: () => isAutoProviderRoutingActive() && !!agentProvidersQuotaCache,
        validateProvider: validateSendToConversationProvider,
        getEffortTiersForProvider,
        workspaceDirectory,
        getRemoteResultsEnabled: () => false,
        getDashboardDiscovery: () => getWsServer()?.dashboardDiscovery,
        trackMessagingJob: job => jobNotices.track(job),
        projectMessages: {
            orchestrator: createProjectOrchestratorLookup(dataDir, store, queueFacade, 'project-message'),
            register: job => { delegatedJobs.register(job); },
            abandon: (workspaceId, jobId, reason) => {
                delegatedJobs.recordResult(workspaceId, jobId, {
                    terminalEventId: `project-message:${jobId}:not-sent`, outcome: 'failed',
                    summary: 'The message was not delivered.', reason, links: [],
                }, { state: 'failed', reason: 'Never delivered; nothing to return.' });
            },
        },
        getOrchestratorThreadAutoCompactTokens: () => (opts.runtimeConfigService?.config ?? opts.resolvedConfig)?.chat?.orchestratorThreadAutoCompactTokens ?? DEFAULT_CONFIG.chat.orchestratorThreadAutoCompactTokens,
        projectThreadModel: projectId => readRepoGroup(dataDir, projectId)?.models?.threads,
        projectRunOn: projectId => readRepoGroup(dataDir, projectId)?.runOn?.serverId,
        projectInstructions: {
            read: projectId => {
                const group = readRepoGroup(dataDir, projectId);
                if (!group) throw new Error('Project not found');
                return group.instructions;
            },
            write: async (projectId, instructions) => {
                const updated = await updateRepoGroup(dataDir, store, projectId, { instructions: instructions || null });
                if (!updated) throw new Error('Project not found');
                getWsServer()?.broadcastProcessEvent({
                    type: 'workspace-topology-changed', workspaceId: projectId, action: 'updated', timestamp: Date.now(),
                });
            },
        },
    };
    opts.setSendToConversationRuntime?.(sendToConversationRuntime);
    const chatTerminal = createChatTerminalLauncher(undefined, {
        getProvider: resolveConcreteDefaultProvider,
    });
    const terminalOps = storeOwner('terminals') === 'server'
        ? createFrontTerminalOps()
        : createTerminalOps(store, opts.getTerminalSessionManager ?? (() => undefined));

    // Queue routes receive the bridge directly for per-repo routing
    const queueOps = registerQueueRoutes(routes, bridge, store, globalWorkspaceRootPath, {
        getDefaultProvider: concreteDefaultProvider,
        resolveDefaultProvider,
        isAutoProviderRoutingActive,
        getEffortTiersForProvider,
        dataDir,
        validateProvider: validateSendToConversationProvider,
        state: queueGlobalState,
        browserControlEnabled: () => getLiveFeatureFlags().browserControlEnabled,
        botManagedConversationsEnabled: () => getLiveFeatureFlags().botManagedConversationsEnabled === true,
    });
    registerTaskRoutes(routes, store, dataDir);
    const taskOps = createTasksFileOps({
        store,
        dataDir,
        onTasksChanged: (workspaceId) => getWsServer().broadcastProcessEvent({ type: 'tasks-changed', workspaceId, timestamp: Date.now() }),
    });
    registerNotesImageRoutes(routes, store, dataDir);

    const voiceOps = (storeOwner('voice') === 'server' ? createFrontVoiceOps : createVoiceOps)({
        dataDir,
        getConfig: () => (opts.runtimeConfigService?.config ?? opts.resolvedConfig)?.voice,
    });
    const promptSuggestions = createPromptSuggestionOps(store, dataDir, resolvedAiService);
    const taskGroupService = TaskGroupService.fromProcessStore(store);
    registerRalphSessionChangeListener(dataDir, record => {
        try {
            syncRalphSessionToTaskGroup(taskGroupService, record);
        } finally {
            getWsServer().broadcastProcessEvent({
                type: 'ralph-session-changed',
                workspaceId: record.workspaceId,
                sessionId: record.sessionId,
            });
        }
    });
    const chatLayout = new ChatLayout(store.getDatabase());
    // Project notifications (a chat needs the user, a turn finished), filtered by each project's switches.
    const projectNotifier = createProjectNotifier({
        resolveProject: workspaceId => {
            const projectId = !workspaceId ? undefined
                : isRepoGroupWorkspaceId(workspaceId) ? workspaceId
                    : isSandboxWorkspaceId(workspaceId) ? (() => { const r = readSandboxRecordByWorkspace(store, workspaceId); return r?.local ? r.origin?.project : undefined; })()
                        : undefined;
            const file = projectId ? readRepoGroup(dataDir, projectId) : undefined;
            return projectId && file ? { id: projectId, file } : undefined;
        },
        threadIdOf: async (projectId, workspaceId, chatId) => {
            const link = (await sendToConversationRuntime.projectThreads?.list(projectId) ?? [])
                .find(l => l.serverId === LOCAL_SANDBOX_SERVER_ID && l.workspaceId === workspaceId);
            return link ? (link.processId === chatId ? `sandbox:${link.id}` : `sandbox:${link.id}:${chatId}`) : undefined;
        },
        getProcess: id => store.getProcessInfo ? store.getProcessInfo(id) : store.getProcess(id),
        log: line => process.stderr.write(`${line}\n`),
    });
    const previousNotifyProcessChange = store.onProcessChange;
    store.onProcessChange = event => {
        previousNotifyProcessChange?.(event);
        if (event.type === 'process-updated' && event.process) projectNotifier.onProcessChanged(event.process);
    };
    // Set-aside project threads come back (unread) when their reminder is due.
    opts.backgroundScheduler?.register(threadReminderJob({
        dataDir, store: store as unknown as Parameters<typeof threadReminderJob>[0]['store'],
        onDue: (projectId, threadIds) => {
            getWsServer()?.broadcastProcessEvent({ type: 'workspace-topology-changed', workspaceId: projectId, action: 'updated', timestamp: Date.now() });
            projectNotifier.onRemindersDue(projectId, threadIds);
        },
    }));
    const chatListOps = createChatListOps({ store: store as unknown as ChatListStore, layout: chatLayout });
    const chatUpdates = createChatUpdates({ store: store as unknown as ChatUpdateStore, layout: chatLayout, getWsServer });
    let usageLimitRetryForActions: { retryNow(processId: string): Promise<boolean>; cancel(processId: string): Promise<boolean> } | undefined;
    let restartResumeForActions: { resumeNow(processId: string): Promise<boolean>; cancel(processId: string): Promise<boolean> } | undefined;
    const chatSettings = createChatSettingsOps({
        store, bridge, dataDir, getLiveFeatureFlags,
        getUsageLimitRetry: () => usageLimitRetryForActions,
        getRestartResume: () => restartResumeForActions,
    });
    const chatActions = createChatActions({
        store, getWsServer,
        cancelQueuedTask: taskId => (bridge as { cancelQueuedTask?: (id: string) => unknown }).cancelQueuedTask?.(taskId),
        getUsageLimitRetry: () => usageLimitRetryForActions,
    });
    const turnActions = createTurnActions({
        store, getWsServer,
        answerAskUserQuestions: (processId, batchId, answers) => bridge.answerAskUserQuestions(processId, batchId, answers),
    });
    const repoChatHistory = createRepoChatHistoryOps({ store, bridge, botManagedConversationsEnabled: () => getLiveFeatureFlags().botManagedConversationsEnabled === true });
    const commentOps = createCommentOps([
        createTaskCommentKind(dataDir, bridge, store),
        createDiffCommentKind(bridge, store, getWsServer),
        createNoteCommentKind(dataDir, store, bridge),
        createArtifactCommentKind(dataDir),
        createPageCommentKind({ dataDir, sendMessage: chatMessages.sendMessage }),
    ]);
    setPageCommentListener(dataDir, (workspaceId, processId) =>
        getWsServer?.()?.broadcastProcessEvent({ type: 'page-comment-updated', workspaceId, processId }));
    const canvasMutations = registerCanvasRoutes(routes, dataDir, getWsServer, store, isKustoEnabled, () => bridge.runOwnerScript);
    const adminDataOps = registerAdminRoutes(routes, {
        beforeDataWipe: () => opts.canvasExtensionRuntime?.hosts.prepareDataWipe() ?? Promise.resolve(),
        store,
        dataDir,
        getWsServer,
        configPath,
        getQueueManager: () => queueFacade,
        getLiveTurns: () => bridge.getLiveTurns(),
        getQueuePersistence: () => queuePersistence,
        restartExitCode: 75,
        configFunctions: { getConfigFilePath, getResolvedConfigWithSource, loadConfigFile },
        runtimeConfigService: opts.runtimeConfigService,
    });

    const getScheduleWorkspacePath = async (repoId: string) => (await store.getWorkspaces()).find(w => w.id === repoId)?.rootPath;
    registerScheduleRoutes(routes, scheduleManager, getScheduleWorkspacePath);
    const scheduleExtras = createScheduleExtras({ aiService: resolvedAiService, getWorkspacePath: getScheduleWorkspacePath, repoEvents: repoEventPoller });

    // Resolve a process (conversation) ID to its owning workspace. Backs the
    // automation route workspace-boundary checks (legacy cron compatibility and
    // trigger create verification).
    const resolveProcessWorkspaceId = createProcessWorkspaceResolver(bridge, store);

    // A chat's loops (crons), wake-ups and pull request watches (triggers) are served by
    // AutomationService; these are the contexts it works with.
    const chatAutomations: ChatAutomationDeps = {
        crons: opts.cronStore && opts.cronExecutor ? {
            store: opts.cronStore,
            executor: opts.cronExecutor,
            emit: opts.cronEmit,
            resolveWorkspaceId: resolveProcessWorkspaceId,
        } : undefined,
        triggers: opts.triggerStore && opts.triggerManager ? {
            store: opts.triggerStore,
            manager: opts.triggerManager,
            emit: opts.triggerEmit,
            resolveWorkspaceId: resolveProcessWorkspaceId,
            validatePrOwner: createPrRepairOwnerValidator(store, resolveProcessWorkspaceId),
        } : undefined,
        wakeups: opts.wakeupStore && opts.wakeupExecutor ? { store: opts.wakeupStore, executor: opts.wakeupExecutor } : undefined,
    };

    // MCP sign-in ops (feature-flagged via mcpOauth.enabled), called by
    // ExtensionService (rpc/mcp-auth.ts).
    let mcpAuthOps: McpOauthOps | undefined;
    if (opts.mcpOauthManager) {
        mcpAuthOps = createMcpOauthOps({
            dataDir,
            startTeamsOAuth: (serverUrl, context) => teamsMessagingManager.startOAuth(serverUrl, context),
            cancelTeamsOAuth: requestId => teamsMessagingManager.cancelOAuth(requestId),
            isTeamsOAuthPending: requestId => teamsMessagingManager.isOAuthPending(requestId),
            manager: opts.mcpOauthManager,
            store,
            executeFollowUp: (processId, message) => bridge.executeFollowUp(processId, message),
            aiService: opts.resolvedConfig?.mcpOauth?.enabled === false ? undefined : resolvedAiService,
            resolveWorkspaceRoot: async (workspaceId) => {
                const workspaces = await store.getWorkspaces();
                return workspaces.find(w => w.id === workspaceId)?.rootPath;
            },
            resolveWorkspaceServer: async (workspaceId, serverName) => {
                const workspace = (await store.getWorkspaces()).find(w => w.id === workspaceId);
                if (!workspace) return undefined;
                return (await resolveWorkspaceMcp({ store, dataDir, workspace })).servers[serverName]?.config;
            },
        });
    }

    // Agent providers route — always registered, reads live config + SDK state.
    let agentProvidersContext: AgentProvidersRouteContext | undefined;
    if (opts.runtimeConfigService) {
        const agentProvidersCtx: AgentProvidersRouteContext = {
            runtimeConfigService: opts.runtimeConfigService,
            getCodexAvailability: async () => {
                const svc = sdkServiceRegistry.get(SDK_PROVIDER_CODEX);
                if (!svc) return { available: false, error: 'Codex SDK service not registered. Restart the server to enable Codex.' };
                return svc.isAvailable();
            },
            getClaudeAvailability: async () => {
                const svc = sdkServiceRegistry.get(SDK_PROVIDER_CLAUDE);
                if (!svc) return { available: false, error: 'Claude SDK service not registered. Restart the server to enable Claude.' };
                return svc.isAvailable();
            },
            getCopilotSdkService: () => resolvedAiService instanceof CopilotSDKService ? resolvedAiService : CopilotSDKService.getInstance(),
            getCodexSdkService: () => {
                const svc = sdkServiceRegistry.get(SDK_PROVIDER_CODEX);
                return svc instanceof CodexSDKService ? svc : undefined;
            },
            getClaudeSdkService: () => {
                const svc = sdkServiceRegistry.get(SDK_PROVIDER_CLAUDE);
                return svc instanceof ClaudeSDKService ? svc : undefined;
            },
            getFreehandAvailability: async () => {
                const svc = sdkServiceRegistry.get(SDK_PROVIDER_FREEHAND);
                if (!svc) return { available: false, error: 'Freehand provider not registered. Restart the server to enable Freehand.' };
                return svc.isAvailable();
            },
            getFreehandSdkService: () => sdkServiceRegistry.get(SDK_PROVIDER_FREEHAND) ?? undefined,
            configPath,
            loadConfigFile,
            updateConfigFile,
            getConfigFilePath,
        };
        agentProvidersQuotaCache = new AgentProvidersQuotaCache(agentProvidersCtx);
        agentProvidersQuotaCache.start();
        quotaPauseWatcher = new QuotaPauseWatcher({
            quotaCache: agentProvidersQuotaCache,
            bridge,
            state: queueGlobalState,
            getRule: () => {
                const cfg = opts.runtimeConfigService?.config ?? opts.resolvedConfig;
                const raw = cfg?.queue?.quotaAutoPause;
                return {
                    enabled: raw?.enabled ?? false,
                    threshold: raw?.threshold ?? 0.15,
                    action: raw?.action ?? 'autopilot',
                    respectOverage: raw?.respectOverage ?? true,
                };
            },
        });
        quotaPauseWatcher.start();
        const quotaCacheForRetry = agentProvidersQuotaCache;
        const runtimeConfig = opts.runtimeConfigService;
        const usageLimitRetry = new UsageLimitRetryService({
            store,
            getWakeups: () => opts.usageLimitRetryWakeups,
            isEnabled: process => resolveOwningProject(store, dataDir, process.metadata?.workspaceId)?.usageLimitAutoRetry
                ?? runtimeConfig.config.chat?.usageLimitAutoRetry ?? true,
            getProviderQuota: async (provider) =>
                (await quotaCacheForRetry.get({ force: true })).providers.find(p => p.id === provider),
        });
        const previousRetryProcessChange = store.onProcessChange;
        store.onProcessChange = event => {
            previousRetryProcessChange?.(event);
            if (event.type === 'process-updated') usageLimitRetry.onProcessChanged(event.process);
        };
        usageLimitRetryForActions = usageLimitRetry;
        const restartResume = new RestartResumeService({
            store,
            getWakeups: () => opts.usageLimitRetryWakeups,
            isEnabled: () => runtimeConfig.config.chat?.restartAutoResume ?? true,
        });
        const previousResumeProcessChange = store.onProcessChange;
        store.onProcessChange = event => {
            previousResumeProcessChange?.(event);
            if (event.type === 'process-updated') restartResume.onProcessChanged(event.process);
        };
        restartResumeForActions = restartResume;
        void restartResume.scheduleInterrupted(opts.restartInterruptedProcessIds ?? [])
            .finally(() => opts.onRestartResumesScheduled?.());
        agentProvidersContext = { ...agentProvidersCtx, quotaCache: agentProvidersQuotaCache };
    } else {
        opts.onRestartResumesScheduled?.();
    }

    const statsOps = createStatsOps(store, opts.getTurnPerformanceStore);
    const projectExclusiveWriter = () =>
        (opts.runtimeConfigService?.config ?? opts.resolvedConfig)?.features?.repoGroupExclusiveWriter === true;
    const onProjectCreated = async (ws: WorkspaceInfo) => {
        // Match the startup workspace sweep so a freshly created group can
        // enqueue chats and host schedules without a server restart.
        bridge.registerRepoId(ws.id, ws.rootPath);
        await scheduleManager.registerWorkspacePath(ws.id, ws.rootPath);
    };
    // Every chat starts from its project: member repos' chats move into the
    // project that owns the repo, at startup, after project changes, and
    // every 10 minutes (chats that were running then move once they stop).
    const projectChatsLog = getServerLogger();
    const reconcileChats = createProjectChatReconciler({
        dataDir,
        store,
        canvasStore: new CanvasStore(dataDir),
        log: message => projectChatsLog.info(message),
    });
    void reconcileChats();
    opts.backgroundScheduler?.register({
        id: 'project-chats:reconcile',
        when: { every: PROJECT_CHATS_RECONCILE_MS },
        enabled: () => true,
        run: async () => { await reconcileChats(); },
    });
    // Archive project threads resolved longer than chat.resolvedThreadArchive.days:
    // shortly after start, then daily.
    const threadArchive = () => opts.runtimeConfigService?.config.chat?.resolvedThreadArchive ?? opts.resolvedConfig?.chat?.resolvedThreadArchive;
    const archiveThreads = (signal: AbortSignal) => archiveResolvedThreads({
        dataDir,
        store: store as unknown as ResolvedThreadArchiverDeps['store'],
        settings: () => ({
            enabled: threadArchive()?.enabled ?? DEFAULT_CONFIG.chat.resolvedThreadArchive.enabled,
            days: threadArchive()?.days ?? DEFAULT_CONFIG.chat.resolvedThreadArchive.days,
        }),
        readActiveIds: async workspaceId => {
            const snapshot = await readRepoQueueSnapshot({ bridge, store }, workspaceId);
            return new Set([...snapshot.running, ...snapshot.queued].flatMap(task =>
                typeof task.processId === 'string' ? [task.processId] : typeof task.id === 'string' ? [toQueueProcessId(task.id)] : []));
        },
        pullRequestTaskIds: taskIds => pullRequestTaskIdsFromDatabase(store.getDatabase?.(), taskIds),
        log: message => projectChatsLog.info(message),
    }, signal);
    for (const when of [{ after: 60 * 1000 }, { every: RESOLVED_THREAD_ARCHIVE_EVERY_MS }]) {
        opts.backgroundScheduler?.register({
            id: `project-threads:archive-resolved:${'after' in when ? 'start' : 'daily'}`,
            when,
            run: async signal => { await archiveThreads(signal); },
        });
    }
    sendToConversationRuntime.projectMembership = registerRepoGroupRoutes(routes, store, dataDir, {
        onProjectsChanged: () => { void reconcileChats(); },
        getWsServer,
        getExclusiveWriterEnabled: projectExclusiveWriter,
        onGroupRegistered: onProjectCreated,
    });

    const resolveMessagingChatMode = createMessagingChatModeResolver(store, queueFacade);
    const projectOrchestrator = createProjectOrchestratorLookup(dataDir, store, queueFacade);
    const messagingChatInput = (workspaceId: string, message: string, taskId?: string, mediumEffort = false, mode: ChatMode = 'ask', requestedMode?: MessagingChatMode): CreateTaskInput => {
        const context = projectOrchestratorContext(workspaceId, requestedMode);
        const config: CreateTaskInput['config'] & { effortTier?: 'medium' } =
            mediumEffort ? { effortTier: 'medium' } : {};
        return {
            ...(taskId ? { id: taskId } : {}),
            ...(taskId ? { processId: toQueueProcessId(taskId) } : {}),
            type: 'chat',
            repoId: workspaceId,
            payload: { kind: 'chat', mode, prompt: message, workspaceId, ...(context ? { context } : {}) },
            config,
            priority: 'normal',
        };
    };
    // Teams threads start new chats in Ask unless a mode prefix says otherwise;
    // in a project the first one becomes its orchestrator.
    const enqueueTeamsChat = async (workspaceId: string, message: string, taskId?: string, mode?: MessagingChatMode, botControl?: CreateTaskInput['botControl'], images?: PreparedIncomingImages) => {
        const input = messagingChatInput(workspaceId, message, taskId, true, await resolveMessagingChatMode(undefined, mode), mode);
        return enqueueWithResolvedDefaults({
            ...input, botControl,
            payload: { ...input.payload, ...incomingImageTaskPayload(images) },
        });
    };
    const getMessagingQuota = async () => agentProvidersQuotaCache?.get({ refreshIfStale: true });

    const isOwnDesktopMessagingPost = (message: ConnectorEcho) => jobNotices.isOwnDesktopResultMessage(message);
    const questionRelay = new AskUserQuestionRelayHub({
        store,
        submitAnswers: (processId, batchId, answers) => bridge.answerAskUserQuestions(processId, batchId, answers),
    });
    opts.setAskUserQuestionRelay?.(questionRelay);
    // Teams/WhatsApp connection ops MessagingService calls (rpc/messaging-connections.ts).
    const { manager: teamsMessagingManager, ops: teamsMessagingOps } = createTeamsMessaging({
        isOwnMirrorMessage: (message, teamId, accountKey, isSelf) => isOwnDesktopMessagingPost({
            connector: 'teams', chatKey: `${teamId}\0${message.channelId}`,
            threadId: message.replyToMessageId, text: message.text, accountKey, isSelf,
        }),
        dataDir,
        questionRelay,
        jobNotices,
        getObservabilityEnabled: () => (opts.runtimeConfigService?.config ?? opts.resolvedConfig)?.features?.teamsBridgeObservability === true,
        getAnswerRelayEnabled: () => ((opts.runtimeConfigService?.config ?? opts.resolvedConfig)?.features?.teamsAiAnswerRelay
            ?? DEFAULT_CONFIG.features.teamsAiAnswerRelay) === true,
        getBotManagedConversationsEnabled: () =>
            (opts.runtimeConfigService?.config ?? opts.resolvedConfig)?.features?.botManagedConversations === true,
        getMessageReactionEnabled: () => (opts.runtimeConfigService?.config ?? opts.resolvedConfig)?.features?.teamsMessageReaction === true,
        onAnswerRelayConfigChanged: callback => opts.runtimeConfigService?.onChange(callback) ?? (() => {}),
        relayQueue: queueFacade,
        enqueueRelayChat: enqueueTeamsChat,
        admitRelayFollowUp: async (proc, message, requestId, mode, taskId, images, admissionHeld = false) => {
            const workspaceId = proc.metadata?.workspaceId;
            if (typeof workspaceId !== 'string' || !workspaceId) throw new Error('Teams conversation workspace is unavailable');
            return {
                taskId: await (admissionHeld ? bridge.enqueueAdmitted : bridge.enqueue).call(bridge, {
                    id: taskId, type: 'chat', repoId: workspaceId, processId: proc.id, priority: 'normal',
                    payload: {
                        kind: 'chat', mode: await resolveMessagingChatMode(proc.id, mode), processId: proc.id, prompt: message,
                        workspaceId, relayRequestId: requestId, ...incomingImageTaskPayload(images),
                    },
                    config: {},
                }),
            };
        },
        enqueuePendingRelayFollowUp: async (workspaceId, processId, message, requestId, mode, taskId, images) => bridge.enqueue({
            id: taskId, type: 'chat', repoId: workspaceId, processId, priority: 'normal',
            payload: {
                kind: 'chat', mode: await resolveMessagingChatMode(processId, mode), processId, prompt: message,
                workspaceId, relayRequestId: requestId, ...incomingImageTaskPayload(images),
            },
            config: {},
        }),
        store,
        oauthAvailable: !!opts.mcpOauthManager && typeof (resolvedAiService as { createClient?: unknown }).createClient === 'function',
        oauthManager: opts.mcpOauthManager,
        enqueueChat: (workspaceId, message, mode, taskId, botControl, images) =>
            enqueueTeamsChat(workspaceId, message, taskId, mode, botControl, images),
        projectOrchestrator,
        executeFollowUp: async (processId, message, mode) =>
            bridge.executeFollowUp(processId, message, undefined, await resolveMessagingChatMode(processId, mode)),
        getQuota: getMessagingQuota,
        compact: (proc, instructions, origin) => compactProcess(store, proc, instructions, bridge,
            origin ? taskId => jobNotices.track({ processId: proc.id, workspaceId: proc.metadata!.workspaceId!, origin, taskId }) : undefined),
        remotes: workspaceDirectory,
    });
    const teamsIc3OwnCommands = opts.runtimeConfigService && createTeamsIc3OwnCommandsRuntime({
        config: opts.runtimeConfigService, teams: teamsMessagingManager, store, queue: queueFacade, decisionService,
        launch: createTeamsIc3OwnCommandLaunch({
            bridge, store, dataDir, state: queueGlobalState, globalWorkspaceRootPath,
            getDefaultProvider: concreteDefaultProvider, resolveDefaultProvider, isAutoProviderRoutingActive,
            getEffortTiersForProvider, validateProvider: validateSendToConversationProvider,
        }),
    });
    const teamsReactions = opts.runtimeConfigService && (() => {
        const config = opts.runtimeConfigService!;
        const execution = createTeamsReactionExecution({
            queue: queueFacade,
            launch: createTeamsReactionLaunch({
                bridge, store, dataDir, state: queueGlobalState, globalWorkspaceRootPath,
                getDefaultProvider: concreteDefaultProvider, resolveDefaultProvider, isAutoProviderRoutingActive,
                getEffortTiersForProvider, validateProvider: validateSendToConversationProvider,
            }, dataDir, () => config.config),
        });
        const runtime = createTeamsReactionRuntime({
            config, teams: teamsMessagingManager, store, dataDir, execution, decisionService,
            onResult: async (job, source, signal) => {
                signal.throwIfAborted();
                const result = await resolveTeamsReactionOutcome(store, job, signal);
                await sendTeamsReactionResult(source, {
                    sourceText: job.sourceText,
                    result,
                }, signal);
            },
        });
        let disposal: Promise<void> | undefined;
        return {
            getStatus: () => runtime.getStatus(),
            dispose() {
                return disposal ??= runtime.dispose().finally(() => execution.dispose());
            },
        };
    })();
    const { manager: whatsappMessagingManager, ops: whatsappMessagingOps } = createWhatsAppMessaging({ dataDir });
    const whatsappBindings = new WhatsAppBindings(dataDir, { store, queue: queueFacade });
    let whatsappBindingRestore: Promise<void> | undefined;
    const ensureWhatsAppBindingsReady = () => whatsappBindingRestore ??= whatsappBindings.restore(store).catch(error => {
        whatsappBindingRestore = undefined;
        throw error;
    });
    const restoreWhatsAppBindings = async () => {
        try {
            await whatsappBindings.restore(store);
        } catch (error) {
            if (!(error instanceof WhatsAppBindingReleaseError)) throw error;
            console.error('[whatsapp-messaging] Binding release reconciliation failed');
        }
    };
    void ensureWhatsAppBindingsReady().catch(() =>
        console.error('[whatsapp-messaging] Failed to restore binding lifecycle'));
    const whatsappRelay = new WhatsAppAnswerRelay({
        bindings: whatsappBindings,
        store,
        queue: queueFacade,
        connected: () => {
            const status = whatsappMessagingManager.getStatus();
            return status.enabled && status.status === 'connected' && !!status.groupJid;
        },
        groupJid: () => whatsappMessagingManager.getStatus().groupJid,
        send: (text, quotedId) => whatsappMessagingManager.send(text, quotedId),
        onSettled: () => { void jobNotices.reconcile('whatsapp').catch(error =>
            console.error('[job-notices] Could not reconcile notices:', error)); },
    });
    autoCompactionOrigins = createAutoCompactionOrigins({
        bindings: whatsappBindings,
        ready: ensureWhatsAppBindingsReady,
        whatsappGroup: () => {
            const status = whatsappMessagingManager.getStatus();
            return status.enabled ? status.groupJid : undefined;
        },
        isDeliveringAnswer: inboundId => whatsappRelay.isDelivering(inboundId),
    });
    questionRelay.register(createWhatsAppQuestionTransport({
        bindings: whatsappBindings,
        connected: () => {
            const status = whatsappMessagingManager.getStatus();
            return status.enabled && status.status === 'connected' && !!status.groupJid;
        },
        groupJid: () => whatsappMessagingManager.getStatus().groupJid,
        send: (text, quotedId) => whatsappMessagingManager.send(text, quotedId),
    }));
    jobNotices.register(createWhatsAppNoticeTransport({
        bindings: whatsappBindings,
        connected: () => {
            const status = whatsappMessagingManager.getStatus();
            return status.enabled && status.status === 'connected' && !!status.groupJid;
        },
        groupJid: () => whatsappMessagingManager.getStatus().groupJid,
        send: (text, quotedId) => whatsappMessagingManager.send(text, quotedId),
    }));
    // Registered transports can now drain restored notices and recovered result receipts.
    void delegatedResultsRestored.then(() => jobNotices.reconcile()).catch(error =>
        console.error('[job-notices] Could not reconcile notices:', error));
    const whatsappRouter = new WhatsAppCommandRouter({
        isOwnMirrorMessage: message => message.fromMe && isOwnDesktopMessagingPost({
            connector: 'whatsapp', chatKey: message.chatJid, threadId: message.quotedMessageId,
            text: message.text, accountKey: whatsappMessagingManager.getMirrorAccountKey(), isSelf: message.fromMe,
        }),
        store,
        dataDir,
        bindings: whatsappBindings,
        getBotManagedConversationsEnabled: () =>
            (opts.runtimeConfigService?.config ?? opts.resolvedConfig)?.features?.botManagedConversations === true,
        groupJid: () => whatsappMessagingManager.getStatus().groupJid ?? undefined,
        send: (text, quotedId) => whatsappMessagingManager.send(text, quotedId),
        react: messageId => whatsappMessagingManager.react(messageId),
        getQuota: getMessagingQuota,
        compact: (proc, instructions, origin) => compactProcess(store, proc, instructions, bridge,
            origin ? taskId => jobNotices.track({ processId: proc.id, workspaceId: proc.metadata!.workspaceId!, origin, taskId }) : undefined),
        remotes: workspaceDirectory,
        questions: questionRelay,
        getTask: taskId => queueFacade.getTask(taskId),
        topicQueue: queueFacade,
        projectOrchestrator,
        enqueue: async (workspaceId, message, mode, processId, taskId, botControl, images, admissionHeld = false) => {
            const followUp = processId !== toQueueProcessId(taskId);
            return enqueueWithResolvedDefaults({
                ...messagingChatInput(workspaceId, message, taskId, true),
                botControl,
                processId,
                payload: {
                    kind: 'chat',
                    mode: await resolveMessagingChatMode(followUp ? processId : undefined, mode),
                    prompt: message, workspaceId,
                    ...(followUp ? { processId } : {}),
                    ...(!followUp && projectOrchestratorContext(workspaceId, mode) ? { context: projectOrchestratorContext(workspaceId, mode) } : {}),
                    relayRequestId: taskId,
                    ...incomingImageTaskPayload(images),
                },
            }, admissionHeld);
        },
        queued: binding => { void whatsappRelay.reconcileTask(binding.taskId).catch(() =>
            console.error('[whatsapp-answer-relay] Could not reconcile queued request')); },
    });
    whatsappMessagingManager.setConnectionResetHandler(() => whatsappRouter.resetPendingImages());
    whatsappMessagingManager.setMessageHandler(async (message, signal) => {
        await restoreWhatsAppBindings();
        if (signal) await whatsappRouter.handle(message, signal);
        else await whatsappRouter.handle(message);
    });
    whatsappMessagingManager.setConnectedHandler(async () => {
        await restoreWhatsAppBindings();
        await whatsappRelay.reconnected();
        await jobNotices.reconcile('whatsapp');
    });
    // Server shutdown: drop both queue subscriptions.
    whatsappMessagingManager.setDisposeHandler(() => {
        whatsappRouter.dispose();
        whatsappRelay.dispose();
        jobNotices.dispose();
        delegatedJobResults.dispose();
        remoteResults.dispose();
        remoteReturn.dispose();
        delegatedJobReviews.dispose();
        if (store.removeWorkspace === canvasRemoveWorkspace) store.removeWorkspace = previousRemoveWorkspace;
    });

    // Opt-in Git worktree execution feature flag getter (live when a runtime
    // config service is available, else from the resolved config snapshot).
    // Shared by Work Item execution and the Ralph launch/start routes.
    const getGitWorktreeExecutionEnabled = opts.runtimeConfigService
        ? () => opts.runtimeConfigService!.config.features?.gitWorktreeExecution ?? false
        : () => opts.resolvedConfig?.features?.gitWorktreeExecution ?? false;

    const ralphSessions = createRalphSessionOps({
        bridge: bridgeWithResolvedDefaults, store, dataDir, getWsServer, getRalphEnabled, getGitWorktreeExecutionEnabled,
        onExecutionAdmitted: async (workspaceId, processId) => {
            await delegatedJobResults.reconcileExecutionOwner(workspaceId, processId);
            await remoteResults.restore();
        },
    });

    // Repo sandbox host: other CoC servers' projects run chats here in fresh
    // worktree sets cloned from repo URLs (sandboxes.hostEnabled, default off).
    const sandboxRpc: SandboxServiceDeps = {};
    let threadRunsReady: Promise<void> | undefined;
    if (dataDir && store) {
        const sandboxesConfig = () => opts.runtimeConfigService?.config.sandboxes ?? opts.resolvedConfig?.sandboxes;
        // A thread's first chat, queued once per task id however often it is asked for.
        const enqueueFirstChat = async (taskSpec: Record<string, unknown>, taskId: string): Promise<string> => {
            const validation = validateAndParseTask(taskSpec);
            if (!validation.valid || !validation.input) throw new Error(validation.error ?? 'Invalid chat task');
            const input = { ...validation.input, id: taskId };
            await queueFirstChatOnce({
                found: async () => !!bridge.getTask(taskId) || !!await store.getProcess(toQueueProcessId(taskId)),
                queue: async () => {
                    await prepareEnqueueTask(input);
                    await enqueueViaBridge(input, bridge, queueGlobalState, globalWorkspaceRootPath, store);
                },
            });
            return toQueueProcessId(taskId);
        };
        // `sandboxes.wslEnabled` (off by default): new sandboxes go inside a WSL distribution of this Windows server.
        const wslSandboxes = new WslSandboxLocation(() => ({
            enabled: process.platform === 'win32' && (sandboxesConfig()?.wslEnabled ?? DEFAULT_CONFIG.sandboxes.wslEnabled),
            distro: sandboxesConfig()?.wslDistro,
            location: sandboxesConfig()?.location,
        }));
        const sandboxService = new SandboxService({
            dataDir,
            store,
            // A sandbox hosted for another server signals it (peers/sandbox-changes.ts).
            onRecordSaved: record => opts.changeFeed?.notifyIn(record.workspaceId, 'sandboxes'),
            environments: new EnvironmentStore(dataDir),
            deleteChat: (processId, workspaceId) => tryDeleteHistoryEntry(processId, store, bridge, workspaceId, undefined),
            // "Resolve and close sandbox" after the user confirmed stopping its running chats.
            cancelChat: (processId, workspaceId) => cancelConversation(store, bridge, processId, workspaceId),
            // A sandbox thread's first chat (another server's send_message over /mcp).
            startChat: (sandbox, request) => {
                const taskSpec = buildChatTaskSpec({
                    workspaceId: sandbox.workspaceId,
                    mode: request.mode === 'ask' ? 'ask' : 'autopilot',
                    content: request.content,
                    autoCompact: request.autoCompact,
                    priority: 'normal',
                    title: sandbox.title,
                    ...(request.provider ? { provider: request.provider as ChatProvider } : {}),
                    ...(request.model ? { model: request.model } : {}),
                    ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}),
                    ...(!request.model && request.effortTier ? { effortTier: request.effortTier as SendToConversationEffortTier } : {}),
                });
                if (request.attachments?.length) (taskSpec.payload as Record<string, unknown>).attachments = request.attachments;
                return enqueueFirstChat(taskSpec, `first-${sandbox.id}`);
            },
            isEnabled: () => sandboxesConfig()?.hostEnabled === true,
            maxSandboxes: () => sandboxesConfig()?.maxSandboxes ?? DEFAULT_CONFIG.sandboxes.maxSandboxes,
            location: () => wslSandboxes.current() ?? sandboxesConfig()?.location,
            prepareLocation: () => wslSandboxes.prepare(),
            maxPerRepo: () => sandboxesConfig()?.maxPerRepo ?? DEFAULT_CONFIG.sandboxes.maxPerRepo,
            repoLimits: () => sandboxesConfig()?.repoLimits,
            minFreeBytes: () => (sandboxesConfig()?.minFreeGb ?? DEFAULT_CONFIG.sandboxes.minFreeGb) * 1024 ** 3,
            diskWarningsEnabled: () => sandboxesConfig()?.diskWarningsEnabled ?? true,
            diskWarningMinFreeBytes: () => (sandboxesConfig()?.diskWarningMinFreeGb ?? 25) * 1024 ** 3,
            diskWarningMaxSandboxBytes: () => (sandboxesConfig()?.diskWarningMaxSandboxGb ?? 30) * 1024 ** 3,
            hostName: () => opts.hostname || '',
            prewarm: () => sandboxesConfig()?.prewarm ?? DEFAULT_CONFIG.sandboxes.prewarm,
            maxBusy: () => sandboxesConfig()?.maxBusy ?? DEFAULT_CONFIG.sandboxes.maxBusy,
            minAvailableMemBytes: () => (sandboxesConfig()?.minFreeMemoryGb ?? DEFAULT_CONFIG.sandboxes.minFreeMemoryGb) * 1024 ** 3,
            credentials: createSandboxGitCredentials({ dataDir }),
            pullRequestState: createSandboxPullRequestStateReader({ dataDir }),
            branchMerged: createSandboxBranchMergedReader({ dataDir }),
            hasScheduledWork: processIds => processIds.some(id =>
                (opts.wakeupStore?.getByProcess(id) ?? []).some(wakeup => wakeup.status === 'pending')
                || (opts.cronStore?.getByProcess(id) ?? []).some(cron => cron.status === 'active')),
            hasOpenTerminal: workspaceId => terminalOps.hasAny(workspaceId),
            copySource: (sandbox, url) => projectCopySource(store, dataDir, sandbox.origin?.project, url),
            projectName: projectId => readRepoGroup(dataDir, projectId)?.name,
            serverLabel: identity => remoteServerRuntime.list().find(server => server.serverIdentity === identity)?.label,
        });
        sandboxRpc.host = sandboxService;
        // Agents of sandboxes made in WSL run there too, also after the setting is turned off.
        setWslAgentFolders(() => sandboxService.sandboxFolders());
        // A finished turn may leave commits on no remote branch: count them for the thread's row.
        const countedRuns = new Map<string, string>();
        const previousSandboxProcessChange = store.onProcessChange;
        store.onProcessChange = event => {
            previousSandboxProcessChange?.(event);
            const proc = event.type === 'process-updated' ? event.process : undefined;
            const workspaceId = proc?.metadata?.workspaceId;
            if (!proc || typeof workspaceId !== 'string' || !isSandboxWorkspaceId(workspaceId) || !proc.endTime || !['completed', 'failed', 'cancelled'].includes(proc.status)) return;
            const run = String(proc.endTime instanceof Date ? proc.endTime.getTime() : proc.endTime);
            if (countedRuns.get(proc.id) === run) return;
            countedRuns.delete(proc.id);
            countedRuns.set(proc.id, run);
            if (countedRuns.size > 1000) countedRuns.delete(countedRuns.keys().next().value!);
            void sandboxService.refreshUnpushed(workspaceId.slice(SANDBOX_WORKSPACE_PREFIX.length)).catch(() => undefined);
        };
        chatWorkspacePreparer.prepare = workspaceId => sandboxService.ensureReadyForWorkspace(workspaceId);
        bridge.setChatWorkspacePreparer(workspaceId => sandboxService.ensureReadyForWorkspace(workspaceId));
        sendToConversationRuntime.startSandboxThread = request => sandboxService.create(request);
        // Other servers start their project threads here over the event channel.
        if (opts.peerChannel) registerThreadStart(opts.peerChannel, request => sandboxService.create(request));
        sendToConversationRuntime.sandboxRepos = { add: (workspaceId, repo) => sandboxService.addRepoForWorkspace(workspaceId, repo) };
        sendToConversationRuntime.updateServer = createServerActions({ remoteServers: remoteServerRuntime });
        const localSandboxClient = createLocalSandboxClient(sandboxRpc);
        sendToConversationRuntime.manageSandbox = createSandboxActions({ remoteServers: remoteServerRuntime, localClient: () => localSandboxClient });
        sendToConversationRuntime.listServers = createServerList({
            remoteServers: remoteServerRuntime,
            localStatus: () => sandboxService.status({ forThisServer: true }),
            localName: () => opts.hostname || 'This computer',
        });
        // After recovery, record PRs that sandbox chats opened before PRs were
        // tracked on sandboxes, so their sandboxes close once those PRs merge.
        const recovered = sandboxService.recover().catch(() => undefined)
            .then(() => { void sandboxService.scanDiskUsage().catch(error => getServerLogger().warn({ error }, 'Initial sandbox disk scan failed')); })
            .then(() => backfillSandboxPullRequests(sandboxService, store))
            .catch(() => undefined);
        // The servers sandboxes here were made for, once recovered: the server tells each to read them again.
        sandboxOrigins = recovered.then(async () => (await sandboxService.list()).filter(sb => !sb.local).map(sb => sb.origin?.server))
            .catch(() => []);
        // Spare checkouts for repos sandboxes used, so the next sandbox starts warm.
        void recovered.then(() => sandboxService.prewarm()).catch(() => undefined);
        const idleDays = () => sandboxesConfig()?.idleDays ?? DEFAULT_CONFIG.sandboxes.idleDays;
        opts.backgroundScheduler?.register({
            id: 'sandboxes:disk-warning-check',
            when: { every: 60 * 1000 },
            enabled: () => true,
            run: () => sandboxService.checkDiskWarnings(),
        });
        opts.backgroundScheduler?.register({
            id: 'sandboxes:disk-scan',
            when: { every: 30 * 60 * 1000 },
            enabled: () => true,
            run: () => sandboxService.scanDiskUsage(),
        });
        opts.backgroundScheduler?.register({
            id: 'sandboxes:idle-sweep',
            when: { every: 60 * 60 * 1000 },
            // Local sandboxes (this server's own projects) are swept even with hosting off.
            // Always on: resolved threads and expired parked sandboxes are handled even with idle cleanup off.
            enabled: () => true,
            run: async () => {
                await sandboxService.sweepIdle(idleDays());
                await sandboxService.prewarm();
            },
        });
        // Sandbox PRs merged or closed outside CoC (e.g. on GitHub) leave
        // "Ready for review" within a minute; dashboards re-list every 5s.
        // Then sandboxes whose PRs have all merged or closed, and whose
        // threads are idle, are closed (branch kept) so they free their slot.
        opts.backgroundScheduler?.register({
            id: 'sandboxes:pr-state',
            when: { every: SANDBOX_PR_STATE_POLL_MS },
            enabled: () => true,
            run: async () => {
                await sandboxService.refreshPullRequestStates();
                await sandboxService.releaseFinished();
            },
        });
        // Local projects whose chats run in sandboxes (group.json runOn): on a
        // remote server, or on this one (runOn.serverId 'local').
        const threadRunReporter = createThreadRunReporter({
            store,
            delivery: new ProcessMessageDeliveryService({ store, bridge: bridgeWithResolvedDefaults }),
            recoverPendingMessages: (workspaceId, processId) => bridge.recoverPendingMessages(workspaceId, processId),
            batching: () => {
                const config = (opts.runtimeConfigService?.config ?? opts.resolvedConfig)?.chat?.threadResultBatching;
                const defaults = DEFAULT_CONFIG.chat.threadResultBatching;
                return {
                    enabled: config?.enabled ?? defaults.enabled,
                    windowMs: (config?.windowSeconds ?? defaults.windowSeconds) * 1000,
                    maxWaitMs: (config?.maxWaitSeconds ?? defaults.maxWaitSeconds) * 1000,
                    quietMs: DEFAULT_THREAD_RESULT_BATCHING.quietMs,
                };
            },
            activeTask: processId => {
                const found = bridge.findTaskByProcessId(processId);
                if (!found || (found.status !== 'running' && found.status !== 'queued')) return undefined;
                const relayRequestId = bridge.getTask(found.id)?.payload.relayRequestId;
                return { status: found.status, ...(typeof relayRequestId === 'string' ? { relayRequestId } : {}) };
            },
        });
        const peerChannel = opts.peerChannel;
        const remoteProjectChats = new RemoteProjectChats({
            dataDir,
            peerThreads: peerChannel ? {
                start: async (identity, body) => startedSandbox(await peerChannel.request<ThreadStartResult>(identity, THREAD_START, body, THREAD_START_TIMEOUT_MS)),
            } : undefined,
            pushesChanges: peerChannel ? serverId => {
                const identity = remoteServerRuntime.list().find(server => server.id === serverId)?.serverIdentity;
                return !!identity && peerChannel.status().some(link => link.peer === identity && link.connected && link.supported);
            } : undefined,
            store,
            remoteServers: remoteServerRuntime,
            peers: opts.peerChannel,
            serverIdentity: getOrCreateServerIdentity(dataDir),
            pluginSnapshot: async projectId => {
                const config = opts.runtimeConfigService?.config ?? opts.resolvedConfig ?? DEFAULT_CONFIG;
                if (!config.plugins.enabled) return undefined;
                const skipped: string[] = [];
                const snapshot = await pluginSnapshotForSandbox(store, dataDir, projectId, config.skills, skipped);
                return { snapshot, skipped };
            },
            scheduler: opts.backgroundScheduler,
            sandboxes: sandboxService,
            enqueueLocalChat: enqueueFirstChat,
            pullRequestState: createSandboxPullRequestStateReader({ dataDir }),
            onRemoteChat: (link, chat) => projectNotifier.onRemoteThreadChat({
                projectId: link.projectId, linkId: link.id, chatId: chat.processId, linkChat: true,
                title: chat.title || chat.promptPreview || '',
                // A restart-cut run that its host resumes is not a failure yet.
                status: chat.status === 'failed' && (chat.restartResumeAt || chat.usageLimitRetryAt) ? 'running' : chat.status, endTime: chat.endTime,
                asks: chat.pendingAskUserCount ?? 0, openDecisions: chat.openDecisionCount ?? 0, lastReplyPreview: chat.lastReplyPreview,
            }),
            // Each finished run of a thread a chat started goes back to that chat,
            // several close together as one message (one reply).
            reportRun: threadRunReporter,
            endReportPass: running => threadRunReporter.endPass(running),
            // A new thread lists at once (preparing), not only when its chat starts.
            onLinksChanged: projectId => opts.changeFeed?.notifyIn(projectId, 'sandboxes'),
        });
        sandboxRpc.threads = remoteProjectChats;
        sandboxRpc.pinnedThreads = projectId => readRepoGroup(dataDir, projectId)?.pinnedThreads;
        // A project orchestrator's new threads start in the project's sandboxes.
        sendToConversationRuntime.peers = opts.peerChannel;
        sendToConversationRuntime.projectThreads = {
            start: ({ projectId, requireSandbox, ...request }) => remoteProjectChats.startThread(projectId, request, requireSandbox),
            list: projectId => remoteProjectChats.list(projectId),
            reportingThread: (projectId, target) => remoteProjectChats.reportingThread(projectId, target),
            remoteThread: (projectId, target) => remoteProjectChats.remoteThread(projectId, target),
        };
        threadRunsReady = startThreadRuns({
            store, channel: opts.peerChannel,
            local: (project, run) => { remoteProjectChats.runEnded(project, run); },
        });
        // Messages from project threads on remote servers, and from a project
        // owner into the sandbox threads this server hosts for it.
        if (opts.peerChannel) {
            const postRelayed = createSendMessageCapability(store, bridge, prepareChatWorkspace);
            registerThreadMessages({
                channel: opts.peerChannel,
                projectChat: projectId => readRepoGroup(dataDir, projectId)?.orchestratorProcessId,
                threadOnPeer: (projectId, sandboxId, peer) => remoteProjectChats.threadOnPeer(projectId, sandboxId, peer),
                remoteThread: (projectId, target) => remoteProjectChats.remoteThread(projectId, target),
                peerIdentity: serverId => remoteProjectChats.peerIdentity(serverId),
                localChat: async chatId => {
                    const proc = await store.getProcess(chatId).catch(() => undefined);
                    const workspaceId = proc?.metadata?.workspaceId as string | undefined;
                    if (!proc || !workspaceId) return proc ? {} : undefined;
                    if (isRepoGroupWorkspaceId(workspaceId)) return { projectId: workspaceId };
                    const record = isSandboxWorkspaceId(workspaceId) ? readSandboxRecordByWorkspace(store, workspaceId) : undefined;
                    if (!record?.origin) return {};
                    return record.local ? { projectId: record.origin.project } : { hostedFor: record.origin.server };
                },
                post: ({ processId, content, relayFrom, requestId }) => postRelayed({ processId, content, deliveryMode: 'steer', relayFrom, relayRequestId: requestId }),
                posted: async (processId, requestId) => {
                    const proc = await store.getProcess(processId).catch(() => undefined);
                    return !!proc && !!(proc.conversationTurns?.some(turn => turn.relayRequestId === requestId)
                        || proc.pendingMessages?.some(message => message.relayRequestId === requestId));
                },
            });
            registerThreadRuns({ channel: opts.peerChannel, runEnded: (project, run, from) => remoteProjectChats.runEnded(project, run, from) });
            // Hosts push their sandbox changes: thread results and lists update at once.
            if (opts.changeFeed) {
                registerSandboxChanges({ channel: opts.peerChannel, feed: opts.changeFeed, hostChanged: from => remoteProjectChats.hostChanged(from) });
            }
        }
    }

    // Pause / resume / restart for projects (Projects look): holds the queues of
    // the project and its local sandbox threads and stops running turns.
    const sendProjectMessage = createSendMessageCapability(store, bridge);
    const projectPause = createProjectPauseOps({
        dataDir,
        store,
        pauseQueue: workspaceId => queueOps.pause({ repoId: workspaceId }),
        resumeQueue: workspaceId => queueOps.resume({ repoId: workspaceId }),
        cancelChat: processId => chatSettings.cancel(processId),
        hasActiveTask: processId => ['queued', 'running'].includes(bridge.findTaskByProcessId(processId)?.status ?? ''),
        sendMessage: (processId, content) => sendProjectMessage({ processId, content, deliveryMode: 'enqueue' }),
        localThreads: async projectId => (await sendToConversationRuntime.projectThreads?.list(projectId) ?? [])
            .filter(link => link.serverId === LOCAL_SANDBOX_SERVER_ID && !!link.workspaceId)
            .map(link => ({ workspaceId: link.workspaceId })),
        closeWarm: async processId => {
            await Promise.all(sdkServiceRegistry.getProviderNames()
                .map(name => sdkServiceRegistry.get(name)?.evictWarm?.({ warmKey: processId }).catch(() => undefined)));
        },
        log: message => process.stderr.write(`${message}\n`),
    });
    const chatPullRequests = createChatPullRequests({ store, dataDir });
    // Project threads that asked to resolve (set_thread_resolved) do once their PRs merge.
    opts.backgroundScheduler?.register({
        id: 'threads:auto-resolve',
        when: { every: THREAD_RESOLVE_POLL_MS },
        enabled: () => true,
        run: async () => { await resolveRequestedThreads({ store, pullRequests: chatId => chatPullRequests.current(chatId) }); },
    });
    const projectUsage = createProjectUsageOps({
        dataDir,
        store,
        pullRequests: chatPullRequests,
        projectChatId: projectId => readRepoGroup(dataDir, projectId)?.orchestratorProcessId,
        localThreads: async projectId => (await sendToConversationRuntime.projectThreads?.list(projectId) ?? [])
            .filter(link => link.serverId === LOCAL_SANDBOX_SERVER_ID && !!link.workspaceId)
            .map(link => ({ workspaceId: link.workspaceId, linkId: link.id })),
        remoteThreads: async projectId => (await sendToConversationRuntime.projectThreads?.list(projectId) ?? [])
            .filter(link => link.serverId !== LOCAL_SANDBOX_SERVER_ID)
            .map(link => ({
                linkId: link.id, serverId: link.serverId, serverLabel: link.serverLabel, baseUrl: link.baseUrl, processId: link.processId,
                title: link.title, workspaceId: link.workspaceId, pullRequests: link.pullRequests?.length ?? 0,
                mergedPullRequests: link.pullRequests?.filter(pr => pr.state === 'merged').length ?? 0,
            })),
        remoteUsage: async (baseUrl, chatIds, days) => fromProjectUsageResponse(
            await createCocClient(ProjectService, createCocTransport({ baseUrl })).getProjectUsage({ chatIds, days }, { timeoutMs: 15_000 })),
    });
    // Queues start unpaused after a restart: hold paused projects' queues again.
    void store.getWorkspaces()
        .then(workspaces => projectPause.reapply(workspaces.map(w => w.id).filter(isRepoGroupWorkspaceId)))
        .catch(() => undefined);

    // ChatService Quick Ask RPCs: side-notes on chat turns and the stateless
    // answer for note/PDF selections.
    const sideNotes = createSideNoteOps({
        store,
        dataDir,
    });

    // Dreams: reviewable, workspace-scoped cards plus manual runs (AutomationService).
    // The live config guard controls availability.
    const { dreamIdleScheduler, dreamOps } = registerDreamArea({
        config: opts,
        store,
        bridge,
        queueFacade,
        dataDir,
        aiService: resolvedAiService,
        defaultProvider: concreteDefaultProvider(),
        resolveAiServiceForProvider: opts.resolveAiServiceForProvider,
        taskGroupService,
        prepareEnqueueTask,
        backgroundScheduler: opts.backgroundScheduler,
    });

    const activeWorkspaceBackgroundRefresher = new ActiveWorkspaceBackgroundRefresher({
        tracker: activeWorkspaceTracker,
        refreshWorkspace: async (workspaceId) => {
            await warmPullRequestWorkspaceCache({
                dataDir,
                workspaceId,
                repoId: workspaceId,
                store,
                service: repoTreeService,
            });
        },
    });

    // Notes mirror of virtual workspaces (GitService.GetStatus{notes_mirror} / Run{sync_notes_mirror})
    const notesMirror = createNotesMirrorOps(
        (workspaceId) => opts.syncEngines?.get(workspaceId),
        (workspaceId) => {
            try {
                const prefsPath = path.join(opts.dataDir, 'repos', workspaceId, 'preferences.json');
                if (fs.existsSync(prefsPath)) {
                    return JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
                }
            } catch { /* return undefined */ }
            return undefined;
        },
    );

    const mcpConfig = createMcpConfigOps({ store, dataDir, createCopilotMcpClient, mcpTokenStore });
    return { teamsMessagingManager, whatsappMessagingManager, autoPullManager, agentProvidersQuotaCache, quotaPauseWatcher, activeWorkspaceBackgroundRefresher, dreamIdleScheduler, repoTreeService,
        startupReady: Promise.all([remoteResultsReady, remoteReturnReady, threadRunsReady]).then(() => undefined),
        teamsIc3OwnCommands, teamsReactions, canvasMutations, mcpConfig, remoteServerRuntime, sandboxOrigins,
        // One field per line; add new fields in alphabetical order.
        rpc: {
            chatPullRequests,
            chatReads: createChatReadOps({ store, bridge, dataDir, botControlEnabled: () => getLiveFeatureFlags().botManagedConversationsEnabled === true }),
            admin: adminDataOps,
            gitWrites: { bridge, getGitWorktreeExecutionEnabled },
            chatActivity: createChatActivityWatch({ store, botManagedConversationsEnabled: () => getLiveFeatureFlags().botManagedConversationsEnabled === true }),
            messagingConnections: {
                teams: teamsMessagingOps,
                whatsapp: whatsappMessagingOps,
                teamsIc3OwnCommandsStatus: teamsIc3OwnCommands ? () => teamsIc3OwnCommands.getStatus() : undefined,
                teamsReactionsStatus: teamsReactions ? () => teamsReactions.getStatus() : undefined,
            },
            chatMessages,
            dreams: dreamOps,
            stats: statsOps,
            promptSuggestions,
            chatUpdates,
            chatActions,
            ralphSessions,
            chatSettings,
            chatTerminal,
            sideNotes,
            turnActions,
            remoteServers,
            repoChatHistory,
            chatAutomations,
            comments: commentOps,
            notesMirror,
            notesRoots: createNotesRootOps(store, dataDir, { readRepoPreferences, updateRepoPreferences }),
            projectActivity: createProjectActivityOps({
                store,
                dataDir,
                readQueue: (workspaceId) => readRepoQueueSnapshot({
                    bridge,
                    store,
                    botManagedConversationsEnabled: () => getLiveFeatureFlags().botManagedConversationsEnabled === true,
                }, workspaceId),
                getBotControlEnabled: () => getLiveFeatureFlags().botManagedConversationsEnabled === true,
                safePullDeps: createSafePullDepsFactory({ dataDir, getWsServer }),
            }),
            filePreviews: createFilePreviewOps(store, dataDir),
            noteChats: createNoteChatOps(() => store.getDatabase()),
            tasks: taskOps,
            pullRequestActions,
            scheduleExtras,
            terminals: terminalOps,
            voice: voiceOps,
            queue: queueOps,
            chatGroups: taskGroupService,
            repoFiles: { tree: repoTreeService },
            sandboxes: sandboxRpc,
            delegation: remoteDelegation,
            projectFiles: createProjectFileOps({
                dataDir,
                onPinsChanged: id => getWsServer()?.broadcastProcessEvent({ type: 'workspace-topology-changed', workspaceId: id, action: 'updated', timestamp: Date.now() }),
            }),
            extensions: { dataDir, mcpAuthOps, languageServers: createLanguageServerOps(dataDir), isEnabled: () => (opts.runtimeConfigService?.config ?? opts.resolvedConfig)?.plugins?.enabled === true, skills: createSkillOps({ store, dataDir }), mcp: createMcpExtensions(mcpConfig), llmTools: createLlmToolExtensions(createLlmToolsConfigOps({ store, dataDir, cronEnabled: opts.resolvedConfig?.cron?.enabled ?? false, getLiveFeatureFlags })) },
            projects: {
                dataDir, store, onProjectCreated, exclusiveWriter: projectExclusiveWriter, remoteServers: remoteServerRuntime, chatList: chatListOps,
                pause: projectPause,
                usage: projectUsage,
                notifier: projectNotifier,
                activeRepos: activeWorkspaceTracker,
                onThreadPinsChanged: projectId => opts.changeFeed?.notifyIn(projectId, 'sandboxes'),
                onProjectChanged: (workspaceId, action) => {
                    getWsServer()?.broadcastProcessEvent({ type: 'workspace-topology-changed', workspaceId, action, timestamp: Date.now() });
                    void reconcileChats();
                },
                onRepoChanged: (workspaceId, action) => {
                    getWsServer()?.broadcastProcessEvent({ type: 'workspace-topology-changed', workspaceId, action, timestamp: Date.now() });
                },
                onProjectsReordered: () => {
                    getWsServer()?.broadcastProcessEvent({ type: 'project-order-changed', timestamp: Date.now() });
                },
            },
            ...(agentProvidersContext ? { providers: {
                agentProviders: agentProvidersContext,
                getDefaultProvider: concreteDefaultProvider,
                warmModels: true,
                // On-demand SDK installs land in coc's own node_modules: __dirname at runtime = dist/server/routes/.
                cocInstallDir: path.join(__dirname, '../../..'),
                checkSdks: () => checkSdkAvailability(sdkServiceRegistry),
            } } : {}),
            preferences: {
                dataDir,
                tasks: taskOps,
                getSyncEngine: (workspaceId) => opts.syncEngines?.get(workspaceId),
                onRepoPreferencesChanged: async (workspaceId) => {
                    await Promise.all([
                        autoPullManager.configureWorkspace(workspaceId),
                    ]);
                    notesGitTimerManager?.configureWorkspace(workspaceId, dataDir);
                },
            },
        } };
}

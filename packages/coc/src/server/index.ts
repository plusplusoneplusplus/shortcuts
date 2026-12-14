import { listSessionWorkspaceOwners } from './canvas-extensions/session-workspace';
import { reconcileGeneratedPublications } from './canvas-extensions/generated-publication';
/**
 * Creates and manages an HTTP server for the `coc serve` command.
 */

import { CanvasStore } from './canvas/canvas-store';
import { createCanvasUpdateNotifier } from './canvas/canvas-update-notifier';
import { deleteGeneratedCanvasRecords, loadCanvasExtensionInstances } from './canvas-extensions/instance-records';
import { createCanvasExtensionCallbacks } from './canvas-extensions/conversation-callbacks';
import { resolveOwnerCanvasExtensions } from './canvas-extensions/generated-packages';
import * as http from 'http';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import { CanvasExtensionHostRegistry } from './canvas-extensions/host-registry';
import { releaseOrchestratorWarmClients } from './executors/orchestrator-profile';
import { listCanvasMcpServers } from './canvas-extensions/mcp-server-list';
import { getServerLogger } from './logging/server-logger';
import { createRequestHandler } from './router';
import { getOrCreateServerIdentity } from './servers/server-identity';
import { registerAllRoutes } from './routes/index';
import { ProcessWebSocketServer, toProcessSummary } from './streaming/websocket';
import { generateDashboardHtml } from './spa';
import { getBundleETag, getDashboardBuildId } from './spa/html-template';
import { generateIconSvg } from './spa/icon-template';
import { DASHBOARD_DIST_DIR } from './spa/dashboard-dist';
import type { ExecutionServerOptions, ExecutionServer, ServerCloseOptions } from './types';
import type { Route } from './types';
import {
    loadNativeNotesIndex,
    nativeRepoFilesStatus,
    nativeGitStatus,
    nativeNotesIndexStatus,
} from '@plusplusoneplusplus/coc-native';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { ModelInfo } from '@plusplusoneplusplus/coc-shared';
import { warmWslDistroCache } from '@plusplusoneplusplus/coc-core/platform';
import { registerGitNetworkCredentials } from './accounts/git-credentials';
import { startAgentGitCredentials } from './accounts/git-credential-helper';
import { disposeAdoTokenResolver, ProviderFactory, ProviderType, warmAdoAccessToken } from '@plusplusoneplusplus/coc-git-providers';
import { CopilotSDKService, sdkServiceRegistry, SDK_PROVIDER_COPILOT, SDK_PROVIDER_CODEX, SDK_PROVIDER_CLAUDE, SDK_PROVIDER_OPENCODE, SDK_PROVIDER_FREEHAND, modelMetadataStore, registerCodexSDKService, registerClaudeSDKService, registerOpenCodeSDKService, registerFreehandSDKService } from '@plusplusoneplusplus/coc-agent-sdk';
import { cleanupAllStalePasteFiles, SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { createProcessWorkspaceResolver } from './processes/process-workspace-resolver';
import { MultiRepoQueueRouter } from './queue/multi-repo-queue-router';
import { createQueueInfrastructure } from './infrastructure/queue-infrastructure';
import { sweepOrphanedRunningProcesses, collectResumableFollowUpProcessIds } from './processes/finalize-orphaned-turn';
import { classifyRestartIntent, clearRestartIntent, readRestartIntent, recordRestartIntent } from './processes/restart-intent';
import { isSandboxWorkspaceId } from './sandboxes/sandbox-service';
import { reenqueuePendingAskUserResumes } from './processes/resume-pending-ask-user-answers';
import { ensureGlobalWorkspace, GLOBAL_WORKSPACE_ID } from './workspaces/global-workspace';
import { ensureMyWorkWorkspace, seedMyWorkDefaultNotes } from './workspaces/my-work-workspace';
import { createScheduleInfrastructure } from './infrastructure/schedule-infrastructure';
import { BackgroundScheduler } from './schedule/background-scheduler';
import { createCronInfrastructure } from './infrastructure/cron-infrastructure';
import { createTurnPerformanceInfrastructure } from './infrastructure/turn-performance-infrastructure';
import { ConversationToolInventoryStore } from './storage/conversation-tool-inventory-store';
import { createEnqueueWakeup } from './cron/enqueue-wakeup';
import { createTriggerInfrastructure } from './infrastructure/trigger-infrastructure';
import { createCiChecksFetcher } from './triggers/ci-checks-fetcher';
import { createCiLogFetcher } from './triggers/ci-log-fetcher';
import { createMcpOauthInfrastructure } from './mcp-oauth';
import type { CronInfrastructure } from './infrastructure/cron-infrastructure';
import type { TriggerInfrastructure } from './infrastructure/trigger-infrastructure';
import { createCleanupInfrastructure } from './infrastructure/cleanup-infrastructure';
import { createWebSocketInfrastructure } from './infrastructure/websocket-infrastructure';
import { createWatcherInfrastructure } from './infrastructure/watcher-infrastructure';
import { acquireNativeWatchService, type NativeWatchServiceLike } from './shared/native-watch-service';
import { ExplorerWatcher } from './repos/explorer-watcher';
import { createTerminalInfrastructure } from './infrastructure/terminal-infrastructure';
import { createLanguageServerInfrastructure } from './infrastructure/language-server-infrastructure';
import { HeapMonitor } from './admin/heap-monitor';
import { coerceChatStyle, setChatStylePromptOverridesProvider } from './executors/chat-style-prompt';
import { buildRuntimeFeatures } from './config/runtime-config-handler';
import { RuntimeConfigService } from '../config/runtime-config-service';
import { createQueueRuntimeConfig } from './queue/queue-runtime-config';
import { registerPluginUpdateJob } from './plugins';
import { autoUpdateBundledSkills, autoInstallDefaultSkills, autoInstallMyWorkSkills, DEFAULT_SKILLS_SETTINGS } from '@plusplusoneplusplus/forge';
import { createCLIAIInvoker } from '../ai-invoker';
import { shortenHostname } from './core/hostname-utils';
import { createRpcHandler } from './rpc/rpc-handler';
import { registerMessagingService } from './rpc/messaging-service';
import { TeamsChatsRuntime } from './messaging/teams-chats-runtime';
import { readCocVersion, registerServerService } from './rpc/server-service';
import { registerDeviceService } from './rpc/device-service';
import { registerDocumentService } from './rpc/document-service';
import { registerChatService } from './rpc/chat-service';
import { createEventService, EventService } from '@plusplusoneplusplus/coc-api';
import { createChatPullRequests } from './rpc/chat-pull-requests';
import { registerAutomationService } from './rpc/automation-service';
import { createChatAutomations } from './rpc/chat-automations';
import { registerFileService } from './rpc/file-service';
import { createNotesFileOps } from './notes/notes-file-ops';
import { registerGitService } from './rpc/git-service';
import { registerPullRequestService } from './rpc/pull-request-service';
import { registerWorkItemService } from './rpc/work-item-service';
import { createMyWorkOps } from './workspaces/my-work-ops';
import { registerSandboxService } from './rpc/sandbox-service';
import { registerRemoteServerService } from './rpc/remote-server-service';
import { registerAdminService } from './rpc/admin-service';
import { registerSettingService } from './rpc/setting-service';
import { registerExtensionService } from './rpc/extension-service';
import { createCanvasExtensionOps } from './canvas-extensions/canvas-extension-ops';
import { registerEnvironmentService } from './rpc/environment-service';
import { registerCommentService } from './rpc/comment-service';
import { registerProjectService } from './rpc/project-service';
import { registerProviderService } from './rpc/provider-service';
import { gitInfoCache } from './git/git-info-cache';
import { NotesGitTimerManager } from './notes/git/notes-git-timer-manager';
import { DevTunnelConnector } from './servers/devtunnel-connector';
import { SshConnector } from './servers/ssh-connector';
import { RemoteServerStore } from './servers/remote-server-store';
import { SyncEngine } from './sync/sync-engine';
import { DEFAULT_SYNC_INTERVAL_MINUTES } from './sync/sync-constants';
import { ContainerLinkClient } from './container-link/container-client';
import { registerContainerLinkRoutes } from './container-link/container-link-routes';
import { createMcpRequestHandler, createLoopbackChatToolsClient, createRemoteChatToolsSource } from './mcp/mcp-routes';
import { NotesSearchService } from './notes/notes-search-service';
import { onRepoPreferencesChanged } from './preferences/repository';
import { createDecisionService } from './decisions/decision-service';
import { createKustoClientRuntime } from './kusto/kusto-client-runtime';
import { getDefaultSkillsToInstall } from './skills/default-skill-selection';
import { CronStore } from './cron/cron-store';
import { cancelLegacySentinelScanCrons } from './cron/legacy-sentinel-crons';
import { BrowserNavigationApprovals } from './llm-tools/browser-navigation-approval';
import { ChatPadStore } from './pad/pad-store';

// ============================================================================
// Close Handler Builder
// ============================================================================

function formatLocalBaseUrl(host: string, port: number): string {
    const hostForUrl = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
    const needsBrackets = hostForUrl.includes(':') && !hostForUrl.startsWith('[');
    return `http://${needsBrackets ? `[${hostForUrl}]` : hostForUrl}:${port}`;
}

interface CloseHandlerDeps {
    adoDispose?: () => void;
    kustoDispose?: () => void;
    canvasRunsDispose?: () => void;
    canvasExtensionsDispose?: () => Promise<void>;
    /** Writes the restart intent (runs this shutdown cuts off); first thing on close. */
    recordRestartIntent?: () => void;
    staleDetector: { dispose(): void };
    outputPruner: { stopListening(): void };
    heapMonitor: { dispose(): void };
    taskWatcher: { closeAll(): void };
    notesWatcher: { closeAll(): void };
    notesSearchService: { dispose(): void };
    watchService: NativeWatchServiceLike;
    notesSearchPreferencesDispose: () => void;
    scheduleManager: { dispose(): void };
    scheduleInfraDispose: () => void;
    notesGitTimerManager: NotesGitTimerManager;
    bridge: MultiRepoQueueRouter;
    queuePersistence: { dispose(): void };
    wsServer: ProcessWebSocketServer;
    terminalWsServer?: { closeAll(): void };
    terminalSessionManager?: { destroyAll(): void };
    languageServerInfra?: { dispose(): Promise<void> };
    remoteServerConnector: { dispose(): void };
    remoteServerSshConnector: { dispose(): void };
    cronExecutor?: { shutdownAll(): void };
    cronInfraDispose?: () => void;
    turnPerformanceInfraDispose?: () => void;
    triggerManager?: { shutdownAll(): void };
    triggerInfraDispose?: () => void;
    backgroundScheduler: { shutdown(): Promise<void> };
    mcpOauthDispose?: () => void;
    teamsMessagingManager?: { disconnect(): Promise<void>; disconnectForShutdown?(): Promise<void>; dispose?(): void };
    teamsIc3OwnCommands?: { dispose(): Promise<void> };
    teamsReactions?: { dispose(): Promise<void> };
    teamsChats?: { dispose(): void };
    whatsappMessagingManager?: { disconnect(): Promise<void>; disconnectForShutdown?(): Promise<void>; dispose(): void };
    syncEngines?: Map<string, SyncEngine>;
    autoPullManager?: { dispose(): void };
    workItemGitHubPullPoller?: { dispose(): void };
    workItemAzureBoardsPullPoller?: { dispose(): void };
    activeWorkspaceBackgroundRefresher?: { dispose(): void };
    dreamIdleScheduler?: { dispose(): void };
    repoTreeService?: { dispose(): void };
    agentProvidersQuotaCache?: { dispose(): void };
    quotaPauseWatcher?: { dispose(): void };
    containerLink?: { stop(): void };
    activeSockets: Set<import('net').Socket>;
    server: http.Server;
}

function buildCloseHandler(deps: CloseHandlerDeps): (opts?: ServerCloseOptions) => Promise<{ drainOutcome?: 'completed' | 'timeout' }> {
    return async (closeOptions) => {
        const { staleDetector, outputPruner, taskWatcher, notesWatcher,
                scheduleManager, bridge, queuePersistence, wsServer, activeSockets, server } = deps;

        // Before anything stops: a provider child can get the same SIGTERM and
        // fail its turn while this closes. Startup resumes those runs.
        deps.recordRestartIntent?.();

        deps.canvasRunsDispose?.();
        await deps.canvasExtensionsDispose?.();
        await deps.teamsReactions?.dispose();
        await deps.teamsIc3OwnCommands?.dispose();
        deps.teamsChats?.dispose();
        staleDetector.dispose();
        outputPruner.stopListening();
        deps.heapMonitor.dispose();
        taskWatcher.closeAll();
        notesWatcher.closeAll();
        deps.notesSearchPreferencesDispose();
        deps.notesSearchService.dispose();
        scheduleManager.dispose();
        deps.watchService.dispose();
        deps.scheduleInfraDispose();
        deps.cronExecutor?.shutdownAll();
        deps.cronInfraDispose?.();
        deps.turnPerformanceInfraDispose?.();
        deps.triggerManager?.shutdownAll();
        deps.triggerInfraDispose?.();
        await deps.backgroundScheduler.shutdown();
        deps.mcpOauthDispose?.();
        await (deps.teamsMessagingManager?.disconnectForShutdown?.() ?? deps.teamsMessagingManager?.disconnect());
        deps.teamsMessagingManager?.dispose?.();
        await (deps.whatsappMessagingManager?.disconnectForShutdown?.() ?? deps.whatsappMessagingManager?.disconnect());
        deps.whatsappMessagingManager?.dispose();
        deps.syncEngines?.forEach(e => e.stop());
        deps.autoPullManager?.dispose();
        deps.workItemGitHubPullPoller?.dispose();
        deps.workItemAzureBoardsPullPoller?.dispose();
        deps.activeWorkspaceBackgroundRefresher?.dispose();
        deps.dreamIdleScheduler?.dispose();
        deps.repoTreeService?.dispose();
        deps.agentProvidersQuotaCache?.dispose();
        deps.quotaPauseWatcher?.dispose();
        deps.containerLink?.stop();
        gitInfoCache.dispose();
        deps.notesGitTimerManager.dispose();

        let drainOutcome: 'completed' | 'timeout' | undefined;
        if (closeOptions?.drain) {
            const result = await bridge.drainAll(closeOptions.drainTimeoutMs);
            drainOutcome = result.outcome;
        }

        queuePersistence.dispose();
        if (!closeOptions?.drain) {
            bridge.dispose();
        }
        deps.kustoDispose?.();
        deps.adoDispose?.();

        deps.terminalSessionManager?.destroyAll();
        deps.terminalWsServer?.closeAll();
        await deps.languageServerInfra?.dispose();
        deps.remoteServerConnector.dispose();
        deps.remoteServerSshConnector.dispose();
        wsServer.closeAll();
        for (const socket of activeSockets) {
            socket.destroy();
        }
        activeSockets.clear();
        await new Promise<void>((resolve, reject) => {
            server.close((err) => {
                if (err) { reject(err); } else { resolve(); }
            });
        });

        return { drainOutcome };
    };
}

// ============================================================================
// Public API
// ============================================================================

/**
 * Create and start the CoC execution server.
 *
 * @param options - Server options
 * @returns A running ExecutionServer instance
 */
export async function createExecutionServer(options: ExecutionServerOptions = {}): Promise<ExecutionServer> {
    const port = options.port ?? 4000;
    const host = options.host ?? '127.0.0.1';
    const dataDir = options.dataDir ?? path.join(os.homedir(), '.coc');
    const store = options.store ?? new SqliteProcessStore({ dbPath: ':memory:' });
    fs.mkdirSync(dataDir, { recursive: true });
    const serverIdentity = getOrCreateServerIdentity(dataDir);

    // Resolve the default WSL distro before anything normalizes a path into a
    // workspace identity. The lookup spawns `wsl.exe`, so it has to happen once,
    // up front and awaited: a bare Linux path normalized before the cache is warm
    // would key as `wsl://default/...` and the same path key as
    // `wsl://<distro>/...` afterwards, splitting one repo across two identities.
    // Forge's export and the SDK's alias now reach one shared module with one
    // cache, so a single warm covers both; the pair is asserted in
    // forge's `test/utils/shared-platform-exports.test.ts`.
    await warmWslDistroCache();

    // Notes content search is native-only. Validate the complete capability at
    // composition time, while each root's filesystem build remains lazy until
    // the service receives its first search for that scope.
    const notesAddon = loadNativeNotesIndex();
    const watchService = acquireNativeWatchService();
    const notesSearchService = new NotesSearchService({ nativeAddon: notesAddon, watchService });
    const notesSearchPreferencesDispose = onRepoPreferencesChanged(({ workspaceId, preferences }) => {
        notesSearchService.reconcileConfiguredRoots(
            workspaceId,
            preferences.additionalNotesRoots ?? [],
        );
    });

    const runtimeConfigService = new RuntimeConfigService({ configPath: options.configPath, fileConfig: options.fileConfig });

    // Live read of the admin-edited chat-style prompt text. `buildChatStyleBlock`
    // is synchronous and called deep inside prompt assembly, so it pulls the
    // overrides through this provider instead of taking a config argument.
    // Edits therefore land on the next injection, with no restart.
    setChatStylePromptOverridesProvider(() => runtimeConfigService.config.features.chatStylePrompts);

    // Startup-captured config snapshot. Consumers below that use this directly
    // are infrastructure that wires once at startup. Admin-editable fields among
    // them are classified as follows:
    //
    //   restartRequired (infrastructure wired at startup):
    //     - terminal.enabled   → terminal pty/session manager
    //     - cron.enabled      → cron executor, timer registry
    //
    //   Non-admin-editable (no migration needed):
    //     - monitoring.heapCheck → heap monitor
    //     - skills.autoUpdate, skills.defaultSkills → startup skill install
    //     - features.autoMemoryPromotion → auto-promote scheduler
    //
    // Route handlers and SPA feature flags use runtimeConfigService for live
    // reads (see registerAllRoutes and spaHtml closure below). Queue execution
    // reads through `queueConfig` below — the one config boundary into the
    // queue, so it can never resolve a different file than this service.
    const resolvedConfig = runtimeConfigService.config;

    // The single configuration boundary between the authoritative config
    // service and the queue/executor graph. Every setting it exposes is
    // classified `live`, so admin edits reach execution without a restart and
    // always come from `options.configPath`, not `~/.coc/config.yaml`.
    const queueConfig = createQueueRuntimeConfig(runtimeConfigService);

    // Forward declaration — bridge captures this via closure before wsServer is assigned
    let wsServer!: ProcessWebSocketServer;

    // Forward declaration — terminal infra is created after the HTTP server
    let terminalInfra: import('./infrastructure/terminal-infrastructure').TerminalInfrastructure | undefined;

    // Forward declaration — language-server infra is created after the HTTP server
    let languageServerInfra: import('./infrastructure/language-server-infrastructure').LanguageServerInfrastructure | undefined;

    // Forward declaration — cron infra is created after queue infra
    // One owner for server-side background timers (cron and trigger ticks so far).
    const backgroundScheduler = new BackgroundScheduler();
    let cronInfra: CronInfrastructure | undefined;

    // Forward declaration — trigger infra is created after queue infra
    let triggerInfra: TriggerInfrastructure | undefined;

    // Forward declaration — turn-performance infra is created after queue infra;
    // executors read the store lazily through the getter passed to the bridge.
    let turnPerformanceInfra: import('./infrastructure/turn-performance-infrastructure').TurnPerformanceInfrastructure | undefined;
    const toolInventoryStore = new ConversationToolInventoryStore(store.getDatabase());

    // Forward declaration — the in-process enqueue capability for the opt-in
    // `send_message` tool is bound at the route layer (where the queue
    // global state + provider-default resolution live), which runs after the
    // queue infra (and its executors) are created. The late-bound getter passed
    // to createQueueInfrastructure reads this once routes finish registering.
    let enqueueChatCapability: import('./llm-tools/send-to-conversation-tool').EnqueueChatFn | undefined;
    // Forward declaration — the in-process follow-up delivery capability for the
    // post mode of `send_message`. Bound at the route layer (where the
    // store + queue bridge live) after the queue infra is created; the late-bound
    // getter passed to createQueueInfrastructure reads this once routes register.
    let sendMessageCapability: import('./llm-tools/send-to-conversation-tool').SendMessageFn | undefined;
    let getBrowserRuntime: (() => import('@plusplusoneplusplus/coc-client').BrowserControlRuntime | undefined) | undefined;
    let browserState: import('./llm-tools/browser-tools').BrowserToolStateStore | undefined;
    let sendToConversationRuntime: import('./llm-tools/send-to-conversation-tool').SendToConversationRuntimeOptions | undefined;
    // Forward declaration — the in-process Ralph launch behind
    // `send_message` mode "ralph", bound at the route layer.
    let launchRalphCapability: import('./ralph/ralph-launch-service').LaunchRalphFn | undefined;
    // Forward declaration — the WhatsApp/Teams ask_user question relay, bound at
    // the route layer where the connectors are created.
    let askUserQuestionRelay: import('./messaging/ask-user-relay').AskUserQuestionRelay | undefined;


    // Native Teams sign-in always needs pending lifecycle routes.
    const mcpOauthEnabled = resolvedConfig.mcpOauth.enabled === true;
    const mcpOauthInfra = createMcpOauthInfrastructure({
        autoRefresh: mcpOauthEnabled && resolvedConfig.mcpOauth?.autoRefresh?.enabled
            ? { enabled: true }
            : undefined,
    });

    // Register the Codex provider unconditionally so per-chat routing can resolve
    // Codex even when it was enabled after startup. Codex authentication is owned
    // by the Codex SDK/CLI rather than the CoC server.
    registerCodexSDKService();

    // Register the Claude provider unconditionally so the /api/agent-providers
    // endpoint and per-chat routing can check availability regardless of whether
    // claude.enabled was set at startup. Live config gates actual usage.
    registerClaudeSDKService();

    // Register the OpenCode provider unconditionally so per-chat routing can
    // resolve OpenCode. Live config gates actual usage.
    registerOpenCodeSDKService();

    // Register the Freehand ACP provider unconditionally; spawning `freehand acp`
    // happens per turn, and live config gates actual usage.
    registerFreehandSDKService();

    const requestedProvider = resolvedConfig.defaultProvider === 'codex' ? 'codex'
        : resolvedConfig.defaultProvider === 'claude' ? 'claude'
        : resolvedConfig.defaultProvider === 'opencode' ? 'opencode'
        : resolvedConfig.defaultProvider === 'freehand' ? 'freehand'
        : 'copilot';
    const effectiveProvider = requestedProvider === 'codex' && sdkServiceRegistry.has(SDK_PROVIDER_CODEX)
        ? 'codex'
        : requestedProvider === 'claude' && sdkServiceRegistry.has(SDK_PROVIDER_CLAUDE)
            ? 'claude'
            : requestedProvider === 'opencode' && sdkServiceRegistry.has(SDK_PROVIDER_OPENCODE)
                ? 'opencode'
                : requestedProvider === 'freehand' && sdkServiceRegistry.has(SDK_PROVIDER_FREEHAND)
                    ? 'freehand'
                    : 'copilot';
    if (requestedProvider === 'codex' && effectiveProvider !== 'codex') {
        process.stderr.write('[ExecutionServer] defaultProvider=codex requested, but Codex provider is not registered; falling back to Copilot\n');
    }
    if (requestedProvider === 'claude' && effectiveProvider !== 'claude') {
        process.stderr.write('[ExecutionServer] defaultProvider=claude requested, but Claude provider is not registered; falling back to Copilot\n');
    }
    if (requestedProvider === 'opencode' && effectiveProvider !== 'opencode') {
        process.stderr.write('[ExecutionServer] defaultProvider=opencode requested, but OpenCode provider is not registered; falling back to Copilot\n');
    }
    const resolvedAiService = options.aiService ?? sdkServiceRegistry.getOrThrow(
        effectiveProvider === 'codex' ? SDK_PROVIDER_CODEX
            : effectiveProvider === 'claude' ? SDK_PROVIDER_CLAUDE
            : effectiveProvider === 'opencode' ? SDK_PROVIDER_OPENCODE
            : effectiveProvider === 'freehand' ? SDK_PROVIDER_FREEHAND
            : SDK_PROVIDER_COPILOT,
    );

    // Per-chat provider resolver: checks runtime enablement, then looks up the
    // SDK service. Returns the Copilot service unconditionally; blocks Codex/Claude
    // when their respective enabled flag is false in the live admin config.
    const resolveAiServiceForProvider = (provider: import('./tasks/task-types').ChatProvider): import('@plusplusoneplusplus/coc-agent-sdk').ISDKService => {
        if (provider === 'codex') {
            const liveConfig = runtimeConfigService.config;
            if (!liveConfig.codex?.enabled) {
                throw new Error('Codex provider is currently disabled. Enable Codex in Admin settings to use it.');
            }
            const svc = sdkServiceRegistry.get(SDK_PROVIDER_CODEX);
            if (!svc) {
                throw new Error('Codex SDK service is not available. Codex may not be installed on this server.');
            }
            return svc;
        }
        if (provider === 'claude') {
            const liveConfig = runtimeConfigService.config;
            if (!liveConfig.claude?.enabled) {
                throw new Error('Claude provider is currently disabled. Enable Claude in Admin settings to use it.');
            }
            const svc = sdkServiceRegistry.get(SDK_PROVIDER_CLAUDE);
            if (!svc) {
                throw new Error('Claude SDK service is not available. Install @anthropic-ai/claude-agent-sdk and restart the server.');
            }
            return svc;
        }
        if (provider === 'opencode') {
            const liveConfig = runtimeConfigService.config;
            if (!liveConfig.opencode?.enabled) {
                throw new Error('OpenCode provider is currently disabled. Enable OpenCode in Admin settings to use it.');
            }
            const svc = sdkServiceRegistry.get(SDK_PROVIDER_OPENCODE);
            if (!svc) {
                throw new Error('OpenCode SDK service is not available. Install @opencode-ai/sdk and restart the server.');
            }
            return svc;
        }
        if (provider === 'freehand') {
            const liveConfig = runtimeConfigService.config;
            if (!liveConfig.freehand?.enabled) {
                throw new Error('Freehand provider is currently disabled. Enable Freehand in Admin settings to use it.');
            }
            const svc = sdkServiceRegistry.get(SDK_PROVIDER_FREEHAND);
            if (!svc) {
                throw new Error('Freehand provider is not registered on this server.');
            }
            return svc;
        }
        return options.aiService ?? sdkServiceRegistry.getOrThrow(SDK_PROVIDER_COPILOT);
    };
    // Copilot-only features (decision API) resolve once at startup; undefined maps to 503 per request.
    const resolveCopilotServiceOrUndefined = () => {
        try {
            return resolveAiServiceForProvider('copilot');
        } catch {
            return undefined;
        }
    };

    // Configure the same Copilot service resolved by one-shot consumers before they capture it.
    const copilotService = resolveCopilotServiceOrUndefined();
    if (copilotService instanceof CopilotSDKService) {
        copilotService.configureTransformTransport(resolvedConfig.copilot.transformTransport);
    }

    // Shared by the decision route and the `system_one` chat tool.
    const decisionService = createDecisionService(copilotService);
    const kustoRuntime = createKustoClientRuntime(() => runtimeConfigService.config.kusto);
    const unsubscribeKustoConfig = runtimeConfigService.onChange(() => kustoRuntime.syncConfig());
    const extensionCanvasStore = new CanvasStore(dataDir);
    for (const workspace of await store.getWorkspaces()) extensionCanvasStore.listCanvases(workspace.id);
    const canvasExtensionHosts = new CanvasExtensionHostRegistry({
        getOwnerScriptRunner: () => bridge.runOwnerScript,
        listMcpServers: owner => listCanvasMcpServers({ store, dataDir, workspaceId: owner.workspaceId }),
        deleteGeneratedRecords: owner => { deleteGeneratedCanvasRecords(extensionCanvasStore, owner); },
        loadInstances: (owner, key) => loadCanvasExtensionInstances(extensionCanvasStore, owner, key),
        listExtensions: owner => resolveOwnerCanvasExtensions({ ...owner, dataDir, store, config: runtimeConfigService.config }),
        config: () => runtimeConfigService.config, store, dataDir,
        log: message => getServerLogger().warn(message),
        send: (...args) => canvasExtensionCallbacks.send(...args),
        ephemeralQuery: (...args) => canvasExtensionCallbacks.ephemeralQuery(...args),
    });
    const unsubscribeCanvasExtensionsConfig = runtimeConfigService.onChange(() => {
        void canvasExtensionHosts.syncConfig().catch(error => getServerLogger().warn({ error }, 'Canvas extension cleanup failed'));
    });
    const canvasExtensionRuntime = {
        config: () => runtimeConfigService.config,
        hosts: canvasExtensionHosts,
        canvasStore: extensionCanvasStore,
        notifier: createCanvasUpdateNotifier({ processStore: store, getWsServer: () => wsServer }),
    };

    // Reconcile durable owners before exposing routes; never start extension code during recovery.
    for (const owner of await listSessionWorkspaceOwners(dataDir)) {
        const conversation = await store.getProcess(owner.processId, owner.workspaceId);
        if (!conversation || conversation.metadata?.workspaceId !== owner.workspaceId) {
            await canvasExtensionHosts.stopConversation(owner, true);
        } else {
            try { reconcileGeneratedPublications({ ...canvasExtensionRuntime, ...owner, dataDir, processStore: store }); }
            catch (error) { getServerLogger().warn({ error, ...owner }, 'Generated canvas recovery failed; retained for retry'); }
        }
    }

    const { registry, bridge, queuePersistence, queueFacade, activateQueueProcessing } = createQueueInfrastructure(
        store, dataDir, { ...options, aiService: resolvedAiService }, queueConfig,
        () => wsServer,
        () => {
            if (!cronInfra) return undefined;
            return {
                store: cronInfra.cronStore,
                executor: cronInfra.cronExecutor,
                emit: cronInfra.emit,
                resolveWorkspaceId: resolveProcessWorkspaceId,
                enqueueWakeup: createEnqueueWakeup({
                    store: cronInfra!.wakeupStore,
                    executor: cronInfra!.wakeupExecutor,
                }),
            };
        },
        () => mcpOauthEnabled ? mcpOauthInfra.manager : undefined,
        effectiveProvider,
        resolveAiServiceForProvider,
        // Live read of the admin global system prompt so edits apply without a
        // restart. Threaded to user-facing chat executors via the queue bridge.
        () => runtimeConfigService.config.chat.globalSystemPrompt,
        // Forward-reference accessor for the trigger manager so the queue bridge
        // can clear a trigger's in-flight guard when its fix turn completes.
        // triggerInfra is created after queue infra (like cronInfra), so read it
        // lazily through this closure.
        () => triggerInfra ? {
            manager: triggerInfra.triggerManager, createTrigger: triggerInfra.createTrigger,
        } : undefined,
        // Late-bound enqueue capability for the `send_message` tool;
        // bound at the route layer below, read here once routes register.
        () => enqueueChatCapability,
        // Late-bound follow-up delivery capability for the post mode of
        // `send_message`; bound at the route layer below.
        () => sendMessageCapability,
        // Runtime provider/tier helpers for `send_message`.
        () => sendToConversationRuntime,
        // Live read of the chat-style experiment flag. Checked as each new
        // conversation starts, so turning the feature off immediately stops
        // prompt injection even for an older client.
        () => runtimeConfigService.config.features.chatStyleSelector === true,
        // Live read of the server-wide default chat style. Applied to a new
        // conversation only when the request carried no explicit style, so an
        // API caller or an older client inherits the admin's choice.
        () => coerceChatStyle(runtimeConfigService.config.features.defaultChatStyle),
        // Late-bound turn-performance metric store; created after queue infra.
        () => turnPerformanceInfra?.turnPerformanceStore,
        () => decisionService,
        () => askUserQuestionRelay,
        () => launchRalphCapability,
        () => kustoRuntime,
        () => getBrowserRuntime?.(),
        () => browserState,
        () => toolInventoryStore,
        () => canvasExtensionRuntime,
    );
    const canvasExtensionCallbacks = createCanvasExtensionCallbacks({
        config: () => runtimeConfigService.config, store, dataDir, bridge,
        resolveAiService: resolveAiServiceForProvider,
        log: message => getServerLogger().info(message),
    });
    // Owner workspace for cron automation: live queue task, then persisted process.
    const resolveProcessWorkspaceId = createProcessWorkspaceResolver(bridge, store);

    // Finalize any orphaned 'running' / 'cancelling' processes left behind by
    // an unclean shutdown, before we accept client requests. Chat follow-ups
    // re-enqueued by the queue persistence layer (restore() already ran inside
    // createQueueInfrastructure) point their payload.processId back at the
    // original conversation, so those processes are recoverable — revive them
    // to 'queued' rather than mark them failed.
    // Chats the sweep failed; routes schedule a "continue" resume for them.
    let restartInterruptedProcessIds: string[] = [];
    try {
        const resumableProcessIds = collectResumableFollowUpProcessIds([
            ...queueFacade.getQueued(),
            ...queueFacade.getRunning(),
        ]);
        const { finalized, revived, failedIds } = await sweepOrphanedRunningProcesses(store, {
            error: 'Process orphaned by server restart',
            protectedProcessIds: resumableProcessIds,
        });
        restartInterruptedProcessIds = failedIds;
        if (finalized > 0 || revived > 0) {
            process.stderr.write(
                `[ExecutionServer] Startup recovery: finalized ${finalized} orphaned in-flight process(es), revived ${revived} to pending\n`,
            );
        }
    } catch {
        // Non-fatal — startup must not be blocked by sweep failures.
    }

    // Runs the last shutdown recorded as in flight: a turn its SIGTERM failed
    // before the server exited is a restart interruption, not a provider
    // failure. They join the sweep's chats for restart resume. The intent is
    // cleared once the resumes are scheduled (a crash before that reads it again).
    let restartIntentId: string | undefined;
    try {
        const intent = readRestartIntent(dataDir);
        if (intent) {
            restartIntentId = intent.id;
            const workspaceIds = new Set((await store.getWorkspaces()).map(ws => ws.id));
            const { interrupted } = await classifyRestartIntent(intent, {
                store,
                // A sandbox whose workspace is gone was removed: its work is discarded.
                workspaceExists: id => !isSandboxWorkspaceId(id) || workspaceIds.has(id),
            });
            const known = new Set(restartInterruptedProcessIds);
            const added = interrupted.filter(id => !known.has(id));
            restartInterruptedProcessIds = [...restartInterruptedProcessIds, ...added];
            if (added.length > 0) {
                process.stderr.write(`[ExecutionServer] Startup recovery: ${added.length} run(s) failed by the last shutdown marked as restart-interrupted\n`);
            }
        }
    } catch {
        // Non-fatal — the sweep's chats still resume.
    }

    // AC-04: re-enqueue an ask_user resume for any process that still carries a
    // durable pendingAskUserAnswer but has no in-flight resume task. Covers a
    // restart that landed between the answer submit and the resume running.
    // Idempotent — resume tasks restored by the queue persistence layer are
    // detected as in-flight and skipped. Uses the router (bridge) to enqueue so
    // workspace-only processes route to the correct per-repo queue, and the
    // aggregate facade to read in-flight tasks across all repos.
    try {
        const reenqueued = await reenqueuePendingAskUserResumes(store, {
            getQueued: () => queueFacade.getQueued(),
            getRunning: () => queueFacade.getRunning(),
            enqueue: (input) => bridge.enqueue(input),
        });
        if (reenqueued > 0) {
            process.stderr.write(
                `[ExecutionServer] Startup recovery: re-enqueued ${reenqueued} pending ask_user resume(s)\n`,
            );
        }
    } catch {
        // Non-fatal — startup must not be blocked by resume re-enqueue failures.
    }

    const { scheduleManager, repoEventPoller, dispose: scheduleInfraDispose } = await createScheduleInfrastructure(dataDir, queueFacade, store, watchService, backgroundScheduler);

    // Turn-performance metric store (TTFT/TPS rows in the shared processes.db).
    // Non-fatal: metrics must never block server startup.
    try {
        turnPerformanceInfra = createTurnPerformanceInfrastructure(dataDir, store);
    } catch (err) {
        process.stderr.write(`[ExecutionServer] Turn-performance metrics disabled: ${err instanceof Error ? err.message : String(err)}\n`);
    }

    const cronEnabled = resolvedConfig.cron?.enabled ?? false;
    const canvasEnabled = resolvedConfig.canvas?.enabled ?? false;

    if (cronEnabled) {
        cronInfra = await createCronInfrastructure({
            dataDir,
            scheduler: backgroundScheduler,
            queueFacade,
            store,
            emit: (event) => {
                try {
                    wsServer?.broadcastProcessEvent({
                        type: event.type,
                        cronId: event.cron.id,
                        processId: event.cron.processId,
                        status: event.cron.status,
                        workspaceId: event.cron.workspaceId,
                        timestamp: Date.now(),
                    });
                } catch { /* best-effort broadcast */ }
            },
            resolveWorkspaceId: resolveProcessWorkspaceId,
            executeFollowUp: (processId, message, attachments, mode, deliveryMode, images, selectedSkillNames, model, turnSource) =>
                bridge.executeFollowUp(processId, message, attachments, mode, deliveryMode, images, selectedSkillNames, model, turnSource),
            emitWakeup: (event) => {
                try {
                    wsServer?.broadcastProcessEvent({
                        type: event.type,
                        wakeupId: event.wakeup.id,
                        processId: event.wakeup.processId,
                        status: event.wakeup.status,
                        workspaceId: event.wakeup.workspaceId,
                        timestamp: Date.now(),
                    });
                } catch { /* best-effort broadcast */ }
            },
        });
    } else {
        // Retired Sentinel scan crons are cancelled even when cron tooling is off.
        cancelLegacySentinelScanCrons(new CronStore(store.getDatabase()));
    }

    // Trigger infrastructure — generic event → action framework (CI auto-fix
    // monitors). Always wired; individual
    // triggers are armed only by explicit authorization. Mirrors the cron infra
    // wiring; re-arms active triggers on startup.
    triggerInfra = await createTriggerInfrastructure({
        dataDir,
        scheduler: backgroundScheduler,
        queueFacade,
        deliveryBridge: bridge,
        recoverPendingMessages: (workspaceId, processId) => bridge.recoverPendingMessages(workspaceId, processId),
        store,
        emit: (event) => {
            try {
                wsServer?.broadcastProcessEvent({
                    type: event.type,
                    triggerId: event.trigger.id,
                    processId: event.trigger.processId,
                    status: event.trigger.status,
                    workspaceId: event.trigger.workspaceId,
                    timestamp: Date.now(),
                });
            } catch { /* best-effort broadcast */ }
        },
        ciChecksFetcher: createCiChecksFetcher({ dataDir, store }),
        ciLogFetcher: createCiLogFetcher({ dataDir }),
    });

    // Cleanup infra is created after the store is ready
    let cleanupInfra: ReturnType<typeof createCleanupInfrastructure>;

    const heapMonitor = new HeapMonitor(resolvedConfig.monitoring.heapCheck);
    heapMonitor.start(backgroundScheduler);
    registerPluginUpdateJob(backgroundScheduler, dataDir, () => runtimeConfigService.config.plugins?.enabled === true);

    // Auto-update stale globally-installed bundled skills (non-blocking on errors)
    if (resolvedConfig.skills.autoUpdate) {
        const globalSkillsDir = path.join(dataDir, 'skills');
        autoUpdateBundledSkills(globalSkillsDir).then(result => {
            if (result.updated.length > 0) {
                for (const u of result.updated) {
                    process.stderr.write(`[skills] Auto-updated "${u.name}" ${u.previousVersion} → ${u.newVersion}\n`);
                }
            }
            for (const e of result.errors) {
                process.stderr.write(`[skills] Failed to update "${e.name}": ${e.error}\n`);
            }
        }).catch(() => { /* best-effort — never block startup */ });
    }

    // Auto-install default bundled skills into the global skills dir (non-blocking on errors).
    // Feature-backed skills are installed only when their underlying tools are available.
    const defaultSkillsToInstall = getDefaultSkillsToInstall(
        resolvedConfig.skills.defaultSkills,
        { cronEnabled, canvasEnabled },
    );
    if (defaultSkillsToInstall.length > 0) {
        const globalSkillsDir = path.join(dataDir, 'skills');
        autoInstallDefaultSkills(globalSkillsDir, defaultSkillsToInstall).then(result => {
            for (const name of result.installed) {
                process.stderr.write(`[skills] Auto-installed default skill "${name}"\n`);
            }
            for (const e of result.errors) {
                process.stderr.write(`[skills] Failed to install default skill "${e.name}": ${e.error}\n`);
            }
        }).catch(() => { /* best-effort — never block startup */ });
    }

    // Mirror installed bundled skills to Codex when Codex is enabled (non-blocking on errors).
    // This happens once on server startup to ensure Codex has access to all globally installed
    // bundled skills without needing to read from ~/.coc/skills directly.
    if (resolvedConfig.codex?.enabled) {
        const globalSkillsDir = path.join(dataDir, 'skills');
        import('./skills/codex-skill-mirror').then(({ syncInstalledSkillsToCodex }) => {
            return syncInstalledSkillsToCodex(globalSkillsDir);
        }).then(result => {
            if (result.synced.length > 0) {
                process.stderr.write(`[skills] Synced ${result.synced.length} skill(s) to Codex\n`);
            }
            for (const e of result.errors) {
                process.stderr.write(`[skills] Failed to sync "${e.name}" to Codex: ${e.error}\n`);
            }
        }).catch(() => { /* best-effort — never block startup */ });
    }

    // Mirror installed bundled skills to Claude Code when the Claude provider is enabled
    // (non-blocking on errors). Copies each skill's SKILL.md to ~/.claude/commands/<name>.md
    // so Claude Code discovers them as slash commands on next startup.
    if (resolvedConfig.claude?.enabled) {
        const globalSkillsDir = path.join(dataDir, 'skills');
        import('./skills/claude-skill-mirror').then(({ syncInstalledSkillsToClaude }) => {
            return syncInstalledSkillsToClaude(globalSkillsDir);
        }).then(result => {
            if (result.synced.length > 0) {
                process.stderr.write(`[skills] Synced ${result.synced.length} skill(s) to Claude\n`);
            }
            for (const e of result.errors) {
                process.stderr.write(`[skills] Failed to sync "${e.name}" to Claude: ${e.error}\n`);
            }
        }).catch(() => { /* best-effort — never block startup */ });
    }

    const globalWorkspace = await ensureGlobalWorkspace(dataDir, store);
    bridge.registerRepoId(globalWorkspace.id, globalWorkspace.rootPath);

    const myWorkWorkspace = await ensureMyWorkWorkspace(
        dataDir,
        store,
        runtimeConfigService.config.myWork?.enabled ?? false,
    );
    const myWorkSkillsDir = path.join(myWorkWorkspace.rootPath, DEFAULT_SKILLS_SETTINGS.installPath);
    autoInstallMyWorkSkills(myWorkSkillsDir).then(result => {
        for (const name of result.installed) {
            process.stderr.write(`[skills] Auto-installed My Work skill "${name}"\n`);
        }
        for (const e of result.errors) {
            process.stderr.write(`[skills] Failed to install My Work skill "${e.name}": ${e.error}\n`);
        }
    }).catch(() => { /* best-effort — never block startup */ });
    bridge.registerRepoId(myWorkWorkspace.id, myWorkWorkspace.rootPath);

    // Seed default notes when the feature is toggled on at runtime (off→on)
    // without requiring a restart. The config snapshot carries no diff, so we
    // track the last-seen enabled state ourselves. seedMyWorkDefaultNotes is itself
    // guarded on notes-dir absence, so re-toggling never re-seeds deleted notes.
    let prevMyWorkEnabled = runtimeConfigService.config.myWork?.enabled ?? false;
    runtimeConfigService.onChange((snapshot) => {
        const nextMyWorkEnabled = snapshot.config.myWork?.enabled ?? false;
        if (nextMyWorkEnabled && !prevMyWorkEnabled) {
            try {
                seedMyWorkDefaultNotes(myWorkWorkspace.rootPath);
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                process.stderr.write(`[my-work] Failed to seed default notes on enable: ${message}\n`);
            }
        }
        prevMyWorkEnabled = nextMyWorkEnabled;
    });

    // Eagerly register all known workspaces with the schedule manager so repo
    // schedules start timers immediately — not lazily on first HTTP request.
    const allWorkspaces = await store.getWorkspaces();
    // fetch/pull/push run by CoC send the connected account for the repo.
    const disposeGitNetworkCredentials = registerGitNetworkCredentials(dataDir, store);
    // Agents' own git commands ask `coc git-credential` for the same account.
    const disposeAgentGitCredentials = await startAgentGitCredentials(dataDir, store,
        error => getServerLogger().warn({ error }, 'Could not set up the Git credential helper'));
    for (const ws of allWorkspaces) {
        await scheduleManager.registerWorkspacePath(ws.id, ws.rootPath);
    }
    // The first Azure DevOps token runs several Azure CLI commands (seconds on
    // macOS). Start it in the background now so the first PR banner of an
    // Azure DevOps repository does not wait for it.
    if (allWorkspaces.some(ws => ws.remoteUrl && ProviderFactory.detectProviderType(ws.remoteUrl) === ProviderType.ADO)) {
        warmAdoAccessToken({ dataDir });
    }

    const aiInvoker = createCLIAIInvoker({ approvePermissions: true, aiService: resolvedAiService });
    cleanupInfra = createCleanupInfrastructure(store, dataDir, queueFacade, backgroundScheduler);
    const { outputPruner, staleDetector } = cleanupInfra;
    const notesGitTimerManager = new NotesGitTimerManager();
    const remoteServerStore = new RemoteServerStore(store.getDatabase(), dataDir);
    const remoteServerConnector = new DevTunnelConnector();
    const remoteServerSshConnector = new SshConnector();

    // Sync engines — one per virtual workspace, only active when gitRemote is configured.
    const syncEngines = new Map<string, SyncEngine>();
    for (const workspaceId of ['my_work']) {
        syncEngines.set(workspaceId, new SyncEngine({
            dataDir,
            workspaceId,
            aiInvoker,
        }));
    }

    let localBaseUrl = formatLocalBaseUrl(host, port);
    const routes: Route[] = [];
    const { teamsMessagingManager, whatsappMessagingManager, workItemGitHubPullPoller, workItemAzureBoardsPullPoller, autoPullManager, agentProvidersQuotaCache, quotaPauseWatcher, activeWorkspaceBackgroundRefresher, dreamIdleScheduler, repoTreeService, startupReady, teamsIc3OwnCommands, teamsReactions, canvasMutations, remoteServerRuntime, rpc: rpcDeps } = registerAllRoutes(routes, {
        store, bridge, queueFacade, scheduleManager, repoEventPoller, backgroundScheduler,
        notesGitTimerManager,
        dataDir, configPath: options.configPath,
        tokenTtlMs: options.tokenTtlMs,
        globalWorkspaceRootPath: globalWorkspace.rootPath,
        resolvedAiService, getWsServer: () => wsServer,
        decisionService,
        queuePersistence,
        aiInvoker,
        getTerminalSessionManager: () => terminalInfra?.terminalSessionManager,
        resolvedConfig,
        runtimeConfigService,
        canvasExtensionRuntime,
        remoteServerStore,
        remoteServerConnector,
        remoteServerSshConnector,
        getLocalBaseUrl: () => localBaseUrl,
        cronStore: cronInfra?.cronStore,
        cronExecutor: cronInfra?.cronExecutor,
        wakeupStore: cronInfra?.wakeupStore,
        wakeupExecutor: cronInfra?.wakeupExecutor,
        usageLimitRetryWakeups: cronInfra ? {
            enqueue: createEnqueueWakeup({ store: cronInfra.wakeupStore, executor: cronInfra.wakeupExecutor }),
            cancel: (wakeupId) => cronInfra!.wakeupExecutor.cancel(wakeupId),
        } : undefined,
        restartInterruptedProcessIds,
        onRestartResumesScheduled: () => { if (restartIntentId) clearRestartIntent(dataDir, restartIntentId); },
        triggerStore: triggerInfra?.triggerStore,
        triggerManager: triggerInfra?.triggerManager,
        triggerEmit: triggerInfra?.emit,
        mcpOauthManager: mcpOauthInfra?.manager,
        resolveAiServiceForProvider,
        cronEmit: cronInfra?.emit,
        hostname: os.hostname(),
        bindAddress: host,
        syncEngines,
        getTurnPerformanceStore: () => turnPerformanceInfra?.turnPerformanceStore,
        toolInventoryStore,
        setEnqueueChat: (fn) => { enqueueChatCapability = fn; },
        setSendMessage: (fn) => { sendMessageCapability = fn; },
        setBrowserControl: (getRuntime, state) => { getBrowserRuntime = getRuntime; browserState = state; },
        setLaunchRalph: (fn) => { launchRalphCapability = fn; },
        setAskUserQuestionRelay: (relay) => { askUserQuestionRelay = relay; },
        setSendToConversationRuntime: (runtime) => { sendToConversationRuntime = runtime; },
    });
    const unsubscribeCanvasRunsConfig = runtimeConfigService.onChange(() => canvasMutations.syncConfig());
    await startupReady;
    // Restore auto-commit timers for all workspaces that had it enabled
    notesGitTimerManager.startAll(store, dataDir).catch(() => { /* best-effort */ });
    // Arm server-side git auto-pull for every repo whose preference enables it.
    // Anchored on each repo's persisted last run, so a restart mid-interval does
    // not reset the countdown.
    autoPullManager.startAll().catch(() => { /* best-effort */ });

    // Container link persistence helpers
    const containerLinkConfigPath = path.join(dataDir, 'container-link.json');
    function saveContainerLinkConfig(url: string | undefined, agentName: string | undefined): void {
        try {
            if (url) {
                fs.writeFileSync(containerLinkConfigPath, JSON.stringify({ containerUrl: url, agentName: agentName ?? null }));
            } else {
                if (fs.existsSync(containerLinkConfigPath)) fs.unlinkSync(containerLinkConfigPath);
            }
        } catch { /* best-effort */ }
    }
    function loadContainerLinkConfig(): { containerUrl: string; agentName?: string } | null {
        try {
            if (fs.existsSync(containerLinkConfigPath)) {
                const raw = JSON.parse(fs.readFileSync(containerLinkConfigPath, 'utf8'));
                if (raw?.containerUrl) return raw;
            }
        } catch { /* ignore corrupt file */ }
        return null;
    }

    // Container link state (mutable — can be set/cleared via API)
    let containerLink: ContainerLinkClient | undefined;
    let containerLinkBroadcastUnsub: (() => void) | undefined;
    // CLI flag takes priority; otherwise load persisted config
    const savedLinkConfig = !options.containerUrl ? loadContainerLinkConfig() : null;
    let containerLinkUrl: string | undefined = options.containerUrl ?? savedLinkConfig?.containerUrl;
    let containerLinkAgentName: string | undefined = options.containerAgentName ?? savedLinkConfig?.agentName;

    registerContainerLinkRoutes(routes, {
        getContainerLink: () => containerLink,
        getContainerUrl: () => containerLinkUrl,
        getAgentName: () => containerLinkAgentName,
        setContainerLink: (url: string, agentName?: string) => {
            containerLink?.stop();
            containerLinkBroadcastUnsub?.();
            containerLinkUrl = url;
            containerLinkAgentName = agentName ?? containerLinkAgentName;
            saveContainerLinkConfig(containerLinkUrl, containerLinkAgentName);
            containerLink = new ContainerLinkClient({
                containerUrl: url,
                agentName: containerLinkAgentName,
                localPort: port,
                getWorkspaces: async () => {
                    const ws = await store.getWorkspaces();
                    return ws.map(w => ({ id: w.id, name: w.name, rootPath: w.rootPath }));
                },
            });
            containerLink.start();
            containerLinkBroadcastUnsub = wsServer.onBroadcast(data => containerLink?.forwardEvent(data));
            process.stderr.write(`[container-link] Connecting to container at ${url}\n`);
        },
        clearContainerLink: () => {
            containerLink?.stop();
            containerLinkBroadcastUnsub?.();
            containerLink = undefined;
            containerLinkBroadcastUnsub = undefined;
            containerLinkUrl = undefined;
            saveContainerLinkConfig(undefined, undefined);
            process.stderr.write(`[container-link] Disconnected\n`);
        },
    });

    const rawHostname = os.hostname();
    const handler = createRequestHandler({
        serverIdentity,
        routes, spaHtml: () => {
            // Use RuntimeConfigService snapshot for feature flags so admin
            // config updates are reflected without re-reading disk on every
            // page load. The SPA also fetches /api/config/runtime for fresh
            // feature flags, making the embedded values bootstrap-only.
            const liveConfig = runtimeConfigService.config;
            return generateDashboardHtml({
                hostname: liveConfig.serve?.serverName || shortenHostname(rawHostname),
                features: buildRuntimeFeatures(liveConfig),
                bindAddress: host,
            });
        },
        store, spaETag: () => getBundleETag(runtimeConfigService.revision),
        staticDir: DASHBOARD_DIST_DIR,
        getIconSvg: () => generateIconSvg(rawHostname),
    });
    const handleMcp = createMcpRequestHandler({
        isEnabled: () => options.mcp === true || runtimeConfigService.config.features.mcpServer !== false,
        getClient: createLoopbackChatToolsClient(() => localBaseUrl),
        getRemotes: createRemoteChatToolsSource(remoteServerRuntime),
        listServers: sendToConversationRuntime?.listServers ? () => sendToConversationRuntime!.listServers!() : undefined,
        startSandboxThread: sendToConversationRuntime?.startSandboxThread
            ? request => sendToConversationRuntime!.startSandboxThread!(request) : undefined,
        startProjectThread: sendToConversationRuntime?.projectThreads
            ? request => sendToConversationRuntime!.projectThreads!.start({ ...request, mode: request.mode === 'ask' ? 'ask' : 'autopilot' }) : undefined,
    });
    const teamsMessagesEnabled = () => runtimeConfigService.config.features?.teamsMessages !== false;
    const teamsChats = new TeamsChatsRuntime({ teams: teamsMessagingManager, dataDir, enabled: teamsMessagesEnabled() });
    runtimeConfigService.onChange(() => teamsChats.setEnabled(teamsMessagesEnabled()));
    const notesFileOps = createNotesFileOps({ store, dataDir, searchService: notesSearchService });
    const handleRpc = createRpcHandler(router => {
        registerServerService(router, {
            getName: () => runtimeConfigService.config.serve?.serverName || shortenHostname(rawHostname),
            version: readCocVersion(),
            identity: serverIdentity,
            startedAt: new Date(),
            usageLimitAutoRetry: () => runtimeConfigService.config.chat?.usageLimitAutoRetry ?? true,
            dataDir,
            configFilePath: () => runtimeConfigService.configPath,
            dashboardBuild: getDashboardBuildId,
            chatCount: () => store.getProcessCount(),
            stats: rpcDeps.stats,
        });
        const projectRpc = registerProjectService(router, rpcDeps.projects);
        const canvasExtensions = createCanvasExtensionOps({ dataDir, processStore: store, runtime: canvasExtensionRuntime });
        const chatRpc = registerChatService(router, { dataDir, store, getLocalBaseUrl: () => localBaseUrl, pullRequests: createChatPullRequests({ store, dataDir }), chatUpdates: rpcDeps.chatUpdates, chatActions: rpcDeps.chatActions, ralphSessions: rpcDeps.ralphSessions, chatSettings: rpcDeps.chatSettings, turnActions: rpcDeps.turnActions, repoChatHistory: rpcDeps.repoChatHistory, skills: rpcDeps.extensions.skills, promptSuggestions: rpcDeps.promptSuggestions, chatGroups: rpcDeps.chatGroups, reads: rpcDeps.chatReads, queue: rpcDeps.queue, activity: rpcDeps.chatActivity, canvasExtensions });
        registerDocumentService(router, { store, canvases: canvasMutations, notes: notesFileOps, canvasExtensions });
        registerAutomationService(router, { dataDir, store, manager: scheduleManager, chats: createChatAutomations(rpcDeps.chatAutomations), dreams: rpcDeps.dreams });
        const messagingRpc = registerMessagingService(router, teamsChats);
        router.service(EventService, createEventService({
            watchChats: chatRpc.watchChats, watchChat: chatRpc.watchChat, watchProjects: projectRpc.watchProjects, watchMessages: messagingRpc.watchMessages,
        }));
        registerFileService(router, { getLocalBaseUrl: () => localBaseUrl, tasks: rpcDeps.tasks, notes: notesFileOps, repos: rpcDeps.repoFiles, projectFiles: rpcDeps.projectFiles });
        registerGitService(router, { store, dataDir, getWsServer: () => wsServer, notesGitTimerManager, autoPullManager, ...rpcDeps.gitWrites });
        registerPullRequestService(router, { actions: rpcDeps.pullRequestActions });
        registerWorkItemService(router, { ops: rpcDeps.workItems, myWork: createMyWorkOps(dataDir) });
        registerSandboxService(router, { getLocalBaseUrl: () => localBaseUrl });
        registerRemoteServerService(router, { getLocalBaseUrl: () => localBaseUrl });
        registerAdminService(router, { getLocalBaseUrl: () => localBaseUrl, admin: rpcDeps.admin });
        registerSettingService(router, { ...rpcDeps.preferences, runtimeConfig: runtimeConfigService });
        registerExtensionService(router, { ...rpcDeps.extensions, canvasExtensions });
        registerEnvironmentService(router, { dataDir, store, onProjectChanged: rpcDeps.projects.onProjectChanged });
        registerCommentService(router, rpcDeps.comments);
        registerDeviceService(router, {
            dataDir,
            getPort: () => Number(new URL(localBaseUrl).port) || port,
            getServer: () => ({ name: runtimeConfigService.config.serve?.serverName || shortenHostname(rawHostname), identity: serverIdentity }),
            scheduler: backgroundScheduler,
        });
        if (rpcDeps.providers) {
            registerProviderService(router, rpcDeps.providers);
        }
    });
    const server = http.createServer((req, res) => {
        if (!handleMcp(req, res) && !handleRpc(req, res)) {
            handler(req, res);
        }
    });

    // Terminal infrastructure (optional — gated by config + native PTY availability)
    terminalInfra = createTerminalInfrastructure(store, resolvedConfig, dataDir);

    // Language-server infrastructure. Always composed: nothing spawns until a
    // browser attaches a document in a workspace that enabled language support.
    languageServerInfra = createLanguageServerInfrastructure(store, dataDir, {
        maxSessions: () => runtimeConfigService.config.languageServers.maxSessions,
        maxSessionsPerWorkspace: () => runtimeConfigService.config.languageServers.maxSessionsPerWorkspace,
    });

    const browserNavigationApprovals = new BrowserNavigationApprovals(dataDir);
    const chatPadStore = new ChatPadStore(store.getDatabase(), dataDir);
    wsServer = createWebSocketInfrastructure(
        server, store, bridge, registry, scheduleManager,
        terminalInfra?.terminalWsServer,
        languageServerInfra.languageServerWsServer,
        () => runtimeConfigService.config.features.botManagedConversations === true,
        undefined,
        process => {
            const workspaceId = process.metadata?.workspaceId;
            if (typeof workspaceId !== 'string') return;
            browserState?.delete(workspaceId, process.id);
            browserNavigationApprovals.forgetConversation(workspaceId, process.id);
            chatPadStore.deletePad(workspaceId, process.id);
        },
        event => {
            canvasExtensionHosts.onProcessChange(event);
            canvasMutations.onProcessChange(event);
            releaseOrchestratorWarmClients(event, sdkServiceRegistry);
        },
    );
    wsServer.browserControl.setEnabledGetter(() => runtimeConfigService.config.browserControl.enabled);
    wsServer.browserControl.setFramesEnabledGetter(() => runtimeConfigService.config.browserControl.framesEnabled === true);
    wsServer.browserControl.setHumanTakeoverEnabledGetter(() => runtimeConfigService.config.browserControl.humanTakeoverEnabled === true);
    wsServer.browserControl.setRichPasteEnabledGetter(() => runtimeConfigService.config.browserControl.richPasteEnabled === true);
    wsServer.browserControl.setBackgroundEnabledGetter(() => runtimeConfigService.config.browserControl.backgroundEnabled === true);
    wsServer.browserControl.setNavigationApprovalEnabledGetter(() => runtimeConfigService.config.browserControl.navigationApprovalEnabled !== false);
    wsServer.browserControl.setCursorOverlayEnabledGetter(() => runtimeConfigService.config.browserControl.cursorOverlayEnabled !== false);
    wsServer.browserControl.setNavigationApprovals(browserNavigationApprovals);
    runtimeConfigService.onChange(() => wsServer.browserControl.syncPolicies());
    const explorerWs = wsServer;
    explorerWs.setExplorerWatcher(new ExplorerWatcher(
        workspaceId => repoTreeService.resolveRepoRoot(workspaceId),
        (workspaceId, change) => explorerWs.sendExplorerChanged(workspaceId, change),
        watchService,
    ));
    const { taskWatcher, notesWatcher } =
        await createWatcherInfrastructure(store, dataDir, wsServer, bridge, notesSearchService, watchService);

    try {
        await modelMetadataStore.initialize(resolvedAiService as unknown as { listModels(): Promise<ModelInfo[]> });
    } catch (err) {
        process.stderr.write(`[ModelMetadataStore] warm-up failed: ${(err as Error)?.message ?? err}\n`);
    }

    await new Promise<void>((resolve, reject) => { server.on('error', reject); server.listen(port, host, resolve); });
    if (teamsMessagingManager.getStatus().enabled) {
        void teamsMessagingManager.connect().catch(err => {
            process.stderr.write(`[TeamsMessaging] startup connection failed: ${err instanceof Error ? err.message : String(err)}\n`);
        });
    }
    if (whatsappMessagingManager.getStatus().enabled) {
        void whatsappMessagingManager.connect().catch(err => {
            process.stderr.write(`[WhatsAppMessaging] startup connection failed: ${err instanceof Error ? err.message : String(err)}\n`);
        });
    }
    activateQueueProcessing();
    // Say which native search capabilities are active. All are required and
    // were validated before composition; reporting them separately is what
    // exposes stale packaging.
    {
        const nativeFileIndex = nativeRepoFilesStatus();
        const nativeNotesIndex = nativeNotesIndexStatus();
        const nativeContentSearch = nativeFileIndex;
        const nativeGit = nativeGitStatus();
        process.stderr.write(
            nativeFileIndex.loaded
                ? `native file index: loaded (${nativeFileIndex.binaryPath})\n`
                : `native file index: unavailable (${nativeFileIndex.reason})\n`,
        );
        process.stderr.write(
            nativeNotesIndex.loaded
                ? `native Notes index: loaded (${nativeNotesIndex.binaryPath})\n`
                : `native Notes index: unavailable (${nativeNotesIndex.reason})\n`,
        );
        process.stderr.write(
            nativeContentSearch.loaded
                ? `native content search: loaded (${nativeContentSearch.binaryPath})\n`
                : `native content search: unavailable (${nativeContentSearch.reason})\n`,
        );
        process.stderr.write(
            nativeGit.loaded
                ? `native git: loaded (${nativeGit.binaryPath})\n`
                : `native git: unavailable (${nativeGit.reason})\n`,
        );
    }
    try {
        // Once the startup connections settle, probe each online server so its
        // destination identity is cached and dashboards are told about it;
        // identity-qualified chat links cannot resolve against a server whose
        // identity the dashboard never observed.
        void Promise.allSettled([
            remoteServerConnector.connectConfigured(remoteServerStore.list()),
            remoteServerSshConnector.connectConfigured(remoteServerStore.list()),
        ]).then(() => remoteServerRuntime.list()).catch(() => { /* best-effort probe */ });
    } catch (error) {
        process.stderr.write(`[servers] Failed to start remote server connectors: ${error instanceof Error ? error.message : String(error)}\n`);
    }
    cleanupAllStalePasteFiles(dataDir).catch(() => { /* best-effort */ });

    // Start sync engines after server is listening (fire-and-forget — never blocks startup)
    for (const [workspaceId, engine] of syncEngines) {
        try {
            const prefsPath = path.join(dataDir, 'repos', workspaceId, 'preferences.json');
            if (fs.existsSync(prefsPath)) {
                const prefs = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
                if (prefs?.sync?.gitRemote) {
                    engine.start(prefs.sync.gitRemote, prefs.sync.intervalMinutes ?? DEFAULT_SYNC_INTERVAL_MINUTES).catch(() => {});
                }
            }
        } catch { /* best-effort */ }
    }
    workItemGitHubPullPoller.start().catch(error => {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`[work-items/github-poll] Failed to start background polling: ${message}\n`);
    });
    workItemAzureBoardsPullPoller.start().catch(error => {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`[work-items/azure-boards-poll] Failed to start background polling: ${message}\n`);
    });
    activeWorkspaceBackgroundRefresher.start();
    dreamIdleScheduler.start();

    const address = server.address();
    const actualPort = typeof address === 'object' && address ? address.port : port;
    // Overlay the real bound address onto the config snapshot so the admin
    // "Listening on" row reflects reality (e.g. desktop's ephemeral port).
    runtimeConfigService.setRuntimeAddress(host, actualPort);
    localBaseUrl = formatLocalBaseUrl(host, actualPort);
    const displayHost = host === '0.0.0.0' || host === '::' || host === '127.0.0.1' ? 'localhost' : host;
    const url = `http://${displayHost}:${actualPort}`;

    const activeSockets = new Set<import('net').Socket>();
    server.on('connection', (socket) => { activeSockets.add(socket); socket.on('close', () => activeSockets.delete(socket)); });

    // Start container link if configured via CLI or persisted config (call-home mode)
    if (containerLinkUrl) {
        containerLink = new ContainerLinkClient({
            containerUrl: containerLinkUrl,
            agentName: containerLinkAgentName,
            localPort: actualPort,
            getWorkspaces: async () => {
                const ws = await store.getWorkspaces();
                return ws.map(w => ({ id: w.id, name: w.name, rootPath: w.rootPath }));
            },
        });
        containerLink.start();
        containerLinkBroadcastUnsub = wsServer.onBroadcast(data => containerLink?.forwardEvent(data));
        process.stderr.write(`[container-link] Connecting to container at ${containerLinkUrl}\n`);
    }

    return {
        server, store, wsServer, port: actualPort, host, url,
        close: buildCloseHandler({
            recordRestartIntent: () => { recordRestartIntent(dataDir, queueFacade, 'shutdown'); },
            kustoDispose: () => { unsubscribeKustoConfig(); kustoRuntime.dispose(); },
            canvasRunsDispose: () => { unsubscribeCanvasRunsConfig(); canvasMutations.dispose(); },
            canvasExtensionsDispose: () => {
                unsubscribeCanvasExtensionsConfig();
                return canvasExtensionHosts.dispose();
            },
            adoDispose: () => { disposeAdoTokenResolver(dataDir); disposeGitNetworkCredentials(); disposeAgentGitCredentials(); },
            staleDetector, outputPruner, heapMonitor, taskWatcher, notesWatcher,
            notesSearchService, watchService,
            notesSearchPreferencesDispose,
            scheduleManager, scheduleInfraDispose, notesGitTimerManager, autoPullManager, bridge, queuePersistence, wsServer,
            terminalWsServer: terminalInfra?.terminalWsServer,
            terminalSessionManager: terminalInfra?.terminalSessionManager,
            languageServerInfra,
            remoteServerConnector,
            remoteServerSshConnector,
            cronExecutor: cronInfra?.cronExecutor,
            cronInfraDispose: cronInfra?.dispose,
            turnPerformanceInfraDispose: turnPerformanceInfra?.dispose,
            triggerManager: triggerInfra?.triggerManager,
            triggerInfraDispose: triggerInfra?.dispose,
            backgroundScheduler,
            mcpOauthDispose: mcpOauthInfra?.dispose,
            teamsMessagingManager,
            teamsIc3OwnCommands, teamsReactions, teamsChats,
            whatsappMessagingManager,
            syncEngines,
            workItemGitHubPullPoller,
            workItemAzureBoardsPullPoller,
            activeWorkspaceBackgroundRefresher,
            dreamIdleScheduler,
            repoTreeService,
            agentProvidersQuotaCache,
            quotaPauseWatcher,
            containerLink,
            activeSockets, server,
        }),
    };
}

// ============================================================================
// Public API
// ============================================================================

export type { ExecutionServerOptions, ExecutionServer, Route, ServerCloseOptions, ServeCommandOptions } from './types';
export type { ProcessStore } from '@plusplusoneplusplus/forge';

// Runtime Config Service
export { RuntimeConfigService } from '../config/runtime-config-service';
export type { RuntimeConfigSnapshot, RuntimeConfigUpdateResult, ConfigChangeEffect, ConfigFieldRuntime, ConfigChangeListener } from '../config/runtime-config-service';

// HTTP helpers (canonical source: shared/router.ts)
export { sendJson, send404, send400, send500, sendError, readJsonBody } from './shared/router';
export { createRequestHandler } from './router';
export type { RouterOptions } from './router';

// CORS / cross-origin policy (loopback-only allowance for REST + WS)
export { applyCorsHeaders, getDefaultCorsPolicy, isLoopbackOrigin } from './shared/cors';
export type { CorsPolicy } from './shared/cors';

// Deprecated compat wrapper — use sendJson(res, data, statusCode) instead
export { sendJSON, parseBody, parseQueryParams, stripExcludedFields } from './core/api-handler';
export { detectRemoteUrl, normalizeRemoteUrl } from './core/api-handler';

// WebSocket
export { ProcessWebSocketServer, toProcessSummary, toCommentSummary, attachWebSocketUpgradeHandler, isWebSocketOriginAllowed } from './streaming/websocket';
export type { WSClient, ExplorerWatchHandler, ProcessSummary, MarkdownCommentSummary, QueueTaskSummary, ServerMessage, ClientMessage, QueueSnapshot } from './streaming/websocket';

// Terminal
export { TerminalWebSocketServer } from './terminal/index';
export { TerminalSessionManager, toSessionInfo } from './terminal/index';
export type { TerminalSessionManagerOptions, IPty, TerminalSession, TerminalSessionInfo, TerminalClientMessage, TerminalServerMessage } from './terminal/index';
export { registerTerminalRoutes } from './terminal/terminal-routes';
export { createTerminalInfrastructure } from './infrastructure/terminal-infrastructure';
export { createLanguageServerInfrastructure } from './infrastructure/language-server-infrastructure';
export type { LanguageServerInfrastructure } from './infrastructure/language-server-infrastructure';
export type { TerminalInfrastructure } from './infrastructure/terminal-infrastructure';

// SSE
export { handleProcessStream } from './streaming/sse-handler';

// SPA
export { generateDashboardHtml } from './spa';
export type { DashboardOptions } from './spa';

// Global workspace
export { ensureGlobalWorkspace, GLOBAL_WORKSPACE_ID, GLOBAL_WORKSPACE_NAME } from './workspaces/global-workspace';

// Queue
export { CLITaskExecutor, createQueueExecutorBridge, defaultIsExclusive, DEFAULT_FOLLOW_UP_SUGGESTIONS } from './queue/queue-executor-bridge';
export type { QueueExecutorBridgeOptions, QueueExecutorBridge } from './queue/queue-executor-bridge';
// The configuration boundary into the queue. External composition roots build
// an adapter here rather than letting the queue read a config file itself.
export { createQueueRuntimeConfig, createFixedQueueRuntimeConfig, DEFAULT_QUEUE_RUNTIME_CONFIG, resolveDefaultTimeoutMs, resolveDefaultIdleTimeoutMs } from './queue/queue-runtime-config';
export type { QueueRuntimeConfig, QueueConfigSource, QueueSkillFoldersConfig, QueueRalphFinalCheckPolicy } from './queue/queue-runtime-config';
export { ExecutorRegistry } from './executors/executor-registry';
export type { ExecutorRegistryOptions } from './executors/executor-registry';
export { EMPTY_EXECUTOR_RUNTIME } from './executors/executor-runtime-contracts';
export type {
    ChatExecutorRuntime,
    CronInfraDeps,
    DreamRuntime,
    ExecutorRuntimeCapabilities,
    LifecycleRuntime,
    TriggerInfraDeps,
} from './executors/executor-runtime-contracts';
export type { ITaskExecutor } from './executors/executor-types';
export { MultiRepoQueueRouter } from './queue/multi-repo-queue-router';
export { SqliteQueuePersistence } from './queue/sqlite-queue-persistence';
export type { RestartPolicy } from './queue/sqlite-queue-persistence';
export { ImageBlobStore } from './queue/image-blob-store';

// Data management
export { DataWiper } from './storage/data-wiper';
export type { WipeOptions, WipeResult } from './storage/data-wiper';
export { exportAllData } from './storage/data-exporter';
export { importData } from './storage/data-importer';
export type { CoCExportPayload, ImportOptions } from './storage/export-import-types';
export { EXPORT_SCHEMA_VERSION, validateExportPayload } from './storage/export-import-types';

// Admin & tokens
export { registerAdminRoutes, getBuiltInPrompts } from './admin/admin-handler';
export type { AdminRouteOptions, BuiltInPrompt } from './admin/admin-handler';
export { generateImportToken, importTokenManager, resetImportToken, validateImportToken, TOKEN_EXPIRY_MS, TokenManager } from './admin/admin-handler';

// Scheduling
export { ScheduleYamlPersistence } from './schedule/schedule-yaml-persistence';
export { SqliteScheduleRunPersistence } from './schedule/sqlite-schedule-run-persistence';
export { ScheduleManager, validateCronExpression, nextCronTime, describeCron } from './schedule/schedule-manager';
export type { ScheduleEntry, ScheduleRunRecord, ScheduleStatus, ScheduleOnFailure, ScheduleChangeEvent } from './schedule/schedule-manager';

// Crons
export { CronStore, CronExecutor } from './cron';
export type { CronEntry, CronStatus, CronChangeEvent, CronEventEmit, CronExecutorDeps, CronOpsContext } from './cron';
export { createCronInfrastructure } from './infrastructure/cron-infrastructure';
export type { CronInfrastructure, CronInfrastructureOptions } from './infrastructure/cron-infrastructure';

// Tasks
export type { ChatPayload } from './tasks/task-types';
export { isChatPayload, hasTaskGenerationContext } from './tasks/task-types';
export { resolveTaskRoot, ensureTaskRoot, resolveAllTaskRoots } from './tasks/task-root-resolver';
export type { TaskRootInfo, TaskRootOptions } from './tasks/task-root-resolver';
export { createTaskCommentKind, TaskCommentsManager } from './tasks/comments/task-comments-handler';
export type { TaskComment, CommentAnchor } from './tasks/comments/task-comments-handler';
export { createDiffCommentKind, DiffCommentsManager } from './tasks/comments/diff-comments-handler';
export { createCommentOps } from './comments/comment-ops';

// Preferences
export { readPreferences, writePreferences, validatePreferences } from './preferences-handler';
export type { UserPreferences } from './preferences-handler';

// Prompts
export { discoverPromptFiles, readPromptFileContent } from './prompts/prompt-utils';
export type { PromptFileInfo } from './prompts/prompt-utils';

// Logging
export { captureEntry, clearLogBuffer } from './logging/server-log-capture';
// Shared logger wiring, reused by both `coc serve` and the desktop-forked
// server (which reaches it via `require('@plusplusoneplusplus/coc/server')`).
export { setupServerLogging } from './logging/setup-server-logging';
export type { SetupServerLoggingOptions } from './logging/setup-server-logging';

// Paths
export { getRepoDataPath } from './paths';

// Heap monitoring
export { HeapMonitor, getHeapSnapshot, registerHeapRoutes } from './admin/heap-monitor';
export type { HeapSnapshot, HeapMonitorConfig } from './admin/heap-monitor';

// ============================================================================
// @internal — Infrastructure used by createExecutionServer; avoid in new code
// ============================================================================

/** @internal */ export { OutputPruner } from './processes/output-pruner';
/** @internal */ export { StaleTaskDetector } from './processes/stale-task-detector';
/** @internal */ export type { StaleTaskDetectorOptions } from './processes/stale-task-detector';
/** @internal */ export { TaskWatcher } from './tasks/task-watcher';
/** @internal */ export type { TasksChangedCallback } from './tasks/task-watcher';
/** @internal */ export { NotesSearchService } from './notes/notes-search-service';
/** @internal */ export type { NotesSearchScope, NotesSearchServiceOptions } from './notes/notes-search-service';

// ============================================================================
// @internal — Route registration (called by registerAllRoutes only)
// ============================================================================

/** @internal */ export { registerApiRoutes } from './core/api-handler';
/** @internal */ export { registerFreshChatTerminalRoutes } from './processes/process-resume-handler';
/** @internal */ export { registerQueueRoutes } from './queue/queue-handler';
/** @internal */ export { registerTaskRoutes } from './tasks/tasks-handler';
/** @internal */ export { registerTaskGenerationRoutes } from './tasks/task-generation-handler';
/** @internal */ export { registerScheduleRoutes } from './schedule/schedule-handler';
/** @internal */ export { registerNotesGitAutoCommitRoutes } from './notes/git/notes-git-autocommit-handler';
/** @internal */ export { registerNotesRootsRoutes } from './notes/notes-roots-handler';

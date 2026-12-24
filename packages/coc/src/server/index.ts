import type { AddressInfo } from 'net';
import { createPairingPort, createPhoneGateCheck, createTunnelPhonePort, hasTunnelPhones, installTailnetGate, type PairingPort, type TunnelPhonePort } from './phone-gate';
import { createTailnetListener, type TailnetListener } from './tailnet-listener';
import { frontPhonePorts, openFrontPhonePorts } from './front-phone-ports';
import { takeFrontConfig } from './front';
import { takeOwnerSwitches } from './owner-switches';
import { createFrontEventHandler } from './front-events';
import { frontRegistrations } from './front-registrations';
import { installRequestBoundary } from './shared/request-boundary';
import { reconcileGeneratedPublications } from './canvas-extensions/generated-publication';
/**
 * Creates and manages an HTTP server for the `coc serve` command.
 */

import { isArtifactsFolderMissing } from '@plusplusoneplusplus/coc-native';
import { CanvasStore } from './canvas/canvas-store';
import { createCanvasUpdateNotifier } from './canvas/canvas-update-notifier';
import { createCanvasExtensionCallbacks } from './canvas-extensions/conversation-callbacks';
import { resolveOwnerCanvasExtensions } from './canvas-extensions/generated-packages';
import * as http from 'http';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import { FrontCanvasExtensions } from './canvas-extensions/front-canvas-extensions';
import { CanvasExtensionHostRegistry, type CanvasExtensionRegistryOptions } from './canvas-extensions/host-registry';
import { releaseOrchestratorWarmClients } from './executors/orchestrator-profile';
import { listCanvasMcpServers } from './canvas-extensions/mcp-server-list';
import { createCanvasExtensionOps } from './canvas-extensions/canvas-extension-ops';
import { handOverLogs } from './logging/front-logs';
import { getServerLogger } from './logging/server-logger';
import { startEventLoopWatchdog, trackRequest } from './logging/event-loop-watchdog';
import { installRequestPhases } from './logging/request-phases';
import { builtinRoutes, createRequestHandler } from './router';
import { createRpcWebSocketServer } from './rpc/rpc-websocket';
import { asarUnpackedPath, getOrCreateServerIdentity, internalChannel, serverWritesTurns, storeOwner, turnWrites } from '@plusplusoneplusplus/coc-native';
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
import { createDevTunnelRuntime, selectDevTunnelProfile } from '@plusplusoneplusplus/coc-native/devtunnel';
import type { ModelInfo } from '@plusplusoneplusplus/coc-shared';
import { deleteGeneratedCanvasRecords, listSessionWorkspaceOwners, loadCanvasExtensionInstances } from '@plusplusoneplusplus/coc-native';
import { warmWslDistroCache } from '@plusplusoneplusplus/coc-native';
import { getAccountsService } from './accounts/accounts-service';
import { registerGitNetworkCredentials } from './accounts/git-credentials';
import { keepGitRootsCurrent, startAgentGitCredentials } from './accounts/git-credential-helper';
import { disposeAdoTokenResolver, ProviderFactory, ProviderType, warmAdoAccessToken } from '@plusplusoneplusplus/coc-native';
import { CopilotSDKService, sdkServiceRegistry, SDK_PROVIDER_COPILOT, SDK_PROVIDER_CODEX, SDK_PROVIDER_CLAUDE, SDK_PROVIDER_FREEHAND, modelMetadataStore, registerCodexSDKService, setCodexBaseUrl, registerClaudeSDKService, setClaudeBaseUrl, registerFreehandSDKService } from '../agents';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { cleanupAllStalePasteFiles } from '@plusplusoneplusplus/coc-native';
import { createProcessWorkspaceResolver } from './processes/process-workspace-resolver';
import { MultiRepoQueueRouter } from './queue/multi-repo-queue-router';
import { createQueueInfrastructure } from './infrastructure/queue-infrastructure';
import { sweepOrphanedRunningProcesses, collectResumableFollowUpProcessIds } from './processes/finalize-orphaned-turn';
import { clearStaleBackgroundCommandStatus, watchBackgroundCommandStatus } from './processes/background-command-status';
import { backgroundCommandsTracker } from './streaming/background-tasks-registry';
import { ServerBrowser } from './server-browser/server-browser';
import { BrowserStreamServer } from './server-browser/browser-stream-server';
import { FrontServerBrowser } from './server-browser/front-server-browser';
import { ServerBrowserRuntime, serverBrowserChatKey } from './server-browser/server-browser-runtime';
import { classifyRestartIntent, clearRestartIntent, mergeRestartCandidates, recordRestartIntent, recordStartupRecovery } from '@plusplusoneplusplus/coc-native';
import { isSandboxWorkspaceId, readSandboxRecordByWorkspace } from './sandboxes/sandbox-service';
import { reenqueuePendingAskUserResumes } from './processes/resume-pending-ask-user-answers';
import { ensureGlobalWorkspace, GLOBAL_WORKSPACE_ID } from '@plusplusoneplusplus/coc-native';
import { ensureMyWorkWorkspace, seedMyWorkDefaultNotes } from '@plusplusoneplusplus/coc-native';
import { createScheduleInfrastructure } from './infrastructure/schedule-infrastructure';
import { BackgroundScheduler } from './schedule/background-scheduler';
import { createCronInfrastructure } from './infrastructure/cron-infrastructure';
import { createTurnPerformanceInfrastructure } from './infrastructure/turn-performance-infrastructure';
import { ConversationToolInventoryStore } from '@plusplusoneplusplus/coc-native';
import { createEnqueueWakeup } from './cron/enqueue-wakeup';
import { createTriggerInfrastructure } from './infrastructure/trigger-infrastructure';
import { wakeOwnerOnPrSettled } from './triggers/pr-settled-wake';
import { createCiChecksFetcher, createCiRepoScope } from './triggers/ci-checks-fetcher';
import { createCiInfraRerunner, createCiLogFetcher } from './triggers/ci-log-fetcher';
import { createMcpOauthInfrastructure } from './mcp-oauth';
import type { CronInfrastructure } from './infrastructure/cron-infrastructure';
import type { TriggerInfrastructure } from './infrastructure/trigger-infrastructure';
import { createCleanupInfrastructure } from './infrastructure/cleanup-infrastructure';
import { createWebSocketInfrastructure } from './infrastructure/websocket-infrastructure';
import { createWatcherInfrastructure } from './infrastructure/watcher-infrastructure';
import { acquireNativeWatchService, type NativeWatchServiceLike } from './shared/native-watch-service';
import { ExplorerWatcher } from './repos/explorer-watcher';
import { createTerminalInfrastructure } from './infrastructure/terminal-infrastructure';
import { createLanguageServerInfrastructure, type LanguageServerInfrastructure } from './infrastructure/language-server-infrastructure';
import { HeapMonitor } from './admin/heap-monitor';
import { coerceChatStyle, setChatStylePromptOverridesProvider } from './executors/chat-style-prompt';
import { buildRuntimeFeatures } from './config/runtime-config-handler';
import { openRuntimeConfig } from '../config/front-runtime-config';
import { createQueueRuntimeConfig } from './queue/queue-runtime-config';
import { registerPluginUpdateJob } from './plugins';
import { autoUpdateBundledSkills, autoInstallDefaultSkills, autoInstallMyWorkSkills, DEFAULT_SKILLS_SETTINGS } from '@plusplusoneplusplus/coc-native';
import { getBundledSkillsPath, getMyWorkSkillsPath } from '@plusplusoneplusplus/forge';
import { createCLIAIInvoker } from '../ai-invoker';
import { shortenHostname } from '@plusplusoneplusplus/coc-native';
import { createRpcHandler } from './rpc/rpc-handler';
import { TeamsChannelsRuntime } from './messaging/teams-channels-runtime';
import { FrontTeamsChats } from './messaging/front-teams-chats';
import { FrontTeamsConnection } from './messaging/front-teams-connection';
import { FrontWhatsApp } from './messaging/front-whatsapp';
import { TeamsChatsRuntime } from './messaging/teams-chats-runtime';
import { AccountChatsRuntime } from './messaging/account-chats-runtime';
import { FrontAccountChats } from './messaging/front-account-chats';
import { slackNetwork, telegramNetwork } from './messaging/chat-networks';
import { readCocVersion } from './core/build-metadata';
import { createFrontLanguageServers } from './language-servers/front-language-servers';
import { FrontPageSockets } from './streaming/front-page-sockets';
import { createFrontSockets } from './shared/front-sockets';
import { registerRpcServices, type RpcServerContext } from './rpc/register-services';
import type { ServerServiceDeps } from './rpc/server-service';
import { servedMethods } from '@plusplusoneplusplus/coc-api';
import { ServerChangeFeed, signalServerMessage } from './rpc/change-feed';
import { FrontPeerChannel } from './peers/front-peer-channel';
import { PeerChannel } from './peers/peer-channel';
import { startPeerLinks } from './peers/peer-links';
import { peerRpcRunner, registerPeerRpc } from './peers/peer-rpc';
import { signalSandboxOrigins, startSandboxChangeSignals } from './peers/sandbox-changes';
import { createNotesFileOps } from './notes/notes-file-ops';
import { gitInfoCache } from './git/git-info-cache';
import { createNotesAutoCommits, type NotesAutoCommits } from './notes/git/notes-git-timer-manager';
import { DevTunnelConnector } from './servers/devtunnel-connector';
import { FrontRemoteServers } from './servers/front-remote-servers';
import type { RemoteServerTopologyAction } from './servers/remote-servers';
import { SshConnector } from './servers/ssh-connector';
import { RemoteServerStore } from './servers/remote-server-store';
import { installRemoteProxy } from './servers/remote-proxy';
import { FrontSyncEngine, SyncEngine, type NotesMirrorEngine } from './sync/sync-engine';
import { DEFAULT_SYNC_INTERVAL_MINUTES } from './sync/sync-constants';
import { createMcpRequestHandler, createLoopbackChatToolsClient, createRemoteChatToolsSource } from './mcp/mcp-routes';
import { NotesSearchService } from './notes/notes-search-service';
import { onRepoPreferencesChanged, readGlobalPreferences } from './preferences-handler';
import { createDecisionService } from './decisions/decision-service';
import { createKustoClientRuntime } from './kusto/kusto-client-runtime';
import { getDefaultSkillsToInstall } from './skills/default-skill-selection';
import { BrowserNavigationApprovals } from './llm-tools/browser-navigation-approval';
import { ChatPadStore } from '@plusplusoneplusplus/coc-native';
import { PageCommentStore } from './comments/page-comments';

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
    notesGitTimerManager: NotesAutoCommits;
    bridge: MultiRepoQueueRouter;
    queuePersistence: { dispose(): void };
    queueLink?: { close(): Promise<void> };
    wsServer: ProcessWebSocketServer;
    terminalWsServer?: { closeAll(): void };
    serverBrowser?: { stop(): Promise<void> };
    browserStream?: { closeAll(): void };
    rpcWsServer?: { close(): void };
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
    /** Startup skill installs still running; settled before close returns. */
    skillInstalls?: Promise<unknown>[];
    mcpOauthDispose?: () => void;
    teamsMessagingManager?: { disconnect(): Promise<void>; disconnectForShutdown?(): Promise<void>; dispose?(): void };
    teamsIc3OwnCommands?: { dispose(): Promise<void> };
    teamsReactions?: { dispose(): Promise<void> };
    teamsChats?: { dispose(): void };
    teamsChannels?: { dispose(): void };
    accountChats?: { dispose(): void }[];
    whatsappMessagingManager?: { disconnect(): Promise<void>; disconnectForShutdown?(): Promise<void>; dispose(): void };
    syncEngines?: Map<string, NotesMirrorEngine>;
    autoPullManager?: { dispose(): void };
    activeWorkspaceBackgroundRefresher?: { dispose(): void };
    dreamIdleScheduler?: { dispose(): void };
    repoTreeService?: { dispose(): void };
    explorerWatcher?: { dispose(): void };
    agentProvidersQuotaCache?: { dispose(): void };
    quotaPauseWatcher?: { dispose(): void };
    activeSockets: Set<import('net').Socket>;
    stopPeerTraffic: () => void;
    closePeerChannel: () => Promise<void>;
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
        deps.teamsChannels?.dispose();
        deps.accountChats?.forEach(chats => chats.dispose());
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
        await Promise.allSettled(deps.skillInstalls ?? []);
        deps.mcpOauthDispose?.();
        await (deps.teamsMessagingManager?.disconnectForShutdown?.() ?? deps.teamsMessagingManager?.disconnect());
        deps.teamsMessagingManager?.dispose?.();
        await (deps.whatsappMessagingManager?.disconnectForShutdown?.() ?? deps.whatsappMessagingManager?.disconnect());
        deps.whatsappMessagingManager?.dispose();
        deps.syncEngines?.forEach(e => e.stop());
        deps.autoPullManager?.dispose();
        deps.activeWorkspaceBackgroundRefresher?.dispose();
        deps.dreamIdleScheduler?.dispose();
        deps.repoTreeService?.dispose();
        deps.explorerWatcher?.dispose();
        deps.agentProvidersQuotaCache?.dispose();
        deps.quotaPauseWatcher?.dispose();
        gitInfoCache.dispose();
        deps.notesGitTimerManager.dispose();

        let drainOutcome: 'completed' | 'timeout' | undefined;
        if (closeOptions?.drain) {
            const result = await bridge.drainAll(closeOptions.drainTimeoutMs);
            drainOutcome = result.outcome;
        }

        queuePersistence.dispose();
        await deps.queueLink?.close();
        if (!closeOptions?.drain) {
            bridge.dispose();
        }
        deps.kustoDispose?.();
        deps.adoDispose?.();

        deps.terminalSessionManager?.destroyAll();
        deps.browserStream?.closeAll();
        await deps.serverBrowser?.stop();
        deps.terminalWsServer?.closeAll();
        deps.rpcWsServer?.close();
        await deps.languageServerInfra?.dispose();
        deps.remoteServerConnector.dispose();
        deps.remoteServerSshConnector.dispose();
        wsServer.closeAll();
        deps.stopPeerTraffic();
        for (const socket of activeSockets) {
            socket.destroy();
        }
        activeSockets.clear();
        try {
            await new Promise<void>((resolve, reject) => {
                server.close((err) => {
                    if (err) { reject(err); } else { resolve(); }
                });
            });
        } finally {
            await deps.closePeerChannel();
        }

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
    // Behind the Rust front (front.ts) clients, phones and tunnels reach this
    // server at the front's address, not at the loopback port it listens on.
    const front = takeFrontConfig();
    // Agents, terminals and sandboxes started from here must not inherit them.
    takeOwnerSwitches();
    if (storeOwner('logs') === 'server') {handOverLogs();}
    const publicHost = front?.host ?? host;
    const dataDir = options.dataDir ?? path.join(os.homedir(), '.coc');
    const devTunnelProfile = selectDevTunnelProfile({ profile: options.devTunnelProfile });
    // Reject invalid capabilities before opening stores, migrating state or listening.
    createDevTunnelRuntime({ profile: devTunnelProfile, dataDir, getPort: () => port });
    const store = options.store ?? new SqliteProcessStore({ dbPath: ':memory:' });
    // coc-server runs and writes these providers' turns: their rows and live events are its.
    if (store instanceof SqliteProcessStore && (['claude', 'codex', 'copilot'] as const).some(provider => serverWritesTurns(provider))) store.writeTurnsWith(turnWrites());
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

    const runtimeConfigService = await openRuntimeConfig({ configPath: options.configPath, fileConfig: options.fileConfig });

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
    let languageServerInfra: ReturnType<typeof createFrontLanguageServers> | LanguageServerInfrastructure | undefined;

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
    const useServerBrowser = () => runtimeConfigService.config.browserControl.serverBrowserEnabled === true;
    const serverBrowserEnabled = () => useServerBrowser() && wsServer.browserControl.getEnabled();
    const shareSignInEnabled = () => runtimeConfigService.config.browserControl.shareSignInEnabled === true;
    const appPreviewEnabled = () => useServerBrowser() && runtimeConfigService.config.browserControl.appPreviewEnabled === true;
    const serverBrowser = storeOwner('server_browser') === 'server'
        ? new FrontServerBrowser(() => ({ enabled: serverBrowserEnabled(), sharing: shareSignInEnabled(), apps: appPreviewEnabled() }))
        : new ServerBrowser();
    let getBrowserRuntime: (() => import('@plusplusoneplusplus/coc-shared/coc').BrowserControlRuntime | undefined) | undefined;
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
    setCodexBaseUrl(resolvedConfig.codex.baseUrl);
    runtimeConfigService.onChange(({ config }) => setCodexBaseUrl(config.codex.baseUrl));

    // Register the Claude provider unconditionally so the /api/agent-providers
    // endpoint and per-chat routing can check availability regardless of whether
    // claude.enabled was set at startup. Live config gates actual usage.
    registerClaudeSDKService({ cocHome: dataDir });
    setClaudeBaseUrl(resolvedConfig.claude.baseUrl);
    runtimeConfigService.onChange(({ config }) => setClaudeBaseUrl(config.claude.baseUrl));

    // Register the Freehand ACP provider unconditionally; spawning `freehand acp`
    // happens per turn, and live config gates actual usage.
    registerFreehandSDKService();

    const requestedProvider = resolvedConfig.defaultProvider === 'codex' ? 'codex'
        : resolvedConfig.defaultProvider === 'claude' ? 'claude'
        : resolvedConfig.defaultProvider === 'freehand' ? 'freehand'
        : 'copilot';
    const effectiveProvider = requestedProvider === 'codex' && sdkServiceRegistry.has(SDK_PROVIDER_CODEX)
        ? 'codex'
        : requestedProvider === 'claude' && sdkServiceRegistry.has(SDK_PROVIDER_CLAUDE)
            ? 'claude'
            : requestedProvider === 'freehand' && sdkServiceRegistry.has(SDK_PROVIDER_FREEHAND)
                ? 'freehand'
                : 'copilot';
    if (requestedProvider === 'codex' && effectiveProvider !== 'codex') {
        process.stderr.write('[ExecutionServer] defaultProvider=codex requested, but Codex provider is not registered; falling back to Copilot\n');
    }
    if (requestedProvider === 'claude' && effectiveProvider !== 'claude') {
        process.stderr.write('[ExecutionServer] defaultProvider=claude requested, but Claude provider is not registered; falling back to Copilot\n');
    }
    const resolvedAiService = options.aiService ?? sdkServiceRegistry.getOrThrow(
        effectiveProvider === 'codex' ? SDK_PROVIDER_CODEX
            : effectiveProvider === 'claude' ? SDK_PROVIDER_CLAUDE
            : effectiveProvider === 'freehand' ? SDK_PROVIDER_FREEHAND
            : SDK_PROVIDER_COPILOT,
    );

    // Per-chat provider resolver: checks runtime enablement, then looks up the
    // SDK service. Returns the Copilot service unconditionally; blocks Codex/Claude
    // when their respective enabled flag is false in the live admin config.
    const resolveAiServiceForProvider = (provider: import('./tasks/task-types').ChatProvider): import('../agents').ISDKService => {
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
                throw new Error('Claude SDK service is not available. Install Claude in Settings > AI providers and restart the server.');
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
    for (const workspace of await store.getWorkspaces()) {
        try {
            extensionCanvasStore.listCanvases(workspace.id);
        } catch (error) {
            // The project's settings show it, and offer to try again.
            if (!isArtifactsFolderMissing(error)) {throw error;}
            getServerLogger().warn({ err: error, workspaceId: workspace.id }, 'Artifacts folder is missing');
        }
    }
    const canvasNotifier = createCanvasUpdateNotifier({ processStore: store, getWsServer: () => wsServer });
    const canvasExtensionDeps = {
        getOwnerScriptRunner: () => bridge.runOwnerScript,
        listMcpServers: owner => listCanvasMcpServers({ store, dataDir, workspaceId: owner.workspaceId }),
        config: () => runtimeConfigService.config, store, dataDir,
        log: message => getServerLogger().warn(message),
        send: (...args) => canvasExtensionCallbacks.send(...args),
        ephemeralQuery: (...args) => canvasExtensionCallbacks.ephemeralQuery(...args),
    } satisfies Partial<CanvasExtensionRegistryOptions>;
    const frontCanvasExtensions = storeOwner('canvas_extensions') === 'server'
        ? new FrontCanvasExtensions({ ...canvasExtensionDeps, canvasStore: extensionCanvasStore, notifier: canvasNotifier }) : undefined;
    const canvasExtensionHosts = frontCanvasExtensions ?? new CanvasExtensionHostRegistry({
        ...canvasExtensionDeps,
        deleteGeneratedRecords: owner => { deleteGeneratedCanvasRecords(extensionCanvasStore, owner); },
        loadInstances: (owner, key) => loadCanvasExtensionInstances(extensionCanvasStore, owner, key),
        listExtensions: owner => resolveOwnerCanvasExtensions({ ...owner, dataDir, store, config: runtimeConfigService.config }),
    });
    const unsubscribeCanvasExtensionsConfig = runtimeConfigService.onChange(() => {
        void canvasExtensionHosts.syncConfig().catch(error => getServerLogger().warn({ error }, 'Canvas extension cleanup failed'));
    });
    const canvasExtensionRuntime = {
        config: () => runtimeConfigService.config,
        hosts: canvasExtensionHosts,
        canvasStore: extensionCanvasStore,
        notifier: canvasNotifier,
    };

    // Reconcile durable owners before exposing routes; never start extension code during recovery.
    if (canvasExtensionHosts instanceof FrontCanvasExtensions) {await canvasExtensionHosts.start();}
    else for (const owner of await listSessionWorkspaceOwners(dataDir)) {
        const conversation = await store.getProcess(owner.processId, owner.workspaceId);
        if (!conversation || conversation.metadata?.workspaceId !== owner.workspaceId) {
            await canvasExtensionHosts.stopConversation(owner, true);
        } else {
            try { reconcileGeneratedPublications({ ...canvasExtensionRuntime, hosts: canvasExtensionHosts, ...owner, dataDir, processStore: store }); }
            catch (error) { getServerLogger().warn({ error, ...owner }, 'Generated canvas recovery failed; retained for retry'); }
        }
    }

    const { registry, bridge, queuePersistence, queueLink, queueFacade, activateQueueProcessing } = createQueueInfrastructure(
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
            manager: triggerInfra.triggerManager, createTrigger: triggerInfra.createTrigger, frontWatches: triggerInfra.frontWatches,
            autoRepairProjectThreads: () => runtimeConfigService.config.pullRequests?.autoRepairProjectThreads !== false,
        } : undefined,
        // Late-bound enqueue capability for the `send_message` tool;
        // bound at the route layer below, read here once routes register.
        () => enqueueChatCapability,
        // Late-bound follow-up delivery capability for the post mode of
        // `send_message`; bound at the route layer below.
        () => sendMessageCapability,
        // Runtime provider/tier helpers for `send_message`.
        () => sendToConversationRuntime,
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

    // Commands chats left running after their turns are tracked in memory, so
    // after a restart none is: drop their status lines, then keep the lines in
    // step as tracked commands exit (checked every few seconds).
    try {
        const cleared = await clearStaleBackgroundCommandStatus(store);
        if (cleared > 0) {
            process.stderr.write(`[ExecutionServer] Startup recovery: cleared ${cleared} stale background-command status line(s)\n`);
        }
    } catch {
        // Non-fatal.
    }
    if (storeOwner('running_work') === 'server') {backgroundCommandsTracker.handOver(internalChannel());}
    else {watchBackgroundCommandStatus(store);}
    backgroundScheduler.register({
        id: 'background-commands:sweep',
        when: { every: 5_000 },
        enabled: () => storeOwner('running_work') === 'node' && backgroundCommandsTracker.total() > 0,
        run: () => backgroundCommandsTracker.sweep(),
    });

    // Runs the last shutdown recorded as in flight: a turn its SIGTERM failed
    // before the server exited is a restart interruption, not a provider
    // failure. They join the sweep's chats for restart resume. The sweep's
    // chats are saved into the intent first, so a crash or restart before the
    // resumes are scheduled finds them again; the intent is cleared once they
    // are scheduled.
    let restartIntentId: string | undefined;
    try {
        const intent = recordStartupRecovery(dataDir, restartInterruptedProcessIds);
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
            restartInterruptedProcessIds = mergeRestartCandidates(restartInterruptedProcessIds, interrupted);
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
        ciRepoScope: createCiRepoScope({ dataDir, store }),
        ciLogFetcher: createCiLogFetcher({ dataDir }),
        ciInfraRerunner: createCiInfraRerunner({ dataDir }),
        // A thread waiting on its PR (a pending wake-up) continues as soon as it merges.
        onPrSettled: (trigger, settled) => {
            if (cronInfra) wakeOwnerOnPrSettled({ store: cronInfra.wakeupStore, executor: cronInfra.wakeupExecutor }, trigger.action.processId, settled);
        },
    });

    // Cleanup infra is created after the store is ready
    let cleanupInfra: ReturnType<typeof createCleanupInfrastructure>;

    const heapMonitor = new HeapMonitor(resolvedConfig.monitoring.heapCheck);
    heapMonitor.start(backgroundScheduler);
    registerPluginUpdateJob(backgroundScheduler, dataDir, () => runtimeConfigService.config.plugins?.enabled === true);

    // Startup skill installs run on the native thread pool; close() waits for
    // them so nothing is still copying into the data dir after the server stops.
    const skillInstalls: Promise<unknown>[] = [];

    // Auto-update stale globally-installed bundled skills (non-blocking on errors)
    if (resolvedConfig.skills.autoUpdate) {
        const globalSkillsDir = path.join(dataDir, 'skills');
        skillInstalls.push(autoUpdateBundledSkills(getBundledSkillsPath(), globalSkillsDir).then(result => {
            if (result.updated.length > 0) {
                for (const u of result.updated) {
                    process.stderr.write(`[skills] Auto-updated "${u.name}" ${u.previousVersion} → ${u.newVersion}\n`);
                }
            }
            for (const e of result.errors) {
                process.stderr.write(`[skills] Failed to update "${e.name}": ${e.error}\n`);
            }
        }).catch(() => { /* best-effort — never block startup */ }));
    }

    // Auto-install default bundled skills into the global skills dir (non-blocking on errors).
    // Feature-backed skills are installed only when their underlying tools are available.
    const defaultSkillsToInstall = getDefaultSkillsToInstall(
        resolvedConfig.skills.defaultSkills,
        { cronEnabled },
    );
    if (defaultSkillsToInstall.length > 0) {
        const globalSkillsDir = path.join(dataDir, 'skills');
        skillInstalls.push(autoInstallDefaultSkills(getBundledSkillsPath(), globalSkillsDir, defaultSkillsToInstall).then(result => {
            for (const name of result.installed) {
                process.stderr.write(`[skills] Auto-installed default skill "${name}"\n`);
            }
            for (const e of result.errors) {
                process.stderr.write(`[skills] Failed to install default skill "${e.name}": ${e.error}\n`);
            }
        }).catch(() => { /* best-effort — never block startup */ }));
    }

    // Mirror installed bundled skills to each enabled provider that loads skills from its own
    // folder (Codex: ~/.codex/skills, Claude: ~/.claude/commands as slash commands). Once at
    // startup, best-effort: never blocks or fails startup.
    import('./skills/skill-mirror').then(async ({ CODEX_SKILL_MIRROR, CLAUDE_SKILL_MIRROR, syncInstalledSkills }) => {
        const globalSkillsDir = path.join(dataDir, 'skills');
        const targets = [
            ...(resolvedConfig.codex?.enabled ? [CODEX_SKILL_MIRROR] : []),
            ...(resolvedConfig.claude?.enabled ? [CLAUDE_SKILL_MIRROR] : []),
        ];
        for (const target of targets) {
            const result = await syncInstalledSkills(target, globalSkillsDir);
            if (result.synced.length > 0) {
                process.stderr.write(`[skills] Synced ${result.synced.length} skill(s) to ${target.label}\n`);
            }
            for (const e of result.errors) {
                process.stderr.write(`[skills] Failed to sync "${e.name}" to ${target.label}: ${e.error}\n`);
            }
        }
    }).catch(() => { /* best-effort — never block startup */ });

    const globalWorkspace = await ensureGlobalWorkspace(dataDir, store);
    bridge.registerRepoId(globalWorkspace.id, globalWorkspace.rootPath);

    const myWorkWorkspace = await ensureMyWorkWorkspace(
        dataDir,
        store,
        runtimeConfigService.config.myWork?.enabled ?? false,
    );
    const myWorkSkillsDir = path.join(myWorkWorkspace.rootPath, DEFAULT_SKILLS_SETTINGS.installPath);
    skillInstalls.push(autoInstallMyWorkSkills(getMyWorkSkillsPath(), myWorkSkillsDir).then(result => {
        for (const name of result.installed) {
            process.stderr.write(`[skills] Auto-installed My Work skill "${name}"\n`);
        }
        for (const e of result.errors) {
            process.stderr.write(`[skills] Failed to install My Work skill "${e.name}": ${e.error}\n`);
        }
    }).catch(() => { /* best-effort — never block startup */ }));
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
    // Tokens saved by an older version sit in a file; move them to the system's
    // secret store where there is one. Those it refuses keep working from the file.
    void (async () => getAccountsService(dataDir).store.tokens.moveToOsStore())().catch(error =>
        getServerLogger().warn({ error }, 'Could not move GitHub tokens to the system secret store'));
    // fetch/pull/push run by CoC send the connected account for the repo.
    const disposeGitNetworkCredentials = registerGitNetworkCredentials(dataDir, store);
    // Agents' own git commands ask `coc git-credential` for the same account.
    const disposeAgentGitCredentials = await startAgentGitCredentials(dataDir, store,
        err => getServerLogger().warn({ err }, 'Could not set up the Git credential helper'));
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
    cleanupInfra = createCleanupInfrastructure(store, dataDir, queueFacade, backgroundScheduler, bridge);
    const { outputPruner, staleDetector } = cleanupInfra;
    const notesGitTimerManager = createNotesAutoCommits();
    const onRemoteServerChanged = (serverId: string, action: RemoteServerTopologyAction) => wsServer?.broadcastProcessEvent({
        type: 'server-topology-changed', serverId, action, timestamp: Date.now(),
    });
    const frontRemoteServers = storeOwner('remote_servers') === 'server' ? new FrontRemoteServers() : undefined;
    await frontRemoteServers?.open();
    // While `coc-server` owns the remote servers, the connectors here connect nothing.
    const remoteServerStore = frontRemoteServers ? undefined : new RemoteServerStore(store.getDatabase());
    const remoteServerConnector = new DevTunnelConnector();
    const remoteServerSshConnector = new SshConnector({
        onIdentityObserved: (server, identity) => remoteServerStore?.rememberSshIdentity(server, identity),
        onStateChanged: serverId => onRemoteServerChanged(serverId, 'connection'),
    });

    // Sync engines — one per virtual workspace, only active when gitRemote is configured.
    const notesSyncInFront = storeOwner('notes_sync') === 'server';
    const syncEngines = new Map<string, NotesMirrorEngine>();
    for (const workspaceId of ['my_work']) {
        syncEngines.set(workspaceId, notesSyncInFront ? new FrontSyncEngine(workspaceId) : new SyncEngine({
            dataDir,
            workspaceId,
            aiInvoker,
        }));
    }

    let localBaseUrl = formatLocalBaseUrl(host, port);
    const routes: Route[] = [];
    // Change signals for the watch streams and the EventService `changes` target.
    const changeFeed = new ServerChangeFeed();
    const stopGitRoots = keepGitRootsCurrent(dataDir, store, changeFeed,
        err => getServerLogger().warn({ err }, 'Could not write the repo folders for the Git credential helper'));
    // Typed events to and from other CoC servers (rust: peer_channel). Opened
    // after the startup capability checks so a failed start never leaves
    // peer-channel.db open (Windows then can't remove the data folder).
    // With COC_STORE_OWNER_PEER_CHANNEL=server, coc-server keeps it and runs PeerService.
    const frontPeerChannel = storeOwner('peer_channel') === 'server' ? new FrontPeerChannel(serverIdentity, dataDir) : undefined;
    await frontPeerChannel?.open();
    const peerChannel = frontPeerChannel ?? new PeerChannel(serverIdentity, dataDir);
    const { teamsMessagingManager, whatsappMessagingManager, autoPullManager, agentProvidersQuotaCache, quotaPauseWatcher, activeWorkspaceBackgroundRefresher, dreamIdleScheduler, dreamsFront, repoTreeService, startupReady, teamsIc3OwnCommands, teamsReactions, canvasMutations, handOffs, mcpConfig, projectUpkeep, remoteServerRuntime, rpc: rpcDeps, sandboxOrigins } = registerAllRoutes(routes, {
        store, bridge, queueFacade, scheduleManager, repoEventPoller, backgroundScheduler, changeFeed, peerChannel,
        notesGitTimerManager,
        dataDir, configPath: options.configPath,
        globalWorkspaceRootPath: globalWorkspace.rootPath,
        resolvedAiService, getWsServer: () => wsServer,
        decisionService,
        queuePersistence,
        queueStored: queueLink && (() => queueLink.stored()),
        getTerminalSessionManager: () => terminalInfra?.terminalSessionManager,
        resolvedConfig,
        runtimeConfigService,
        canvasExtensionRuntime,
        remoteServerStore,
        frontRemoteServers,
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
            status: (wakeupId) => cronInfra!.wakeupStore.getById(wakeupId)?.status,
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
        syncEngines,
        getTurnPerformanceStore: () => turnPerformanceInfra?.turnPerformanceStore,
        toolInventoryStore,
        setEnqueueChat: (fn) => { enqueueChatCapability = fn; },
        setSendMessage: (fn) => { sendMessageCapability = fn; },
        setBrowserControl: (getRuntime, state) => {
            getBrowserRuntime = () => {
                const desktop = getRuntime();
                return desktop && new ServerBrowserRuntime(desktop, serverBrowser, useServerBrowser, appPreviewEnabled);
            };
            browserState = state;
        },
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
                bindAddress: publicHost,
                language: readGlobalPreferences(dataDir).language,
            });
        },
        store, spaETag: () => getBundleETag(`${runtimeConfigService.revision}:${readGlobalPreferences(dataDir).language}`),
        staticDir: DASHBOARD_DIST_DIR,
        getIconSvg: () => generateIconSvg(rawHostname),
    });
    const handleMcp = createMcpRequestHandler({
        isEnabled: () => options.mcp === true || runtimeConfigService.config.features.mcpServer !== false,
        getClient: createLoopbackChatToolsClient(() => localBaseUrl),
        getRemotes: createRemoteChatToolsSource(remoteServerRuntime),
        listServers: sendToConversationRuntime?.listServers ? () => sendToConversationRuntime!.listServers!() : undefined,
        updateServer: sendToConversationRuntime?.updateServer
            ? (server, action) => sendToConversationRuntime!.updateServer!(server, action) : undefined,
        manageSandbox: sendToConversationRuntime?.manageSandbox ? args => sendToConversationRuntime!.manageSandbox!(args) : undefined,
        startSandboxThread: sendToConversationRuntime?.startSandboxThread
            ? request => sendToConversationRuntime!.startSandboxThread!(request) : undefined,
        startProjectThread: sendToConversationRuntime?.projectThreads
            ? request => sendToConversationRuntime!.projectThreads!.start({ ...request, mode: request.mode === 'ask' ? 'ask' : 'autopilot' }) : undefined,
    });
    const teamsMessagesEnabled = () => runtimeConfigService.config.features?.teamsMessages !== false;
    const teamsChats = new (storeOwner('teams_chats') === 'server' ? FrontTeamsChats : TeamsChatsRuntime)(
        { teams: teamsMessagingManager, dataDir, enabled: teamsMessagesEnabled() });
    const frontTeamsChats = teamsChats instanceof FrontTeamsChats ? teamsChats : undefined;
    runtimeConfigService.onChange(() => teamsChats.setEnabled(teamsMessagesEnabled()));
    const teamsChannels = frontTeamsChats ? undefined : new TeamsChannelsRuntime({
        credential: () => teamsMessagingManager.getMessagingCredential(),
        enabled: teamsMessagesEnabled,
    });
    const accountChats = storeOwner('account_chats') === 'server'
        ? new FrontAccountChats({ dataDir, slackApiUrl: options.slackApiUrl, telegramMockAddress: options.telegramMockAddress })
        : [slackNetwork(options.slackApiUrl), telegramNetwork(options.telegramMockAddress)].map(network => new AccountChatsRuntime({ dataDir, network }));
    const frontAccountChats = accountChats instanceof FrontAccountChats ? accountChats : undefined;
    const notesFileOps = createNotesFileOps({ store, dataDir, searchService: notesSearchService });
    let tailnet: TailnetListener | undefined;
    let pairingPort: PairingPort | undefined;
    let tunnelPhonePort: TunnelPhonePort | undefined;
    const useDedicatedPhonePort = resolvedConfig.serve.devTunnelPhonePortEnabled !== false;
    const phonePorts = storeOwner('phone_ports') === 'server' ? frontPhonePorts() : undefined;
    runtimeConfigService.onChange(() => changeFeed.notify('config'));
    // Open file explorers watch their repo through the EventService `files` target.
    const explorerWatcher = new ExplorerWatcher(workspaceId => repoTreeService.resolveRepoRoot(workspaceId), undefined, watchService);
    const getServerName = () => runtimeConfigService.config.serve?.serverName || shortenHostname(rawHostname);
    const devices: RpcServerContext['devices'] = {
        profile: devTunnelProfile,
        getPort: () => front?.port ?? (Number(new URL(localBaseUrl).port) || port),
        getServer: () => ({ name: runtimeConfigService.config.serve?.serverName || shortenHostname(rawHostname), identity: serverIdentity }),
        scheduler: backgroundScheduler,
        tailnet: phonePorts?.tailnet ?? { ensureListening: () => tailnet ? tailnet.ensureListening() : Promise.reject(new Error('the server is still starting')) },
        pairingPort: phonePorts?.pairingPort ?? {
            ensure: () => pairingPort ? pairingPort.ensure() : Promise.reject(new Error('the server is still starting')),
            close: () => pairingPort?.close() ?? Promise.resolve(),
        },
        tunnelPhonePort: useDedicatedPhonePort ? phonePorts?.tunnelPhonePort ?? {
            ensure: () => tunnelPhonePort ? tunnelPhonePort.ensure() : Promise.reject(new Error('the server is still starting')),
        } : undefined,
    };
    const serverDeps: ServerServiceDeps = {
        getName: getServerName,
        version: readCocVersion(),
        identity: serverIdentity,
        startedAt: new Date(),
        usageLimitAutoRetry: () => runtimeConfigService.config.chat?.usageLimitAutoRetry ?? true,
        configFilePath: () => runtimeConfigService.configPath,
        dashboardBuild: getDashboardBuildId,
        chatCount: () => store.getProcessCount(),
        runtime: () => ({ features: buildRuntimeFeatures(runtimeConfigService.config), revision: runtimeConfigService.revision }),
        bindAddress: publicHost,
        dataDir,
        stats: rpcDeps.stats,
        terminals: rpcDeps.terminals,
        voice: rpcDeps.voice,
        admin: rpcDeps.admin,
    };
    const canvasExtensions = createCanvasExtensionOps({ dataDir, processStore: store, runtime: canvasExtensionRuntime });
    let rpcMethods: () => string[] = () => [];
    const rpcContext: RpcServerContext = {
        dataDir,
        changes: changeFeed,
        files: explorerWatcher,
        peers: peerChannel,
        store,
        server: serverDeps,
        devices,
        canvases: canvasMutations,
        canvasExtensions,
        notes: notesFileOps,
        scheduleManager,
        teamsChats,
        teamsChannels,
        accountChats,
        getWsServer: () => wsServer,
        notesGitTimerManager,
        autoPullManager,
        runtimeConfig: runtimeConfigService,
        deps: rpcDeps,
    };
    const handleRpc = createRpcHandler(router => {
        rpcMethods = () => servedMethods(router);
        registerRpcServices(router, rpcContext);
    }, undefined, queueLink && (() => queueLink.stored()));
    const handleFrontEvent = createFrontEventHandler(frontRegistrations({
        admin: rpcDeps.admin, dataDir, store, scheduleManager, repoTreeService,
        getWsServer: () => wsServer,
        bridge,
        comments: { queues: bridge, sendMessage: rpcDeps.chatMessages.sendMessage },
        agentProviders: rpcDeps.providers,
        completionAi: resolvedAiService,
        projects: { ...rpcDeps.projects, changes: changeFeed },
        dreams: dreamsFront,
        projectUpkeep: projectUpkeep.front,
        projectReplies: handOffs.front,
        messaging: rpcDeps.messagingFront,
        workspaceDirectory: rpcDeps.workspaceDirectory,
        compactFromMessaging: rpcDeps.compactFromMessaging,
        chatActs: rpcDeps,
        chatMessages: rpcDeps.chatMessages,
        sandboxes: rpcDeps.sandboxes,
        machineName: getServerName,
        serverInfo: { server: serverDeps, methods: () => rpcMethods() },
        canvases: canvasMutations,
        canvasExtensions,
        defaultAgent: rpcDeps.defaultAgent,
        mcpConfig,
        mcpSignIns: rpcDeps.extensions.mcpAuthOps?.context,
        settings: { ...rpcDeps.preferences, runtimeConfig: runtimeConfigService },
        accountChats: frontAccountChats,
        teamsChats: frontTeamsChats,
        teamsConnection: teamsMessagingManager instanceof FrontTeamsConnection ? teamsMessagingManager : undefined,
        messagingConnections: rpcDeps.messagingConnections,
        whatsapp: whatsappMessagingManager instanceof FrontWhatsApp ? whatsappMessagingManager : undefined,
        queueLink,
        ralphSessions: rpcDeps.ralphSessions,
        queueConfig,
        chatTimers: cronInfra?.frontTimers,
        prWatches: triggerInfra?.frontWatches,
        frontCanvasExtensions,
        serverBrowser: serverBrowser instanceof FrontServerBrowser ? serverBrowser : undefined,
        remoteServers: frontRemoteServers,
        peerChannel: frontPeerChannel,
        onRemoteServerChanged,
        turns: {
            aiService: resolvedAiService, defaultProvider: effectiveProvider, resolveAiService: resolveAiServiceForProvider,
            prepareWorkspace: workspaceId => bridge.prepareChatWorkspace(workspaceId),
            openTurnTools: request => bridge.openTurnTools(request),
        },
        devices,
        config: () => runtimeConfigService.config,
        cronEnabled: resolvedConfig?.cron?.enabled ?? false,
        terminalsEnabled: resolvedConfig.terminal.enabled,
        changes: changeFeed,
        chats: {
            store, machineName: getServerName, pullRequests: rpcDeps.chatPullRequests,
            chatUpdates: rpcDeps.chatUpdates, chatSettings: rpcDeps.chatSettings, queue: rpcDeps.queue,
            botControlEnabled: () => runtimeConfigService.config.features.botManagedConversations === true,
        },
    }));
    installRequestPhases();
    const stopWatchdog = startEventLoopWatchdog();
    const server = http.createServer((req, res) => {
        trackRequest(req, res);
        if (!handleFrontEvent(req, res) && !handleMcp(req, res) && !handleRpc(req, res)) {
            handler(req, res);
        }
    });
    // Phones: tailnet peers pass auth-sdk's phone gate before any handler, also on a
    // wildcard bind; SSH one-time keys reach only the CreateDevice-only pairing port.
    // While coc-server owns the ports it has checked them, and this checks tailnet peers again.
    const phoneGate = createPhoneGateCheck(dataDir);
    installRemoteProxy(server, () => remoteServerRuntime.list());
    installTailnetGate(server, phoneGate);
    installRequestBoundary(server);
    if (!phonePorts) {
        pairingPort = createPairingPort(server, phoneGate);
        server.on('close', () => { void pairingPort?.close(); });
    }
    // Dev Tunnel phones reach this loopback port through a tunnel port of its own.
    if (useDedicatedPhonePort && !phonePorts) {
        tunnelPhonePort = createTunnelPhonePort(server, phoneGate, dataDir, () => front?.port ?? (server.address() as AddressInfo).port);
        server.on('close', () => { void tunnelPhonePort?.close(); });
    }
    server.once('close', stopWatchdog);

    // Terminal infrastructure (optional — gated by config + native PTY availability)
    const frontTerminals = storeOwner('terminals') === 'server';
    if (!frontTerminals) {terminalInfra = createTerminalInfrastructure(store, resolvedConfig, dataDir);}
    const terminalWs = frontTerminals && resolvedConfig.terminal.enabled ? createFrontSockets('terminal') : terminalInfra?.terminalWsServer;

    // Language-server infrastructure. Always composed: nothing spawns until a
    // browser attaches a document in a workspace that enabled language support.
    languageServerInfra = storeOwner('language_servers') === 'server' ? createFrontLanguageServers() : createLanguageServerInfrastructure(store, dataDir, {
        maxSessions: () => runtimeConfigService.config.languageServers.maxSessions,
        maxSessionsPerWorkspace: () => runtimeConfigService.config.languageServers.maxSessionsPerWorkspace,
    });

    // Page streams (EventService.Watch) over WebSockets, outside the browser's 6 HTTP connections.
    const rpcWsServer = createRpcWebSocketServer(() => handleRpc.router());
    const browserStream = serverBrowser instanceof FrontServerBrowser ? serverBrowser
        : new BrowserStreamServer(store, serverBrowser, serverBrowserEnabled, shareSignInEnabled);
    const browserNavigationApprovals = new BrowserNavigationApprovals(dataDir);
    const chatPadStore = new ChatPadStore(store.getDatabase(), dataDir);
    const pageCommentStore = new PageCommentStore(dataDir);
    await pageCommentStore.open().catch(error => getServerLogger().warn({ err: error }, 'coc-server did not open the comments store'));
    await getAccountsService(dataDir).store.open().catch(error => getServerLogger().warn({ err: error }, 'coc-server did not open the accounts store'));
    wsServer = createWebSocketInfrastructure(
        server, store, bridge, registry, scheduleManager,
        terminalWs,
        languageServerInfra.languageServerWsServer,
        () => runtimeConfigService.config.features.botManagedConversations === true,
        undefined,
        process => {
            const workspaceId = process.metadata?.workspaceId;
            if (typeof workspaceId !== 'string') return;
            browserState?.delete(workspaceId, process.id);
            wsServer.browserControl.forgetConversation(workspaceId, process.id);
            void (serverBrowser instanceof FrontServerBrowser ? serverBrowser.closeChat(workspaceId, process.id)
                : serverBrowser.closeChat(serverBrowserChatKey(workspaceId, process.id))).catch(() => {});
            chatPadStore.deletePad(workspaceId, process.id);
            pageCommentStore.deleteChat(workspaceId, process.id)
                .catch(error => getServerLogger().warn({ err: error }, 'Could not delete a chat\'s page comments'));
        },
        event => {
            canvasExtensionHosts.onProcessChange(event);
            canvasMutations.onProcessChange(event);
            releaseOrchestratorWarmClients(event, sdkServiceRegistry);
        },
        rpcWsServer,
        browserStream,
        storeOwner('page_sockets') === 'server' ? new FrontPageSockets(dataDir) : undefined,
    );
    wsServer.onProcessEvent((message, workspaceId) => {
        signalServerMessage(changeFeed, message);
        // A chat in one of this server's sandboxes is a project sandbox thread.
        if (workspaceId && isSandboxWorkspaceId(workspaceId) && message.type.startsWith('process-')) changeFeed.notify('sandboxes');
    });
    // Changes to chats in sandboxes hosted for other servers are pushed to
    // those servers; theirs reach this server's dashboards and thread reports
    // the same way (see routes: registerSandboxChanges).
    const stopSandboxSignals = startSandboxChangeSignals({
        feed: changeFeed,
        channel: peerChannel,
        hostedFor: workspaceId => {
            if (!isSandboxWorkspaceId(workspaceId)) return undefined;
            const record = readSandboxRecordByWorkspace(store, workspaceId);
            return record && !record.local ? record.origin?.server : undefined;
        },
    });
    // With the listeners above in place, tell each server sandboxes here were
    // made for to read them again: a change from before now is not lost.
    void sandboxOrigins.then(origins => signalSandboxOrigins(peerChannel, origins));
    // Calls from servers that dial this one run against its own API.
    // With coc-server keeping the channel, it checks each call and leaves
    // those it does not answer itself to this server's router.
    if (frontPeerChannel) {frontPeerChannel.answerCalls(peerRpcRunner(() => handleRpc.router()));} else {registerPeerRpc(peerChannel, () => handleRpc.router());}
    const stopPeerLinks = startPeerLinks(peerChannel, () => remoteServerRuntime.list(), backgroundScheduler);
    let peerTrafficStopped = false;
    const stopPeerTraffic = () => {
        if (peerTrafficStopped) {return;}
        peerTrafficStopped = true;
        stopSandboxSignals();
        stopPeerLinks();
    };
    let peerClose: Promise<void> | undefined;
    const closePeerChannel = () => peerClose ??= peerChannel.close().catch(error => {
        getServerLogger().child({ component: 'peer-channel' }).error({ err: error }, 'Could not close the event channel');
    });
    server.on('close', () => {
        stopPeerTraffic();
        void closePeerChannel();
    });
    wsServer.browserControl.setEnabledGetter(() => runtimeConfigService.config.browserControl.enabled);
    wsServer.browserControl.setHumanTakeoverEnabledGetter(() => runtimeConfigService.config.browserControl.humanTakeoverEnabled === true);
    wsServer.browserControl.setNavigationApprovalEnabledGetter(() => runtimeConfigService.config.browserControl.navigationApprovalEnabled !== false);
    wsServer.browserControl.setCursorOverlayEnabledGetter(() => runtimeConfigService.config.browserControl.cursorOverlayEnabled !== false);
    wsServer.browserControl.setNavigationApprovals(browserNavigationApprovals);
    runtimeConfigService.onChange(() => {
        wsServer.browserControl.syncPolicies();
        if (serverBrowser instanceof ServerBrowser && !serverBrowserEnabled()) void serverBrowser.stop();
        browserStream.syncEnabled();
    });
    const { taskWatcher, notesWatcher } =
        await createWatcherInfrastructure(store, dataDir, wsServer, bridge, notesSearchService, watchService);

    try {
        await modelMetadataStore.initialize(resolvedAiService as unknown as { listModels(): Promise<ModelInfo[]> });
    } catch (err) {
        process.stderr.write(`[ModelMetadataStore] warm-up failed: ${(err as Error)?.message ?? err}\n`);
    }

    // Before the first connection: coc-server opens some at once and keeps them, and closing waits for those it can't end.
    const activeSockets = new Set<import('net').Socket>();
    server.on('connection', (socket) => { activeSockets.add(socket); socket.on('close', () => activeSockets.delete(socket)); });
    await new Promise<void>((resolve, reject) => { server.on('error', reject); server.listen(port, host, resolve); });
    if (phonePorts) {await openFrontPhonePorts({ dataDir, host: publicHost, port: front?.port ?? port, tunnelPort: useDedicatedPhonePort });}
    if (storeOwner('web_pages') === 'server') {
        await internalChannel().call('web_pages', 'open', { dataDir, dist: asarUnpackedPath(DASHBOARD_DIST_DIR), host: publicHost });
    }
    if (front) {await internalChannel().listening((server.address() as AddressInfo).port);}
    if (tunnelPhonePort && hasTunnelPhones(dataDir)) {
        tunnelPhonePort.ensure().catch(err => process.stderr.write(`[devices] Dev Tunnel phone port: ${err instanceof Error ? err.message : String(err)}\n`));
    }
    if (!phonePorts) {
        tailnet = createTailnetListener({ main: server, dataDir, host: publicHost, gate: phoneGate, getPort: () => front?.port ?? (server.address() as AddressInfo).port, scheduler: backgroundScheduler });
        server.on('close', () => { void tailnet?.close(); });
    }
    void teamsMessagingManager.readStatus().then(({ enabled }) => enabled ? teamsMessagingManager.connect() : undefined).catch(err => {
        process.stderr.write(`[TeamsMessaging] startup connection failed: ${err instanceof Error ? err.message : String(err)}\n`);
    });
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
            remoteServerConnector.connectConfigured(remoteServerStore?.list() ?? []),
            remoteServerSshConnector.connectConfigured(remoteServerStore?.list() ?? []),
        ]).then(() => remoteServerRuntime.list()).catch(() => { /* best-effort probe */ });
    } catch (error) {
        process.stderr.write(`[servers] Failed to start remote server connectors: ${error instanceof Error ? error.message : String(error)}\n`);
    }
    cleanupAllStalePasteFiles(dataDir).catch(() => { /* best-effort */ });

    // Start sync engines after server is listening (fire-and-forget — never blocks startup).
    // coc-server starts its own.
    for (const [workspaceId, engine] of notesSyncInFront ? [] : syncEngines) {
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
    activeWorkspaceBackgroundRefresher.start();
    dreamIdleScheduler?.start();

    const address = server.address();
    const actualPort = typeof address === 'object' && address ? address.port : port;
    // Overlay the real bound address onto the config snapshot so the admin
    // "Listening on" row reflects reality (e.g. desktop's ephemeral port).
    const publicPort = front?.port ?? actualPort;
    await runtimeConfigService.setRuntimeAddress(publicHost, publicPort);
    // In-process loopback clients (MCP chat tools) call this server directly.
    localBaseUrl = formatLocalBaseUrl(host, actualPort);
    const displayHost = publicHost === '0.0.0.0' || publicHost === '::' || publicHost === '127.0.0.1' ? 'localhost' : publicHost;
    const url = `http://${displayHost}:${publicPort}`;


    return {
        server, store, wsServer, port: publicPort, host: publicHost, url,
        routes: [...builtinRoutes({ store, serverIdentity }), ...routes].map(({ method, pattern }) => ({ method, pattern })),
        close: buildCloseHandler({
            skillInstalls,
            recordRestartIntent: () => { recordRestartIntent(dataDir, queueFacade, 'shutdown', Date.now(), () => bridge.getLiveTurns()); },
            kustoDispose: () => { unsubscribeKustoConfig(); kustoRuntime.dispose(); },
            canvasRunsDispose: () => { unsubscribeCanvasRunsConfig(); canvasMutations.dispose(); },
            canvasExtensionsDispose: () => {
                unsubscribeCanvasExtensionsConfig();
                return canvasExtensionHosts.dispose();
            },
            adoDispose: () => { disposeAdoTokenResolver(dataDir); disposeGitNetworkCredentials(); disposeAgentGitCredentials(); stopGitRoots(); },
            staleDetector, outputPruner, heapMonitor, taskWatcher, notesWatcher,
            notesSearchService, watchService,
            notesSearchPreferencesDispose,
            scheduleManager, scheduleInfraDispose, notesGitTimerManager, autoPullManager, bridge, queuePersistence, queueLink, wsServer,
            terminalWsServer: terminalWs,
            rpcWsServer,
            serverBrowser: serverBrowser instanceof ServerBrowser ? serverBrowser : undefined,
            browserStream,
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
            teamsIc3OwnCommands, teamsReactions, teamsChats, teamsChannels, accountChats: [accountChats].flat(),
            whatsappMessagingManager,
            syncEngines,
            activeWorkspaceBackgroundRefresher,
            dreamIdleScheduler,
            repoTreeService,
            explorerWatcher,
            agentProvidersQuotaCache,
            quotaPauseWatcher,
            activeSockets, server, stopPeerTraffic, closePeerChannel,
        }),
    };
}

// ============================================================================
// Public API
// ============================================================================

export type { ExecutionServerOptions, ExecutionServer, Route, ServerCloseOptions, ServeCommandOptions } from './types';
export type { ProcessStore } from '@plusplusoneplusplus/forge';

// Runtime Config Service
export { prepareChatDatabase } from './front';
export { RuntimeConfigService } from '../config/runtime-config-service';
export type { RuntimeConfigSnapshot, RuntimeConfigUpdateResult, ConfigChangeListener } from '../config/runtime-config-service';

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
export type { WSClient, ProcessSummary, MarkdownCommentSummary, ServerMessage, ClientMessage } from './streaming/websocket';

// Terminal
export { TerminalWebSocketServer } from './terminal/index';
export { TerminalSessionManager, toSessionInfo } from '@plusplusoneplusplus/coc-native';
export type { TerminalSessionManagerOptions, IPty, TerminalSession, TerminalSessionInfo } from '@plusplusoneplusplus/coc-native';
export type { TerminalClientMessage, TerminalServerMessage } from './terminal/index';
export { createTerminalOps } from './terminal/terminal-ops';
export { createTerminalInfrastructure } from './infrastructure/terminal-infrastructure';
export { createLanguageServerInfrastructure } from './infrastructure/language-server-infrastructure';
export type { LanguageServerInfrastructure } from './infrastructure/language-server-infrastructure';
export type { TerminalInfrastructure } from './infrastructure/terminal-infrastructure';

// SSE
export { streamChatActivity } from './streaming/sse-handler';

// SPA
export { generateDashboardHtml } from './spa';
export type { DashboardOptions } from './spa';

// Global workspace
export { ensureGlobalWorkspace, GLOBAL_WORKSPACE_ID, GLOBAL_WORKSPACE_NAME } from '@plusplusoneplusplus/coc-native';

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

// Data management
export { DataWiper } from './storage/data-wiper';
export type { WipeOptions, WipeResult } from './storage/data-wiper';
export { exportAllData } from './storage/data-exporter';
export { importData } from './storage/data-importer';
export type { CoCExportPayload, ImportOptions } from './storage/export-import-types';
export { EXPORT_SCHEMA_VERSION, validateExportPayload } from './storage/export-import-types';

// Admin
export { registerAdminRoutes } from './admin/admin-handler';
export type { AdminRouteOptions } from './admin/admin-handler';

// Scheduling
export { ScheduleYamlPersistence } from './schedule/schedule-yaml-persistence';
export { ScheduleManager, validateCronExpression, nextCronTime, describeCron, inspectCron } from './schedule/schedule-manager';
export type { ScheduleEntry, ScheduleRunRecord, ScheduleStatus, ScheduleOnFailure, ScheduleChangeEvent } from './schedule/schedule-manager';

// Crons
export { CronExecutor } from './cron';
export type { CronStore } from './cron';
export type { CronEntry, CronStatus, CronChangeEvent, CronEventEmit, CronExecutorDeps, CronOpsContext } from './cron';
export { createCronInfrastructure } from './infrastructure/cron-infrastructure';
export type { CronInfrastructure, CronInfrastructureOptions } from './infrastructure/cron-infrastructure';

// Tasks
export type { ChatPayload } from './tasks/task-types';
export { isChatPayload, hasTaskGenerationContext } from './tasks/task-types';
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
export { HeapMonitor, getHeapSnapshot } from './admin/heap-monitor';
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
/** @internal */ export { createChatTerminalLauncher } from './processes/process-resume-handler';
/** @internal */ export { registerQueueRoutes } from './queue/queue-handler';
/** @internal */ export { registerTaskRoutes } from './tasks/tasks-handler';
/** @internal */ export { registerScheduleRoutes } from './schedule/schedule-handler';

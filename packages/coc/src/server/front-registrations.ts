/**
 * Every area's events, queries and streams for `coc-server` (see `front-events.ts`).
 * An area owns its names in a module of its own that returns a
 * {@link FrontRegistration}; this list only names those modules, one line
 * each, so parallel changes never edit the same line. A name registered twice
 * stops the start.
 */
import type { ResolvedCLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { ISDKService } from '../agents';
import { accountsFrontRegistration } from './accounts/front-registration';
import { importFrontRegistration, type ImportFrontDeps } from './admin/import-front';
import { agentProvidersFrontRegistration } from './agent-providers/front-agent-providers';
import type { CanvasMutationService } from './canvas/canvas-mutation-service';
import { artifactsFrontRegistration } from './canvas/front-registration';
import type { CanvasExtensionOps } from './canvas-extensions/canvas-extension-ops';
import type { FrontCanvasExtensions } from './canvas-extensions/front-canvas-extensions';
import { canvasExtensionsFrontRegistration } from './canvas-extensions/front-registration';
import { type CommentFrontDeps, commentsFrontRegistration } from './comments/front-registration';
import type { QueueExecutorBridge } from './core/api-handler';
import { chatTimersFrontRegistration, type FrontChatTimers } from './cron/front-chat-timers';
import { dreamsFrontRegistration } from './dreams/front-registration';
import { turnFrontRegistration, type FrontTurnDeps } from './executors/front-turns';
import { turnToolsFrontRegistration, type FrontTurnToolsDeps } from './executors/front-turn-tools';
import type { FrontRegistration } from './front-events';
import { gitFrontRegistration } from './git/front-registration';
import { peerChannelFrontRegistration, type FrontPeerChannel } from './peers/front-peer-channel';
import { languageServerContextFrontRegistration } from './language-servers/front-language-servers';
import { kustoFrontRegistration } from './kusto/front-registration';
import { languageServersFrontRegistration } from './language-servers/front-registration';
import { agentToolsFrontRegistration } from './llm-tools/front-registration';
import { accountChatsFrontRegistration, type FrontAccountChats } from './messaging/front-account-chats';
import { messagingCommandsFrontRegistration, type MessagingCommandsFrontDeps } from './messaging/front-messaging-commands';
import { teamsChatsFrontRegistration, type FrontTeamsChats } from './messaging/front-teams-chats';
import { teamsConnectionFrontRegistration, type FrontTeamsConnection } from './messaging/front-teams-connection';
import { whatsappFrontRegistration, type FrontWhatsApp } from './messaging/front-whatsapp';
import { repoPreferencesFrontRegistration, type SettingsFrontDeps } from './preferences/front-registration';
import { chatActsFrontRegistration, type FrontChatActDeps } from './processes/front-chat-acts';
import { chatEventsFrontRegistration } from './processes/front-chat-events';
import { chatMessagesFrontRegistration, type FrontChatMessageDeps } from './processes/front-chat-messages';
import { chatTerminalFrontRegistration, type ResumeProvider } from './processes/process-resume-handler';
import { sideNotesFrontRegistration } from './processes/chat-sidenotes/front-side-notes';
import { promptCompletionFrontRegistration } from './processes/prompt-completion-front';
import { queueFrontRegistration } from './queue/front-queue';
import { createImplementPlanPrMergeStatusFetcher } from './queue/implement-plan-pr-merge-watcher';
import type { QueueLink } from './queue/queue-link';
import { ralphFrontRegistration, type FrontRalphDeps } from './ralph/front-ralph';
import { repoFilesFrontRegistration } from './repos/files-front-registration';
import { pullRequestFrontRegistration } from './repos/front-registration';
import type { RepoTreeService } from './repos/tree-service';
import type { McpConfigOps } from './routes/mcp-config-ops';
import { mcpSignInFrontRegistration } from './mcp-oauth/front-mcp-sign-ins';
import type { McpOauthOpsContext } from './mcp-oauth/mcp-oauth-ops';
import { mcpFrontRegistration } from './routes/mcp-front-registration';
import type { ChangeFeed } from './rpc/change-feed';
import { changesFrontRegistration } from './rpc/changes-front';
import type { ChatContextDeps } from './rpc/chat-context';
import { chatContextFrontRegistration } from './rpc/chat-context-front';
import { pairingFrontRegistration, type DeviceServiceDeps } from './rpc/device-service';
import { extensionContextFrontRegistration } from './rpc/extension-context';
import type { ProviderExtensionDeps } from './rpc/provider-extensions';
import { sandboxFrontRegistration, type SandboxServiceDeps } from './rpc/sandbox-service';
import type { MessagingConnectionOps } from './rpc/messaging-connections';
import { serverInfoFrontRegistration, type ServerInfoFrontDeps } from './rpc/server-info-front';
import { workItemFrontRegistration } from './rpc/work-item-front';
import { scheduleRunsFrontRegistration } from './schedule/front-schedules';
import { scheduleFrontRegistration } from './schedule/schedule-context';
import type { ScheduleManager } from './schedule/schedule-manager';
import { remoteServersFrontRegistration, type FrontRemoteServers } from './servers/front-remote-servers';
import type { RemoteServerTopologyAction } from './servers/remote-servers';
import { skillsFrontRegistration } from './skills/front-registration';
import { diffCommentsFrontRegistration } from './tasks/comments/front-registration';
import { terminalFrontRegistration } from './terminal/front-terminals';
import { prWatchesFrontRegistration, type FrontPrWatches } from './triggers/front-pr-watches';
import { voiceFrontRegistration } from './voice/front-voice';
import { projectFrontRegistration, type ProjectFrontDeps } from './workspaces/front-projects';
import { projectClonesFrontRegistration, type ProjectClonesFrontDeps } from './workspaces/front-registration';
import { chatActivityFrontRegistration } from './streaming/front-chat-activity';
import { pageSocketsFrontRegistration } from './streaming/front-page-sockets';
import type { ProcessWebSocketServer } from './streaming/websocket';
import { serverBrowserFrontRegistration, type FrontServerBrowser } from './server-browser/front-server-browser';

/** What the registrations are made from; `index.ts` builds it once. */
export interface FrontRegistrationDeps {
    /** The steps of an import that are this server's. */
    admin: ImportFrontDeps['admin'];
    dataDir: string;
    store: ProcessStore;
    scheduleManager: ScheduleManager;
    repoTreeService: Pick<RepoTreeService, 'resolveRepoRecord' | 'refreshFileIndexes'>;
    /** The page sockets; undefined until they are up. */
    getWsServer: () => Pick<ProcessWebSocketServer, 'broadcastGitChanged' | 'broadcastGitInfoRefreshed' | 'broadcastFileEvent' | 'broadcastProcessEvent' | 'frontPages'> | undefined;
    /** The queue's hooks that chat events update. */
    bridge: Pick<QueueExecutorBridge, 'updateTaskDisplayName'>;
    /** ExtensionService's agent providers; undefined without a live config. */
    agentProviders: ProviderExtensionDeps | undefined;
    /** The agent the server runs on, which completes prompts. */
    completionAi: ISDKService | undefined;
    /** Where comments go to the AI. */
    comments: Omit<CommentFrontDeps, 'dataDir'>;
    /** ProjectService's parts that project changes share. */
    projects: ProjectFrontDeps;
    /** What coc-server asks and tells while it keeps projects tidy. */
    projectUpkeep: FrontRegistration;
    /** What coc-server asks while it brings back the replies to messages between projects. */
    projectReplies: FrontRegistration;
    /** What coc-server asks while it answers the chat apps; undefined while this server does. */
    messaging: FrontRegistration | undefined;
    /** The repos of this server and of the ones it is connected to. */
    workspaceDirectory: ProjectClonesFrontDeps['workspaceDirectory'] & MessagingCommandsFrontDeps['workspaceDirectory'];
    /** Compacts a chat for somebody in a chat app. */
    compactFromMessaging: MessagingCommandsFrontDeps['compactFromMessaging'];
    /** SandboxService's parts that the `sandbox-context` query shares. */
    sandboxes: SandboxServiceDeps;
    /** This server's name, as a thread's run location shows it. */
    machineName: () => string;
    /** ServerService's parts that the `server-info` query shares. */
    serverInfo: ServerInfoFrontDeps;
    /** SettingService's parts that saved settings are applied with. */
    settings: Omit<SettingsFrontDeps, 'store'>;
    /** The live config. */
    config: () => ResolvedCLIConfig;
    /** Whether crons were on when the server started. */
    cronEnabled: boolean;
    /** Whether terminals were on when the server started. */
    terminalsEnabled: boolean;
    /** The change signals of every store and watcher. */
    changes: ChangeFeed;
    /** ChatService's parts that the `chat-context` query shares. */
    chats: ChatContextDeps;
    /** What stopping, compacting and answering a chat share with ChatService. */
    chatActs: FrontChatActDeps['chatActs'];
    /** What sending a message shares with ChatService. */
    chatMessages: FrontChatMessageDeps['chatMessages'];
    /** A repo's MCP servers. */
    mcpConfig: McpConfigOps;
    /** The sign-ins to MCP servers. */
    mcpSignIns: McpOauthOpsContext | undefined;
    /** The Slack and Telegram accounts when `coc-server` owns them. */
    accountChats: FrontAccountChats | undefined;
    /** The Teams chats when `coc-server` owns them. */
    teamsChats: FrontTeamsChats | undefined;
    /** The Teams channel bridge when `coc-server` owns it. */
    teamsConnection: FrontTeamsConnection | undefined;
    /** The messaging connections as Admin shows them. */
    messagingConnections: MessagingConnectionOps;
    /** The WhatsApp connection when `coc-server` owns it. */
    whatsapp: FrontWhatsApp | undefined;
    /** The queues when `coc-server` owns them. */
    queueLink: QueueLink | undefined;
    /** The Ralph sessions' queue and listeners. */
    ralphSessions: FrontRalphDeps['ralphSessions'];
    /** The crons and wake-ups when `coc-server` owns their timers. */
    chatTimers: FrontChatTimers | undefined;
    /** The pull request watches when `coc-server` owns them. */
    prWatches: FrontPrWatches | undefined;
    /** The server's own browser when `coc-server` runs it. */
    serverBrowser: FrontServerBrowser | undefined;
    /** The artifact and canvas records. */
    canvases: Pick<CanvasMutationService, 'announceSaved' | 'kustoOwnerRefusal'>;
    /** The canvas extensions of the chats. */
    canvasExtensions: Pick<CanvasExtensionOps, 'runCommand'>;
    /** The canvas extensions when `coc-server` runs them. */
    frontCanvasExtensions: FrontCanvasExtensions | undefined;
    /** The agent of a chat that names none. */
    defaultAgent: () => Promise<ResumeProvider>;
    /** The remote servers when `coc-server` owns them, and how the pages hear of a change. */
    remoteServers: FrontRemoteServers | undefined;
    onRemoteServerChanged: (serverId: string, action: RemoteServerTopologyAction) => void;
    /** The event channel to other servers when `coc-server` keeps it. */
    peerChannel: FrontPeerChannel | undefined;
    /** What a chat turn that `coc-server` runs needs of this process. */
    turns: Omit<FrontTurnDeps, 'dataDir' | 'store' | 'config'> & FrontTurnToolsDeps;
    /** The ways in for a phone that pairs. */
    devices: Omit<DeviceServiceDeps, 'dataDir'>;
}

export function frontRegistrations(deps: FrontRegistrationDeps): FrontRegistration[] {
    const { dataDir, store, scheduleManager: manager, config, cronEnabled } = deps;
    // One registration per line, in alphabetical order: insert a new line alphabetically.
    return [
        accountChatsFrontRegistration(deps),
        accountsFrontRegistration(deps),
        agentProvidersFrontRegistration(deps),
        agentToolsFrontRegistration(),
        artifactsFrontRegistration(deps),
        canvasExtensionsFrontRegistration(deps),
        deps.frontCanvasExtensions?.registration() ?? {},
        changesFrontRegistration(deps.changes),
        chatActivityFrontRegistration({ store }),
        chatActsFrontRegistration(deps),
        chatContextFrontRegistration(deps.chats),
        chatEventsFrontRegistration(deps),
        chatMessagesFrontRegistration(deps),
        chatTerminalFrontRegistration(deps),
        chatTimersFrontRegistration(deps),
        commentsFrontRegistration({ dataDir, ...deps.comments }),
        diffCommentsFrontRegistration(deps),
        dreamsFrontRegistration(deps),
        extensionContextFrontRegistration({ dataDir, store, config, cronEnabled }),
        gitFrontRegistration(deps),
        importFrontRegistration(deps),
        kustoFrontRegistration(deps),
        languageServerContextFrontRegistration(deps),
        languageServersFrontRegistration(deps),
        mcpFrontRegistration(deps),
        mcpSignInFrontRegistration(deps),
        messagingCommandsFrontRegistration(deps),
        deps.messaging ?? {},
        pageSocketsFrontRegistration(deps),
        pairingFrontRegistration(deps.devices),
        peerChannelFrontRegistration(deps),
        projectClonesFrontRegistration(deps),
        projectFrontRegistration(deps.projects),
        deps.projectReplies,
        deps.projectUpkeep,
        promptCompletionFrontRegistration(deps),
        prWatchesFrontRegistration(deps),
        pullRequestFrontRegistration(deps),
        queueFrontRegistration({ queueLink: deps.queueLink, queue: deps.chats.queue?.front, planPullRequest: createImplementPlanPrMergeStatusFetcher(dataDir, store) }),
        ralphFrontRegistration(deps),
        remoteServersFrontRegistration(deps),
        repoFilesFrontRegistration(deps),
        repoPreferencesFrontRegistration({ ...deps.settings, store }),
        sandboxFrontRegistration(deps.sandboxes, deps.machineName, deps.changes),
        scheduleFrontRegistration({ dataDir, store, manager }),
        scheduleRunsFrontRegistration(deps),
        serverBrowserFrontRegistration(deps),
        serverInfoFrontRegistration(deps.serverInfo),
        sideNotesFrontRegistration(),
        skillsFrontRegistration(deps),
        teamsChatsFrontRegistration(deps),
        teamsConnectionFrontRegistration(deps),
        terminalFrontRegistration(deps),
        turnFrontRegistration({ ...deps.turns, dataDir, store, config }),
        turnToolsFrontRegistration(deps.turns),
        voiceFrontRegistration(deps),
        whatsappFrontRegistration(deps),
        workItemFrontRegistration(deps),
    ];
}

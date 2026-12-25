/**
 * Registers every Connect RPC service on the `/rpc` router.
 *
 * Kept out of `server/index.ts` so parallel PRs that add or change a service
 * touch only their own block here. Rules that keep merges clean:
 * - one block per service, blocks in alphabetical order by service name;
 * - one dependency per line inside a block;
 * - new dependencies from the REST route setup go on `RpcRouteDeps`
 *   (routes/index.ts), also one field per line.
 */

import type { ChangeFeed } from './change-feed';
import { watchRepoFiles, type ExplorerWatcher } from '../repos/explorer-watcher';
import type { ConnectRouter } from '@connectrpc/connect';
import { CommentService, createEventService, EventService, watchChanges, type ChangeCursor } from '@plusplusoneplusplus/coc-api';
import { changedFeedTopics, createChangeScopes } from '@plusplusoneplusplus/coc-native';
import type { RpcRouteDeps } from '../routes';
import { createAdminMethods } from './admin-service';
import { registerAutomationService, type AutomationServiceDeps } from './automation-service';
import { createChatAutomations } from './chat-automations';
import { createChatPullRequests } from './chat-pull-requests';
import { registerChatService, type ChatServiceDeps } from './chat-service';
import { createDeviceMethods, type DeviceServiceDeps } from './device-service';
import { createArtifactFiles, type ArtifactFilesDeps } from './artifact-files';
import { registerExtensionService } from './extension-service';
import { registerFileService, type FileServiceDeps } from './file-service';
import { registerInCocServer } from './in-coc-server';
import { registerGitService, type GitServiceDeps } from './git-service';
import { createMessagingWatchHandler, registerMessagingService } from './messaging-service';
import type { MessagingChannelsDeps } from './messaging-channels';
import { accountChatsOf, withAccountEvents } from './messaging-accounts';
import { FrontAccountChats } from '../messaging/front-account-chats';
import type { AccountChatsRuntime } from '../messaging/account-chats-runtime';
import { registerPeerService } from './peer-service';
import { FrontPeerChannel, registerFrontPeerService } from '../peers/front-peer-channel';
import type { PeerChannel } from '../peers/peer-channel';
import { registerProjectService, watchProjectNotifications } from './project-service';
import { registerPullRequestService } from './pull-request-service';
import { createRemoteServerMethods } from './remote-server-service';
import { registerSandboxService } from './sandbox-service';
import { registerServerService, type ServerServiceDeps } from './server-service';
import { registerSettingService, type SettingServiceDeps } from './setting-service';
import { registerWorkItemService } from './work-item-service';
import { watchFrontLogs } from '../logging/front-logs';
import { createMyWorkOps, storeOwner } from '@plusplusoneplusplus/coc-native';
import { createProjectSearchOps } from '../workspaces/project-search-ops';
import { createCopilotCliSessionOps } from '../copilot-cli-sessions';

/** Changes subscriptions keep their scopes in coc-api-core (Verus-proved). */
const nativeChangeCursor: ChangeCursor = { scopes: createChangeScopes, changedTopics: changedFeedTopics };

/** What `server/index.ts` hands over besides the REST route deps. One field per line. */
export interface RpcServerContext {
    dataDir: string;
    store: ChatServiceDeps['store'];
    /** Values for ServerService.GetServer. */
    server: ServerServiceDeps;
    /** Values for ServerService device pairing. */
    devices: Omit<DeviceServiceDeps, 'dataDir'>;
    canvases: ArtifactFilesDeps['canvases'];
    canvasExtensions: NonNullable<ArtifactFilesDeps['canvasExtensions']>;
    notes: FileServiceDeps['notes'];
    scheduleManager: AutomationServiceDeps['manager'];
    teamsChats: Parameters<typeof registerMessagingService>[1];
    accountChats: AccountChatsRuntime[] | FrontAccountChats;
    /** Teams channels for the Messages view; absent leaves the channel RPCs unimplemented. */
    teamsChannels?: MessagingChannelsDeps;
    getWsServer: GitServiceDeps['getWsServer'];
    notesGitTimerManager: GitServiceDeps['notesGitTimerManager'];
    autoPullManager: GitServiceDeps['autoPullManager'];
    runtimeConfig: SettingServiceDeps['runtimeConfig'];
    /** Change signals for the watch streams and the `changes` target; without it they re-list on a timer. */
    changes?: ChangeFeed;
    /** The server-to-server event channel; absent leaves PeerService unimplemented. */
    peers?: PeerChannel | FrontPeerChannel;
    /** Repo file watching for the `files` Watch target; absent leaves it unimplemented. */
    files?: Pick<ExplorerWatcher, 'acquire' | 'release' | 'listen'>;
    deps: RpcRouteDeps;
}

export function registerRpcServices(router: ConnectRouter, ctx: RpcServerContext): void {
    const { deps } = ctx;

    registerAutomationService(router, {
        dataDir: ctx.dataDir,
        store: ctx.store,
        manager: ctx.scheduleManager,
        chats: createChatAutomations(deps.chatAutomations),
        dreams: deps.dreams,
        extras: deps.scheduleExtras,
        ralphSessions: deps.ralphSessions,
    });

    const chatRpc = registerChatService(router, {
        dataDir: ctx.dataDir,
        store: ctx.store,
        machineName: ctx.server.getName,
        changes: ctx.changes,
        pullRequests: deps.chatPullRequests ?? createChatPullRequests({ store: ctx.store, dataDir: ctx.dataDir }),
        activity: deps.chatActivity,
        canvasExtensions: ctx.canvasExtensions,
        chatActions: deps.chatActions,
        chatGroups: deps.chatGroups,
        chatSettings: deps.chatSettings,
        chatTerminal: deps.chatTerminal,
        copilotCliSessions: createCopilotCliSessionOps({ store: ctx.store }),
        chatUpdates: deps.chatUpdates,
        messages: deps.chatMessages,
        projectActivity: deps.projectActivity,
        promptSuggestions: deps.promptSuggestions,
        queue: deps.queue,
        reads: deps.chatReads,
        repoChatHistory: deps.repoChatHistory,
        sideNotes: deps.sideNotes,
        skills: deps.extensions.skills,
        turnActions: deps.turnActions,
    });

    registerInCocServer(router, CommentService, 'Comments need');

    registerExtensionService(router, {
        ...deps.extensions,
        canvasExtensions: ctx.canvasExtensions,
        providers: deps.providers,
    });

    registerFileService(router, {
        artifacts: createArtifactFiles({
            store: ctx.store,
            canvases: ctx.canvases,
            canvasExtensions: ctx.canvasExtensions,
            remoteChats: { remoteChatHost: chatId => deps.sandboxes.threads?.remoteChatHost(chatId) },
            peers: ctx.peers,
        }),
        noteChats: deps.noteChats,
        notes: ctx.notes,
        notesRoots: deps.notesRoots,
        previews: deps.filePreviews,
        projectFiles: deps.projectFiles,
        projectSearch: createProjectSearchOps({ dataDir: ctx.dataDir, store: ctx.store, tree: deps.repoFiles.tree }),
        repos: deps.repoFiles,
        serverFs: { dataDir: ctx.dataDir, workspaceProvider: ctx.store },
        tasks: deps.tasks,
    });

    registerGitService(router, {
        store: ctx.store,
        dataDir: ctx.dataDir,
        getWsServer: ctx.getWsServer,
        notesGitTimerManager: ctx.notesGitTimerManager,
        autoPullManager: ctx.autoPullManager,
        notesMirror: deps.notesMirror,
        projectActivity: deps.projectActivity,
        ...deps.gitWrites,
    });

    const [accountChats, connections] = ctx.accountChats instanceof FrontAccountChats
        ? [[ctx.accountChats], { frontAccounts: ctx.accountChats }]
        : [ctx.accountChats.map(accountChatsOf), { accounts: ctx.accountChats }];
    registerMessagingService(router, ctx.teamsChats, { ...deps.messagingConnections, ...connections },
        { channels: ctx.teamsChannels, accounts: accountChats });

    if (ctx.peers instanceof FrontPeerChannel) registerFrontPeerService(router);
    else if (ctx.peers) registerPeerService(router, ctx.peers);

    const projectRpc = registerProjectService(router, { ...deps.projects, changes: ctx.changes, tasks: deps.tasks });

    registerPullRequestService(router, {
        actions: deps.pullRequestActions,
    });

    registerSandboxService(router, deps.sandboxes, ctx.server.getName);

    registerServerService(router, ctx.server, {
        ...createAdminMethods({ admin: deps.admin, watchFrontLogs: storeOwner('logs') === 'server' ? watchFrontLogs : undefined }),
        ...createDeviceMethods({ dataDir: ctx.dataDir, ...ctx.devices }).methods,
        ...createRemoteServerMethods({ remoteServers: deps.remoteServers }),
    });

    registerSettingService(router, {
        ...deps.preferences,
        promptSuggestions: deps.promptSuggestions,
        runtimeConfig: ctx.runtimeConfig,
        store: ctx.store,
    });

    registerWorkItemService(router, { myWork: createMyWorkOps(ctx.dataDir) });

    // EventService fans in the other services' watches, so it registers last.
    router.service(EventService, createEventService({
        watchChat: chatRpc.watchChat,
        watchChats: chatRpc.watchChats,
        watchMessages: accountChats.reduce(withAccountEvents, createMessagingWatchHandler(ctx.teamsChats)),
        watchProjects: projectRpc.watchProjects,
        ...(deps.projects.notifier ? { watchNotifications: (_req, context) => watchProjectNotifications(deps.projects.notifier!, context.signal) } : {}),
        ...(ctx.changes ? { watchChanges: (req, context) => watchChanges(ctx.changes!, req, context.signal, undefined, nativeChangeCursor) } : {}),
        ...(ctx.files ? { watchFiles: (req, context) => watchRepoFiles(ctx.files!, req.repoId, context.signal) } : {}),
    }));
}

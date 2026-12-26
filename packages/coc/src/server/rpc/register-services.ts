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
import type { ConnectRouter } from '@connectrpc/connect';
import { AutomationService, CommentService, createEventService, EventService, ExtensionService, FileService, SandboxService, WorkItemService } from '@plusplusoneplusplus/coc-api';
import type { RpcRouteDeps } from '../routes';
import { createAdminMethods } from './admin-service';
import { createChatPullRequests } from './chat-pull-requests';
import { registerChatService, type ChatServiceDeps } from './chat-service';
import { createDeviceMethods, type DeviceServiceDeps } from './device-service';
import { registerInCocServer, watchInCocServer } from './in-coc-server';
import { registerGitService, type GitServiceDeps } from './git-service';
import { createMessagingWatchHandler, registerMessagingService } from './messaging-service';
import type { MessagingChannelsDeps } from './messaging-channels';
import { accountChatsOf, withAccountEvents } from './messaging-accounts';
import { FrontAccountChats } from '../messaging/front-account-chats';
import type { AccountChatsRuntime } from '../messaging/account-chats-runtime';
import { openExtensionCanvas } from './open-extension-canvas';
import { registerPeerService } from './peer-service';
import { FrontPeerChannel, registerFrontPeerService } from '../peers/front-peer-channel';
import type { PeerChannel } from '../peers/peer-channel';
import { registerProjectService } from './project-service';
import { registerPullRequestService } from './pull-request-service';
import { createRemoteServerMethods } from './remote-server-service';
import { registerServerService, type ServerServiceDeps } from './server-service';
import { registerSettingService, type SettingServiceDeps } from './setting-service';
import { watchFrontLogs } from '../logging/front-logs';
import { storeOwner } from '@plusplusoneplusplus/coc-native';
import type { CanvasExtensionOps } from '../canvas-extensions/canvas-extension-ops';
import { createCopilotCliSessionOps } from '../copilot-cli-sessions';

/** What `server/index.ts` hands over besides the REST route deps. One field per line. */
export interface RpcServerContext {
    dataDir: string;
    store: ChatServiceDeps['store'];
    /** Values for ServerService.GetServer. */
    server: ServerServiceDeps;
    /** Values for ServerService device pairing. */
    devices: Omit<DeviceServiceDeps, 'dataDir'>;
    canvasExtensions: CanvasExtensionOps;
    teamsChats: Parameters<typeof registerMessagingService>[1];
    accountChats: AccountChatsRuntime[] | FrontAccountChats;
    /** Teams channels for the Messages view; absent leaves the channel RPCs unimplemented. */
    teamsChannels?: MessagingChannelsDeps;
    getWsServer: GitServiceDeps['getWsServer'];
    notesGitTimerManager: GitServiceDeps['notesGitTimerManager'];
    autoPullManager: GitServiceDeps['autoPullManager'];
    runtimeConfig: SettingServiceDeps['runtimeConfig'];
    /** Told of what the services here change. */
    changes?: ChangeFeed;
    /** The server-to-server event channel; absent leaves PeerService unimplemented. */
    peers?: PeerChannel | FrontPeerChannel;
    deps: RpcRouteDeps;
}

export function registerRpcServices(router: ConnectRouter, ctx: RpcServerContext): void {
    const { deps } = ctx;

    registerInCocServer(router, AutomationService, 'Automations need');

    registerChatService(router, {
        dataDir: ctx.dataDir,
        store: ctx.store,
        machineName: ctx.server.getName,
        changes: ctx.changes,
        pullRequests: deps.chatPullRequests ?? createChatPullRequests({ store: ctx.store, dataDir: ctx.dataDir }),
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
        skills: deps.chatSkills,
        turnActions: deps.turnActions,
    });

    registerInCocServer(router, CommentService, 'Comments need');

    registerInCocServer(router, ExtensionService, 'Extensions need');

    registerInCocServer(router, FileService, 'Files need', {
        runCanvas: openExtensionCanvas({ store: ctx.store, canvasExtensions: ctx.canvasExtensions }),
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

    registerProjectService(router, { ...deps.projects, changes: ctx.changes, tasks: deps.tasks });

    registerPullRequestService(router, {
        actions: deps.pullRequestActions,
    });

    registerInCocServer(router, SandboxService, 'Sandboxes need');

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

    registerInCocServer(router, WorkItemService, 'My Work lists need');

    // coc-server leaves only the Messages view to this server, in a call of its own.
    const messages = createEventService({
        watchMessages: accountChats.reduce(withAccountEvents, createMessagingWatchHandler(ctx.teamsChats)),
    });
    router.service(EventService, {
        watch: (request, context) => request.subscriptions.length > 0 && request.subscriptions.every(({ target }) => target.case === 'messages')
            ? messages.watch(request, context)
            : watchInCocServer(request, context.signal),
    });
}

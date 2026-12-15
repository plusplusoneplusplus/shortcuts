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
import { createEventService, EventService, watchChanges } from '@plusplusoneplusplus/coc-api';
import type { RpcRouteDeps } from '../routes';
import { registerAdminService } from './admin-service';
import { registerAutomationService, type AutomationServiceDeps } from './automation-service';
import { createChatAutomations } from './chat-automations';
import { createChatPullRequests } from './chat-pull-requests';
import { registerChatService, type ChatServiceDeps } from './chat-service';
import { registerCommentService } from './comment-service';
import { registerDeviceService, type DeviceServiceDeps } from './device-service';
import { registerDocumentService, type DocumentServiceDeps } from './document-service';
import { registerEnvironmentService } from './environment-service';
import { registerExtensionService } from './extension-service';
import { registerFileService, type FileServiceDeps } from './file-service';
import { registerGitService, type GitServiceDeps } from './git-service';
import { registerMessagingService, type MessagingServiceDeps } from './messaging-service';
import type { MessagingChannelsDeps } from './messaging-channels';
import { registerProjectService, watchProjectNotifications } from './project-service';
import { registerProviderService } from './provider-service';
import { registerPullRequestService } from './pull-request-service';
import { registerRemoteServerService } from './remote-server-service';
import { registerSandboxService } from './sandbox-service';
import { registerServerService, type ServerServiceDeps } from './server-service';
import { registerSettingService, type SettingServiceDeps } from './setting-service';
import { registerWorkItemService } from './work-item-service';
import { createMyWorkOps } from '../workspaces/my-work-ops';
import { createProjectSearchOps } from '../workspaces/project-search-ops';

/** What `server/index.ts` hands over besides the REST route deps. One field per line. */
export interface RpcServerContext {
    dataDir: string;
    store: ChatServiceDeps['store'];
    /** Values for ServerService.GetServer. */
    server: Omit<ServerServiceDeps, 'dataDir' | 'stats'>;
    /** Values for DeviceService pairing. */
    devices: Omit<DeviceServiceDeps, 'dataDir'>;
    canvases: DocumentServiceDeps['canvases'];
    canvasExtensions: NonNullable<DocumentServiceDeps['canvasExtensions']>;
    notes: FileServiceDeps['notes'] & DocumentServiceDeps['notes'];
    scheduleManager: AutomationServiceDeps['manager'];
    teamsChats: MessagingServiceDeps;
    /** Teams channels for the Messages view; absent leaves the channel RPCs unimplemented. */
    teamsChannels?: MessagingChannelsDeps;
    getWsServer: GitServiceDeps['getWsServer'];
    notesGitTimerManager: GitServiceDeps['notesGitTimerManager'];
    autoPullManager: GitServiceDeps['autoPullManager'];
    runtimeConfig: SettingServiceDeps['runtimeConfig'];
    /** Chat and project change signals for the watch streams; without it they re-list on a timer. */
    changes?: ChangeFeed;
    deps: RpcRouteDeps;
}

export function registerRpcServices(router: ConnectRouter, ctx: RpcServerContext): void {
    const { deps } = ctx;

    registerAdminService(router, {
        admin: deps.admin,
    });

    registerAutomationService(router, {
        dataDir: ctx.dataDir,
        store: ctx.store,
        manager: ctx.scheduleManager,
        chats: createChatAutomations(deps.chatAutomations),
        dreams: deps.dreams,
        extras: deps.scheduleExtras,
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
        chatUpdates: deps.chatUpdates,
        messages: deps.chatMessages,
        projectActivity: deps.projectActivity,
        promptSuggestions: deps.promptSuggestions,
        queue: deps.queue,
        ralphSessions: deps.ralphSessions,
        reads: deps.chatReads,
        repoChatHistory: deps.repoChatHistory,
        sideNotes: deps.sideNotes,
        skills: deps.extensions.skills,
        turnActions: deps.turnActions,
    });

    registerCommentService(router, deps.comments);

    registerDeviceService(router, {
        dataDir: ctx.dataDir,
        ...ctx.devices,
    });

    registerDocumentService(router, {
        store: ctx.store,
        canvases: ctx.canvases,
        canvasExtensions: ctx.canvasExtensions,
        notes: ctx.notes,
        remoteChats: { remoteChatHost: chatId => deps.sandboxes.threads?.remoteChatHost(chatId) },
    });

    registerEnvironmentService(router, {
        dataDir: ctx.dataDir,
        store: ctx.store,
        onProjectChanged: deps.projects.onProjectChanged,
    });

    registerExtensionService(router, {
        ...deps.extensions,
        canvasExtensions: ctx.canvasExtensions,
    });

    registerFileService(router, {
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

    const messagingRpc = registerMessagingService(router, ctx.teamsChats, deps.messagingConnections, { channels: ctx.teamsChannels });

    const projectRpc = registerProjectService(router, { ...deps.projects, changes: ctx.changes });

    if (deps.providers) {
        registerProviderService(router, deps.providers);
    }

    registerPullRequestService(router, {
        actions: deps.pullRequestActions,
    });

    registerRemoteServerService(router, {
        remoteServers: deps.remoteServers,
    });

    registerSandboxService(router, deps.sandboxes, ctx.server.getName);

    registerServerService(router, {
        ...ctx.server,
        dataDir: ctx.dataDir,
        delegation: deps.delegation,
        stats: deps.stats,
        terminals: deps.terminals,
        voice: deps.voice,
    });

    registerSettingService(router, {
        ...deps.preferences,
        runtimeConfig: ctx.runtimeConfig,
        store: ctx.store,
    });

    registerWorkItemService(router, {
        ops: deps.workItems,
        myWork: createMyWorkOps(ctx.dataDir),
    });

    // EventService fans in the other services' watches, so it registers last.
    router.service(EventService, createEventService({
        watchChat: chatRpc.watchChat,
        watchChats: chatRpc.watchChats,
        watchMessages: messagingRpc.watchMessages,
        watchProjects: projectRpc.watchProjects,
        ...(deps.projects.notifier ? { watchNotifications: (_req, context) => watchProjectNotifications(deps.projects.notifier!, context.signal) } : {}),
        ...(ctx.changes ? { watchChanges: (req, context) => watchChanges(ctx.changes!, req, context.signal) } : {}),
    }));
}

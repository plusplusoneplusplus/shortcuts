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
import { Code, ConnectError, type ConnectRouter, type HandlerContext } from '@connectrpc/connect';
import { AutomationService, ChatService, CommentService, createEventService, EventService, ExtensionService, FileService, GitService, ProjectService, PullRequestService, SandboxService, ServerService, SettingService, WorkItemService } from '@plusplusoneplusplus/coc-api';
import { DEVICE_HEADER, RELAYED_PHONE_HEADER } from '../front';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { RpcRouteDeps } from '../routes';
import { createBatchReads } from './batch-reads';
import { registerInCocServer, watchInCocServer } from './in-coc-server';
import { createMessagingWatchHandler, registerMessagingService } from './messaging-service';
import type { MessagingChannelsDeps } from './messaging-channels';
import { accountChatsOf, withAccountEvents } from './messaging-accounts';
import { FrontAccountChats } from '../messaging/front-account-chats';
import type { AccountChatsRuntime } from '../messaging/account-chats-runtime';
import { openExtensionCanvas } from './open-extension-canvas';
import { registerPeerService, type PeerChannel } from '../peers/peer-channel';
import { watchFrontLogs } from '../logging/front-logs';
import type { CanvasExtensionOps } from '../canvas-extensions/canvas-extension-ops';

/** What `server/index.ts` hands over besides the REST route deps. One field per line. */
export interface RpcServerContext {
    dataDir: string;
    store: ProcessStore;
    canvasExtensions: CanvasExtensionOps;
    teamsChats: Parameters<typeof registerMessagingService>[1];
    accountChats: AccountChatsRuntime[] | FrontAccountChats;
    /** Teams channels for the Messages view; absent leaves the channel RPCs unimplemented. */
    teamsChannels?: MessagingChannelsDeps;
    /** Told of what the services here change. */
    changes?: ChangeFeed;
    /** The server-to-server event channel; absent leaves PeerService unimplemented. */
    peers?: PeerChannel;
    deps: RpcRouteDeps;
}

/**
 * Managing phones is for the desktop: a leaked phone must not pair more phones
 * or hide itself. A call that is passed on no longer says who made it.
 */
function refusePhones(_request: unknown, { requestHeader }: HandlerContext): Promise<undefined> {
    if (requestHeader.has(DEVICE_HEADER) || requestHeader.has(RELAYED_PHONE_HEADER)) {
        throw new ConnectError('phones cannot call this', Code.PermissionDenied);
    }
    return Promise.resolve(undefined);
}

export function registerRpcServices(router: ConnectRouter, ctx: RpcServerContext): void {
    const { deps } = ctx;

    registerInCocServer(router, AutomationService, 'Automations need');

    registerInCocServer(router, ChatService, 'Chats need');

    registerInCocServer(router, CommentService, 'Comments need');

    registerInCocServer(router, ExtensionService, 'Extensions need');

    registerInCocServer(router, FileService, 'Files need', {
        runCanvas: openExtensionCanvas({ store: ctx.store, canvasExtensions: ctx.canvasExtensions }),
    });

    registerInCocServer(router, GitService, 'Git needs');

    const [accountChats, connections] = ctx.accountChats instanceof FrontAccountChats
        ? [[ctx.accountChats], { frontAccounts: ctx.accountChats }]
        : [ctx.accountChats.map(accountChatsOf), { accounts: ctx.accountChats }];
    registerMessagingService(router, ctx.teamsChats, { ...deps.messagingConnections, ...connections },
        { channels: ctx.teamsChannels, accounts: accountChats });

    if (ctx.peers) registerPeerService(router);

    registerInCocServer(router, ProjectService, 'Projects need');

    registerInCocServer(router, PullRequestService, 'Pull requests need');

    registerInCocServer(router, SandboxService, 'Sandboxes need');

    registerInCocServer(router, ServerService, 'The server page needs', {
        batchReads: createBatchReads(router),
        watchLogs: (request, context) => watchFrontLogs(request, context.signal),
        createPairing: refusePhones,
        deletePairing: refusePhones,
        listDevices: refusePhones,
        deleteDevice: refusePhones,
    });

    registerInCocServer(router, SettingService, 'Settings need');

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

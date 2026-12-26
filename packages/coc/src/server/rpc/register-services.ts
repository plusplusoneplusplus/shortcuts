/**
 * Registers every Connect RPC service on the `/rpc` router.
 *
 * Kept out of `server/index.ts` so parallel PRs that add or change a service
 * touch only their own block here. Rules that keep merges clean:
 * - one block per service, blocks in alphabetical order by service name;
 * - one dependency per line inside a block.
 */

import type { ChangeFeed } from './change-feed';
import { Code, ConnectError, type ConnectRouter, type HandlerContext } from '@connectrpc/connect';
import { AutomationService, ChatService, CommentService, EventService, ExtensionService, FileService, GitService, MessagingService, ProjectService, PullRequestService, SandboxService, ServerService, SettingService, WorkItemService } from '@plusplusoneplusplus/coc-api';
import { DEVICE_HEADER, RELAYED_PHONE_HEADER } from '../front';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { createBatchReads } from './batch-reads';
import { registerInCocServer, watchInCocServer } from './in-coc-server';
import { openExtensionCanvas } from './open-extension-canvas';
import { registerPeerService, type PeerChannel } from '../peers/peer-channel';
import { watchFrontLogs } from '../logging/front-logs';
import type { CanvasExtensionOps } from '../canvas-extensions/canvas-extension-ops';

/** What `server/index.ts` hands over. One field per line. */
export interface RpcServerContext {
    dataDir: string;
    store: ProcessStore;
    canvasExtensions: CanvasExtensionOps;
    /** Told of what the services here change. */
    changes?: ChangeFeed;
    /** The server-to-server event channel; absent leaves PeerService unimplemented. */
    peers?: PeerChannel;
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
    registerInCocServer(router, AutomationService, 'Automations need');

    registerInCocServer(router, ChatService, 'Chats need');

    registerInCocServer(router, CommentService, 'Comments need');

    registerInCocServer(router, ExtensionService, 'Extensions need');

    registerInCocServer(router, FileService, 'Files need', {
        runCanvas: openExtensionCanvas({ store: ctx.store, canvasExtensions: ctx.canvasExtensions }),
    });

    registerInCocServer(router, GitService, 'Git needs');

    registerInCocServer(router, MessagingService, 'Chat apps need');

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

    router.service(EventService, { watch: (request, context) => watchInCocServer(request, context.signal) });
}

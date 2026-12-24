/**
 * The server-to-server event channel's Rust end
 * (`rust/core/src/peer_channel`): the outbox, ordering, retries and the
 * links to peers this server can dial. coc runs the handlers and serves
 * `PeerService` on top (`coc/src/server/peers`).
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import peerRpcMethods from '../rust/core/src/peer_channel/rpc-methods.json';

/** The receiver's allowlist and read policy are shared with Rust's channel. */
export const PEER_RPC_METHODS: ReadonlySet<string> = new Set([...peerRpcMethods.read, ...peerRpcMethods.write]);

export type NativePeerEvent = Bindings.NativePeerEvent;
export type NativePeerInbound = Bindings.NativePeerInbound;
export type NativePeerLink = Bindings.NativePeerLink;
export type NativeDeadPeerEvent = Bindings.NativeDeadPeerEvent;
export type NativePeer = Bindings.NativePeer;

/** The exact addon slice the event channel requires. */
export interface NativePeerChannelAddon {
    NativePeerChannel: typeof Bindings.NativePeerChannel;
    peerChannelRun: typeof Bindings.peerChannelRun;
}

function isPeerChannelAddon(addon: unknown): addon is NativePeerChannelAddon {
    const candidate = addon as NativePeerChannelAddon | null;
    return typeof candidate?.NativePeerChannel === 'function' && typeof candidate.peerChannelRun === 'function';
}

/** Throws {@link NativeAddonLoadError} for a missing, unloadable or capability-stale binary. */
export function loadNativePeerChannel(): NativePeerChannelAddon {
    const addon = loadNativeAddon();
    if (isPeerChannelAddon(addon)) {return addon;}
    const { binaryPath } = nativeAddonStatus();
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${binaryPath} loaded but does not export the event channel.\n` +
            'The binary predates it — rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/**
 * Open this server's end of the channel. `path` is its SQLite file (`null`
 * keeps it in memory). Every received event goes to `onEvent`, which must
 * answer it with `complete(token, result, error)`.
 */
export function openNativePeerChannel(
    path: string | null,
    identity: string,
    onEvent: (inbound: NativePeerInbound) => void,
    onGivenUp: (events: NativeDeadPeerEvent[]) => void,
): Bindings.NativePeerChannel {
    return new (loadNativePeerChannel().NativePeerChannel)(path, identity, onEvent, onGivenUp);
}

function run<T>(op: { op: string } & Record<string, unknown>): T {
    return JSON.parse(loadNativePeerChannel().peerChannelRun(JSON.stringify(op))) as T;
}

/** The dialable peers among `servers`, one per identity and never this server (`self`). */
export function dialablePeers(servers: ReadonlyArray<{ serverIdentity?: string; effectiveUrl?: string }>, self: string): NativePeer[] {
    return run({ op: 'dialable', self, servers: servers.map(({ serverIdentity, effectiveUrl }) => ({ serverIdentity, effectiveUrl })) });
}

/** Who a relayed message is shown to be from. */
export interface PeerMessageRelay {
    source: 'chat';
    chatId: string;
    workspaceId?: string;
    title?: string;
    role: 'thread';
}

/** What this server stored about a thread message another server sent. */
export interface PeerThreadMessage {
    payload: unknown;
    /** The sending server's identity. */
    from: string;
    /** The project's thread in the named sandbox on that server. */
    thread?: { workspaceId: string; title: string };
    projectChat?: string;
    /** The target chat, when it is on this server. */
    local?: { projectId?: string; hostedFor?: string };
    /** The target as a thread of the project on another server, and that server's identity. */
    sibling?: { processId: string };
    peer?: string;
}

export type PeerThreadMessageRoute =
    | { post: string; relayFrom: PeerMessageRelay }
    | { forward: string; peer: string; relayFrom: PeerMessageRelay }
    | { refused: string };

/** Where a thread's message from another server may go, if anywhere. */
export function routeThreadMessage(message: PeerThreadMessage): PeerThreadMessageRoute {
    return run({ op: 'threadMessage', ...message });
}

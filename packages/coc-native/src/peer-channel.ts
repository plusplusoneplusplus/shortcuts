/**
 * The rules of the server-to-server event channel (`rust/core/src/peer_channel`)
 * that coc asks for, and the shapes `coc-server`, which keeps the channel,
 * answers with (`coc/src/server/peers`).
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

/** A server to dial. */
export interface NativePeer {
    identity: string;
    url: string;
}

export interface NativePeerLink {
    peer: string;
    url: string;
    connected: boolean;
    supported: boolean;
    /** This server delivers its events to the peer itself. */
    delivering: boolean;
    lastError?: string;
}

/** An event given up on. */
export interface NativeDeadPeerEvent {
    peer: string;
    id: string;
    type: string;
    createdAt: string;
    reason: string;
}

/** The exact addon slice the channel's rules require. */
export interface NativePeerChannelAddon {
    peerChannelRun: typeof Bindings.peerChannelRun;
}

/** Throws {@link NativeAddonLoadError} for a missing, unloadable or capability-stale binary. */
export function loadNativePeerChannel(): NativePeerChannelAddon {
    const addon = loadNativeAddon() as Partial<NativePeerChannelAddon> | null;
    if (typeof addon?.peerChannelRun === 'function') {return addon as NativePeerChannelAddon;}
    const { binaryPath } = nativeAddonStatus();
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${binaryPath} loaded but does not export the event channel.\n` +
            'The binary predates it — rebuild it with `npm run build:native -w packages/coc-native`.',
    );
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

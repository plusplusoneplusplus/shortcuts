/**
 * The server-to-server event channel's Rust end
 * (`rust/core/src/peer_channel`): the outbox, ordering, retries and the
 * links to peers this server can dial. coc runs the handlers and serves
 * `PeerService` on top (`coc/src/server/peers`).
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

export type NativePeerEvent = Bindings.NativePeerEvent;
export type NativePeerInbound = Bindings.NativePeerInbound;
export type NativePeerLink = Bindings.NativePeerLink;
export type NativeDeadPeerEvent = Bindings.NativeDeadPeerEvent;
export type NativePeer = Bindings.NativePeer;

/** The exact addon slice the event channel requires. */
export interface NativePeerChannelAddon {
    NativePeerChannel: typeof Bindings.NativePeerChannel;
}

function isPeerChannelAddon(addon: unknown): addon is NativePeerChannelAddon {
    return typeof (addon as NativePeerChannelAddon | null)?.NativePeerChannel === 'function';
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

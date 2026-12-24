/**
 * `sandboxes.changed`: a sandbox host tells the server a sandbox was made for
 * that its chats or the sandbox record (status, pull requests, removal)
 * changed, so that server reads them at once (thread results, questions, PR
 * events, the Threads list). It has no timed pull for hosts that signal.
 *
 * The host is usually a remote the other server dials; it cannot call back,
 * so the signal waits in the channel's outbox until that server's stream
 * picks it up. One signal per server is kept pending (coalesced), and changes
 * close together send one signal.
 */

import type { ChangeFeed } from '@plusplusoneplusplus/coc-api';
import { getServerLogger } from '../logging/server-logger';
import type { PeerChannel } from './peer-channel';

export const SANDBOXES_CHANGED = 'sandboxes.changed';

/** Changes within this window go out as one signal. */
export const SANDBOX_CHANGES_BATCH_MS = 1_000;

export interface SandboxChangeSignalOptions {
    feed: Pick<ChangeFeed, 'listen'>;
    channel: Pick<PeerChannel, 'send'>;
    /** The server a sandbox workspace is hosted for, when it is another server's (not this server's own project). */
    hostedFor(workspaceId: string): string | undefined;
    batchMs?: number;
}

async function signalOrigin(channel: Pick<PeerChannel, 'send'>, peer: string): Promise<void> {
    try {
        await channel.send(peer, SANDBOXES_CHANGED, {}, { coalesceKey: SANDBOXES_CHANGED });
    } catch (error) {
        getServerLogger().child({ component: 'peer-channel' }).warn({ err: error, peer }, 'Could not queue a sandbox change signal; the peer will read again on reconnect');
    }
}

/** Host side: signal origin servers when chats in their sandboxes change. Returns a stop function. */
export function startSandboxChangeSignals(options: SandboxChangeSignalOptions): () => void {
    const pending = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
        timer = undefined;
        for (const peer of pending) {
            void signalOrigin(options.channel, peer);
        }
        pending.clear();
    };
    const unlisten = options.feed.listen((topic, workspaceId) => {
        if ((topic !== 'chats' && topic !== 'sandboxes') || !workspaceId) return;
        const origin = options.hostedFor(workspaceId);
        if (!origin) return;
        pending.add(origin);
        if (!timer) {
            timer = setTimeout(flush, options.batchMs ?? SANDBOX_CHANGES_BATCH_MS);
            timer.unref?.();
        }
    });
    return () => {
        unlisten();
        if (timer) clearTimeout(timer);
        timer = undefined;
        pending.clear();
    };
}

/**
 * Host side, at start (after restart recovery): signal each origin server
 * once, since chats failed by the recovery sweep and saves made before the
 * channel was up sent no signal of their own.
 */
export function signalSandboxOrigins(channel: Pick<PeerChannel, 'send'>, origins: Iterable<string | undefined>): void {
    for (const peer of new Set(origins)) {
        if (!peer) continue;
        void signalOrigin(channel, peer);
    }
}

export interface SandboxChangeHandlerOptions {
    channel: Pick<PeerChannel, 'on'>;
    feed: Pick<ChangeFeed, 'notify'>;
    /**
     * Read the threads on server `from` (by identity) again: thread results,
     * questions, PR events. The host stays marked to be read until a read of
     * it succeeds, so a failed read is tried again.
     */
    hostChanged(from: string): Promise<void>;
}

/** Origin side: a host's signal re-reads its threads and refreshes dashboards' thread lists. */
export function registerSandboxChanges(options: SandboxChangeHandlerOptions): void {
    options.channel.on(SANDBOXES_CHANGED, event => {
        options.feed.notify('sandboxes');
        // Not awaited: a long pass must not hold the host's stream.
        void options.hostChanged(event.from).catch(() => undefined);
    });
}

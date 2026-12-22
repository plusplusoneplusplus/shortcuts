/**
 * Keeps the event channel's dialed peers in step with the registered remote
 * servers: every remote with a known identity and a reachable URL (a URL
 * remote, or the local end of its Dev Tunnel or SSH forward) gets a link.
 */

import type { NativePeer } from '@plusplusoneplusplus/coc-native';
import type { BackgroundScheduler } from '../schedule/background-scheduler';
import type { PeerChannel } from './peer-channel';

export const PEER_LINKS_RECONCILE_MS = 15_000;
const JOB_ID = 'peer-channel:links';

export interface PeerLinkServer {
    serverIdentity?: string;
    effectiveUrl?: string;
}

/** The dialable peers among `servers`, one per identity. */
export function dialablePeers(servers: readonly PeerLinkServer[], selfIdentity: string): NativePeer[] {
    const peers = new Map<string, string>();
    for (const s of servers) {
        if (!s.serverIdentity || !s.effectiveUrl || s.serverIdentity === selfIdentity) {continue;}
        if (!peers.has(s.serverIdentity)) {peers.set(s.serverIdentity, s.effectiveUrl);}
    }
    return [...peers].map(([identity, url]) => ({ identity, url }));
}

/** Follow `servers()` now and every 15 s; returns a stop function. */
export function startPeerLinks(
    channel: Pick<PeerChannel, 'setPeers' | 'identity'>,
    servers: () => readonly PeerLinkServer[],
    scheduler: Pick<BackgroundScheduler, 'register' | 'cancel'>,
): () => void {
    let last = '';
    const reconcile = () => {
        let peers: NativePeer[];
        try {
            peers = dialablePeers(servers(), channel.identity);
        } catch {
            return;
        }
        const key = JSON.stringify(peers);
        if (key === last) {return;}
        last = key;
        channel.setPeers(peers);
    };
    reconcile();
    scheduler.register({ id: JOB_ID, when: { every: PEER_LINKS_RECONCILE_MS }, run: reconcile });
    return () => scheduler.cancel(JOB_ID);
}

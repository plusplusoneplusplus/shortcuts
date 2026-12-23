/**
 * The event channel's `rpc.call`, carried in tests by `fetch` to the peer's
 * own `/rpc` API, so tests that fake a remote over HTTP keep their fakes.
 * The channel itself is tested in test/server/peers.
 */

import type { PeerChannel } from '../../src/server/peers/peer-channel';
import { PEER_RPC, type PeerRpcCall } from '../../src/server/peers/peer-rpc';

/** `baseUrl(peer)` is where the peer's API is; `fetchImpl` reaches it. */
export function fetchPeers(baseUrl: (peer: string) => string | undefined, fetchImpl: typeof fetch = fetch): Pick<PeerChannel, 'request'> {
    return {
        request: async <T,>(peer: string, type: string, payload: unknown, timeoutMs = 30_000): Promise<T | undefined> => {
            if (type !== PEER_RPC) {throw new Error(`unexpected request ${type}`);}
            const base = baseUrl(peer);
            if (!base) {throw new Error(`server ${peer} cannot be reached from here and has no connection open to this server`);}
            const call = payload as PeerRpcCall;
            const bytes = Buffer.from(call.body, 'base64');
            const json = /json/.test(call.header['content-type'] ?? '');
            // The channel's own limit: past it the request may or may not have run.
            const controller = new AbortController();
            let expire!: () => void;
            const expired = new Promise<never>((_, reject) => { expire = () => reject(new Error('no answer in time; the event may or may not have been handled')); });
            expired.catch(() => {});
            const timer = setTimeout(() => { controller.abort(); expire(); }, timeoutMs);
            try {
                const res = await Promise.race([fetchImpl(`${base}/rpc${call.path}`, {
                    method: 'POST', headers: call.header, body: json ? bytes.toString('utf8') : new Uint8Array(bytes), signal: controller.signal,
                }), expired]);
                const header: Record<string, string> = {};
                // fetch already decoded the body.
                res.headers?.forEach?.((value, key) => { if (key !== 'content-encoding' && key !== 'content-length') {header[key] = value;} });
                const body = await Promise.race([typeof res.arrayBuffer === 'function' ? res.arrayBuffer().then(b => Buffer.from(b)) : res.text().then(t => Buffer.from(t)), expired]);
                return { status: res.status, header, trailer: {}, body: body.toString('base64') } as T;
            } finally {
                clearTimeout(timer);
            }
        },
    };
}

/** {@link fetchPeers} to the registered servers' URLs, by their identity. */
export function serverPeers(servers: () => Array<{ serverIdentity?: string; effectiveUrl?: string }>, fetchImpl: typeof fetch = fetch): Pick<PeerChannel, 'request'> {
    return fetchPeers(peer => servers().find(server => server.serverIdentity === peer)?.effectiveUrl, fetchImpl);
}

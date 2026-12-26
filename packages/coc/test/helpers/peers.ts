/** Servers on the event channel for tests: each is a coc-server, with its handlers in this process. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createConnectRouter, type ConnectRouter } from '@connectrpc/connect';
import { createUniversalHandlerClient } from '@connectrpc/connect/protocol';
import { PeerService } from '@plusplusoneplusplus/coc-api';
import { startFrontBesideStandIn } from '../conformance/targets';
import { PeerChannel, peerChannelFrontRegistration } from '../../src/server/peers/peer-channel';
import { PEER_RPC, type PeerRpcAnswer, type PeerRpcCall } from '../../src/server/peers/peer-rpc';

export interface PeerServer {
    channel: PeerChannel;
    /** Where other servers dial it. */
    url: string;
    log(): string;
    close(): Promise<void>;
}

/** Without `dataDir`, what it keeps is gone once it closes. */
export async function openPeer(identity: string, dataDir?: string): Promise<PeerServer> {
    const dir = dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'coc-peer-'));
    const front = await startFrontBesideStandIn({});
    const channel = new PeerChannel(identity, dir, front.channel);
    await front.serveEvents([peerChannelFrontRegistration({ peerChannel: channel })]);
    await channel.open();
    let closing: Promise<void> | undefined;
    const close = async () => {
        await front.close();
        if (dataDir === undefined) {fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });}
    };
    return { channel, url: front.url, log: front.log, close: () => closing ??= close() };
}

/** `PeerService` of a server on an older CoC, which drops every event and request unhandled. */
export function registerOlderPeer(router: ConnectRouter): void {
    router.service(PeerService, {
        deliver: ({ events }) => ({ results: events.map(({ id }) => ({ id, accepted: true, resultJson: '', error: '' })) }),
        stream: async function* (_request, { signal }) {
            yield { item: { case: 'heartbeat', value: true } };
            await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        },
        ack: () => ({}),
    });
}

/** Another server as this one, `from`, reaches it over the event channel: every call runs on `routes`, its caller in `x-coc-peer`. */
export function peerServing(routes: (router: ConnectRouter) => void, from: string): Pick<PeerChannel, 'request'> {
    const router = createConnectRouter();
    routes(router);
    const run = createUniversalHandlerClient(router.handlers);
    return {
        request: async <T,>(_peer: string, type: string, payload: unknown): Promise<T | undefined> => {
            if (type !== PEER_RPC) {throw new Error(`unexpected request ${type}`);}
            const call = payload as PeerRpcCall;
            const request = Buffer.from(call.body, 'base64');
            const answer = await run({
                url: `https://peer${call.path}`, method: 'POST', header: new Headers({ ...call.header, 'x-coc-peer': from }),
                body: (async function* () { yield request; })(), signal: AbortSignal.timeout(30_000),
            });
            const parts: Uint8Array[] = [];
            for await (const part of answer.body ?? []) {parts.push(part);}
            const headers = (from: Headers | undefined) => Object.fromEntries(from ?? []);
            return {
                status: answer.status, header: headers(answer.header), trailer: headers(answer.trailer), body: Buffer.concat(parts).toString('base64'),
            } satisfies PeerRpcAnswer as T;
        },
    };
}

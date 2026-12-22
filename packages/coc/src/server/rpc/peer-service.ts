/**
 * `PeerService`: the server side of the server-to-server event channel
 * (`peers/peer-channel.ts`). Another CoC server delivers its events here, or,
 * when this server can't dial it, streams the events this server keeps for it.
 */

import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, type ConnectRouter } from '@connectrpc/connect';
import { PeerEventResultSchema, PeerEventSchema, PeerService, PeerServiceStreamResponseSchema, type PeerServiceStreamResponse } from '@plusplusoneplusplus/coc-api';
import type { PeerChannel } from '../peers/peer-channel';

function requireIdentity(value: string, field: string): string {
    const trimmed = value.trim();
    if (!trimmed) {throw new ConnectError(`${field} is required`, Code.InvalidArgument);}
    return trimmed;
}

export function registerPeerService(router: ConnectRouter, channel: PeerChannel): void {
    router.service(PeerService, {
        deliver: async req => {
            const from = requireIdentity(req.from, 'from');
            const events = req.events.map(e => ({ id: e.id, type: e.type, payloadJson: e.payloadJson, from, createdAt: e.createdAt, seq: Number(e.seq) }));
            const results = await channel.deliver(from, events);
            return { results: results.map(r => create(PeerEventResultSchema, r)) };
        },
        stream: async function* (req, context): AsyncGenerator<PeerServiceStreamResponse> {
            const peer = requireIdentity(req.peer, 'peer');
            for await (const item of channel.stream(peer, Number(req.afterSeq), context.signal)) {
                if ('heartbeat' in item) {
                    yield create(PeerServiceStreamResponseSchema, { item: { case: 'heartbeat', value: true } });
                    continue;
                }
                const e = item.event;
                const event = create(PeerEventSchema, { id: e.id, type: e.type, payloadJson: e.payloadJson, from: e.from, createdAt: e.createdAt, seq: BigInt(e.seq) });
                yield create(PeerServiceStreamResponseSchema, { item: { case: 'event', value: event } });
            }
        },
        ack: req => {
            channel.ack(requireIdentity(req.peer, 'peer'), Number(req.upToSeq));
            return {};
        },
    });
}

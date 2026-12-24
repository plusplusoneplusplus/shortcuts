/**
 * `PeerService`: the server side of the server-to-server event channel
 * (`peers/peer-channel.ts`). Another CoC server delivers its events here, or,
 * when this server can't dial it, streams the events and requests this server
 * keeps for it and answers the requests with Answer.
 */

import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, type ConnectRouter } from '@connectrpc/connect';
import { PeerEventResultSchema, PeerEventSchema, PeerService, PeerServiceStreamResponseSchema, type PeerServiceStreamResponse } from '@plusplusoneplusplus/coc-api';
import type { PeerChannel } from '../peers/peer-channel';

/** Refuses a call named for another server: nothing in it is applied. */
function addressedHere(channel: PeerChannel, to: string): void {
    try {
        channel.addressed(to);
    } catch (error) {
        throw new ConnectError(error instanceof Error ? error.message : String(error), Code.FailedPrecondition);
    }
}

function requireIdentity(value: string, field: string): string {
    const trimmed = value.trim();
    if (!trimmed) {throw new ConnectError(`${field} is required`, Code.InvalidArgument);}
    return trimmed;
}

export function registerPeerService(router: ConnectRouter, channel: PeerChannel): void {
    router.service(PeerService, {
        deliver: async req => {
            addressedHere(channel, req.to);
            const from = requireIdentity(req.from, 'from');
            const events = req.events.map(e => ({ id: e.id, type: e.type, payloadJson: e.payloadJson, from, createdAt: e.createdAt, seq: Number(e.seq), epoch: e.epoch }));
            const results = await channel.deliver(from, events);
            return { results: results.map(r => create(PeerEventResultSchema, r)) };
        },
        stream: async function* (req, context): AsyncGenerator<PeerServiceStreamResponse> {
            addressedHere(channel, req.to);
            const peer = requireIdentity(req.peer, 'peer');
            for await (const item of channel.stream(peer, Number(req.afterSeq), req.epoch, context.signal, { acceptsRequests: req.acceptsRequests })) {
                if ('heartbeat' in item) {
                    yield create(PeerServiceStreamResponseSchema, { item: { case: 'heartbeat', value: true } });
                    continue;
                }
                const e = 'event' in item ? item.event : item.request;
                const event = create(PeerEventSchema, { id: e.id, type: e.type, payloadJson: e.payloadJson, from: e.from, createdAt: e.createdAt, seq: BigInt(e.seq), epoch: e.epoch });
                yield create(PeerServiceStreamResponseSchema, { item: 'event' in item ? { case: 'event', value: event } : { case: 'request', value: event } });
            }
        },
        ack: async req => {
            addressedHere(channel, req.to);
            await channel.ack(requireIdentity(req.peer, 'peer'), Number(req.upToSeq));
            return {};
        },
        fetch: async req => {
            addressedHere(channel, req.to);
            const chunk = await channel.fetchChunk(requireIdentity(req.peer, 'peer'), req.id, Number(req.offset));
            return chunk === null ? { found: false } : { found: true, chunk: new Uint8Array(chunk) };
        },
        put: async req => {
            addressedHere(channel, req.to);
            const outcome = await channel.putChunk(requireIdentity(req.from, 'from'), req.id, Number(req.offset), req.chunk);
            return { next: BigInt(outcome.next), done: outcome.done, known: outcome.known };
        },
        answer: req => {
            addressedHere(channel, req.to);
            const from = requireIdentity(req.from, 'from');
            if (req.result) {channel.answer(from, { id: req.result.id, accepted: req.result.accepted, resultJson: req.result.resultJson, error: req.result.error });}
            return {};
        },
    });
}

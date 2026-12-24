import { describe, expect, it } from 'vitest';
import { create, toJsonString } from '@bufbuild/protobuf';
import { Code, ConnectError, createClient, createRouterTransport } from '@connectrpc/connect';
import { PeerService, PeerServiceDeliverResponseSchema, PeerServiceStreamResponseSchema, PeerEventSchema } from '@plusplusoneplusplus/coc-api';
import { FrontPeerChannel, peerChannelFrontRegistration, registerFrontPeerService } from '../../../src/server/peers/front-peer-channel';

type Call = [op: string, body: any];

/** coc-server's side: what it was asked, and what `answer` says. */
function fake(answer: (op: string, body: any) => unknown = () => null) {
    const calls: Call[] = [];
    const streams: { body: any; onLine: (line: unknown) => void; signal?: AbortSignal; end: (error?: Error) => void }[] = [];
    const channel = {
        call: async (store: string, op: string, body: unknown = null) => {
            expect(store).toBe('peer_channel');
            calls.push([op, body]);
            await new Promise(resolve => setTimeout(resolve, op === 'open' ? 5 : 0));
            return answer(op, body) as never;
        },
        stream: (store: string, op: string, body: unknown, onLine: (line: unknown) => void, signal?: AbortSignal) => {
            expect([store, op]).toEqual(['peer_channel', 'rpc-stream']);
            return new Promise<void>((resolve, reject) => {
                streams.push({ body, onLine, signal, end: error => (error ? reject(error) : resolve()) });
            });
        },
    };
    return { channel, calls, streams };
}

describe('the event channel when coc-server keeps it', () => {
    it('opens first, then queues and dials in the order asked, with the id made here', async () => {
        const { channel, calls } = fake();
        const peers = new FrontPeerChannel('here', '/data', channel);
        const opened = peers.open();
        const queued = peers.send('there', 'note', { a: 1 });
        peers.setPeers([{ identity: 'there', url: 'http://there' }]);
        const queuedAgain = peers.send('there', 'note', 2, { id: 'fixed', coalesceKey: 'k' });
        await opened;
        await peers.share('there', '/tmp/file', 'data', { m: 1 });
        const [id, again] = await Promise.all([queued, queuedAgain]);
        expect(id).toMatch(/^[0-9a-f-]{36}$/);
        expect(again).toBe('fixed');
        expect(calls).toEqual([
            ['open', { identity: 'here', dataDir: '/data' }],
            ['send', { peer: 'there', type: 'note', payloadJson: '{"a":1}', coalesceKey: '', id }],
            ['set-peers', { peers: [{ identity: 'there', url: 'http://there' }] }],
            ['send', { peer: 'there', type: 'note', payloadJson: '2', coalesceKey: 'k', id: 'fixed' }],
            ['share', { peer: 'there', path: '/tmp/file', type: 'data', metaJson: '{"m":1}' }],
        ]);
    });

    it('does not report a send as queued when durable storage rejects it', async () => {
        const { channel } = fake(op => {
            if (op === 'send') {throw new Error('disk full');}
            return null;
        });
        const peers = new FrontPeerChannel('here', '/data', channel);
        await expect(peers.send('there', 'note', {})).rejects.toThrow('disk full');
    });

    it("gives back the peer's answer, and its error as is", async () => {
        const { channel, calls } = fake((op, body) => op !== 'request' ? null
            : body.type === 'ask' ? { result: '{"ok":true}' } : body.type === 'quiet' ? { result: null } : { error: 'server there cannot be reached from here' });
        const peers = new FrontPeerChannel('here', '/data', channel);
        await peers.open();
        expect(await peers.request('there', 'ask', { q: 1 }, 5_000)).toEqual({ ok: true });
        expect(calls.at(-1)).toEqual(['request', { peer: 'there', type: 'ask', payloadJson: '{"q":1}', timeoutMs: 5_000 }]);
        expect(await peers.request('there', 'quiet', null)).toBeUndefined();
        await expect(peers.request('there', 'other', null)).rejects.toThrow('server there cannot be reached from here');
    });

    it('answers the link status from what it last heard, and asks again', async () => {
        const link = { peer: 'there', url: 'http://there', connected: true, supported: true, delivering: true, lastError: '' };
        const { channel, calls } = fake(op => op === 'status' ? [link] : null);
        const peers = new FrontPeerChannel('here', '/data', channel);
        expect(peers.status()).toEqual([]);
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(peers.status()).toEqual([link]);
        expect(calls.filter(([op]) => op === 'status')).toHaveLength(1);
    });

    it("runs a received event's handler for coc-server, and says when it failed", async () => {
        const peers = new FrontPeerChannel('here', '/data', fake().channel);
        const seen: unknown[] = [];
        peers.on<{ n: number }>('note', event => { seen.push(event); return { got: event.payload.n }; });
        peers.on('broken', () => { throw new Error('it broke'); });
        const given: string[] = [];
        peers.onGivenUp('note', event => { given.push(event.id); });
        const registration = peerChannelFrontRegistration({ peerChannel: peers });
        const query = registration.queries!['peer-event'];
        const event = { id: 'e1', type: 'note', payloadJson: '{"n":3}', createdAt: 'now' };
        expect(await query({ sender: 'there', dialedIn: true, event })).toEqual({ result: '{"got":3}' });
        expect(seen).toEqual([{ id: 'e1', type: 'note', payload: { n: 3 }, from: 'there', createdAt: 'now', dialedIn: true }]);
        expect(await query({ sender: 'there', dialedIn: false, event: { ...event, type: 'broken' } })).toEqual({ failed: 'it broke' });
        expect(await query({ sender: 'there', event: { ...event, type: 'unknown' } })).toEqual({ result: null });
        expect(await query({ event })).toBeUndefined();

        await registration.events!['peer-given-up'].handle({ events: JSON.stringify([{ peer: 'there', id: 'e9', type: 'note', createdAt: 'then', reason: 'expired' }]) });
        expect(given).toEqual(['e9']);
        expect(peerChannelFrontRegistration({ peerChannel: undefined })).toEqual({});
    });

    it('runs the calls from other servers that coc-server checked and left to this server', async () => {
        const peers = new FrontPeerChannel('here', '/data', fake().channel);
        const query = peerChannelFrontRegistration({ peerChannel: peers }).queries!['peer-rpc'];
        const call = { path: '/coc.v1.ChatService/GetChat', header: { 'content-type': 'application/json' }, body: 'e30=' };
        await expect(query({ from: 'there', call })).rejects.toThrow('this server is still starting');
        const ran: unknown[] = [];
        peers.answerCalls(async (from, asked) => { ran.push([from, asked]); return { status: 200, header: {}, trailer: {}, body: 'e30=' }; });
        expect(await query({ from: 'there', call })).toEqual({ status: 200, header: {}, trailer: {}, body: 'e30=' });
        expect(ran).toEqual([['there', call]]);
        await expect(query({ call })).rejects.toThrow('malformed rpc call');
        await expect(query({ from: 'there', call: { path: 1 } })).rejects.toThrow('malformed rpc call');
    });

    it('hands PeerService calls on to coc-server, with its refusals', async () => {
        const delivered = toJsonString(PeerServiceDeliverResponseSchema, create(PeerServiceDeliverResponseSchema, { results: [{ id: 'e1', accepted: true, resultJson: '1' }] }));
        const { channel, calls, streams } = fake((op, body) => {
            if (op !== 'rpc') {return null;}
            if (body.method === 'Deliver') {return { response: delivered };}
            return { error: { code: 'failed_precondition', message: 'this server is here, not someone-else' } };
        });
        const client = createClient(PeerService, createRouterTransport(router => { registerFrontPeerService(router, channel); }));
        const answer = await client.deliver({ from: 'there', to: 'here', events: [{ id: 'e1', type: 'note', payloadJson: '1', seq: 1n }] });
        expect(answer.results[0]).toMatchObject({ id: 'e1', accepted: true, resultJson: '1' });
        expect(calls[0][1].method).toBe('Deliver');
        expect(JSON.parse(calls[0][1].request)).toMatchObject({ from: 'there', to: 'here', events: [{ id: 'e1', seq: '1' }] });
        const refused = await client.ack({ peer: 'there', to: 'someone-else', upToSeq: 3n }).catch(error => error);
        expect(ConnectError.from(refused).code).toBe(Code.FailedPrecondition);

        const items = client.stream({ peer: 'there', to: 'here', acceptsRequests: true })[Symbol.asyncIterator]();
        const first = items.next();
        await new Promise(resolve => setTimeout(resolve, 5));
        expect(JSON.parse(streams[0].body.request)).toMatchObject({ peer: 'there', to: 'here', acceptsRequests: true });
        const event = create(PeerEventSchema, { id: 'r1', type: 'ask', from: 'here' });
        streams[0].onLine({ message: toJsonString(PeerServiceStreamResponseSchema, create(PeerServiceStreamResponseSchema, { item: { case: 'heartbeat', value: true } })) });
        streams[0].onLine({ message: toJsonString(PeerServiceStreamResponseSchema, create(PeerServiceStreamResponseSchema, { item: { case: 'request', value: event } })) });
        expect((await first).value.item).toEqual({ case: 'heartbeat', value: true });
        expect((await items.next()).value.item).toMatchObject({ case: 'request', value: { id: 'r1', type: 'ask' } });
        streams[0].onLine({ error: { code: 'invalid_argument', message: 'peer is required' } });
        streams[0].end();
        const ended = await items.next().catch(error => error);
        expect(ConnectError.from(ended)).toMatchObject({ code: Code.InvalidArgument, rawMessage: 'peer is required' });
    });
});

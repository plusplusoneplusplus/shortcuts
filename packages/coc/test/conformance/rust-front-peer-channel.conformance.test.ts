/**
 * The event channel to other servers, which coc-server keeps: PeerService calls
 * that reach it directly and those Node passes on (`?node`: other computers' do)
 * get the same answers, and a call that came twice runs once. Runs with
 * COC_CONFORMANCE_TARGET=rust-front.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChatService, PeerService, ServerService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();

/** One way to the server, for the calling server `from`. */
interface Side { from: string; peers: ReturnType<typeof createCocClient<typeof PeerService>> }

/** One rpc.call event, as PeerRpcTransport sends it. */
const rpcCall = (from: string, id: string, method: string, body: object) => ({
    id, type: 'rpc.call', from, createdAt: '2026-12-24T00:00:00Z', seq: 0n, epoch: '',
    payloadJson: JSON.stringify({ path: `/coc.v1.${method}`, header: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(body)).toString('base64') }),
});

/** A result's JSON as what it says, with an rpc.call answer's body decoded and its length left out. */
function decoded(resultJson: string): unknown {
    const answer = JSON.parse(resultJson) as { body?: unknown; header?: Record<string, unknown> };
    if (typeof answer.body !== 'string') {return answer;}
    const text = Buffer.from(answer.body, 'base64').toString('utf8');
    const { 'content-length': _length, ...header } = answer.header ?? {};
    return { ...answer, header, body: text ? JSON.parse(text) as unknown : null };
}

/** The settled answer of a call, or its error code and message. */
async function settled<T>(call: Promise<T>): Promise<unknown> {
    try { return { ok: await call }; } catch (error) {
        const { code, rawMessage } = error as { code?: number; rawMessage?: string };
        return { code, message: rawMessage };
    }
}

describe.skipIf(why !== undefined)(`Rust front event channel${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: RustFront;
    let identity: string;
    let direct: Side;
    let relayed: Side;

    beforeAll(async () => {
        front = await startRustFront('127.0.0.1');
        const { server } = await createCocClient(ServerService, createCocTransport({ baseUrl: front.url })).getServer({});
        identity = server!.identity;
        const side = (from: string, query: string): Side => ({
            from, peers: createCocClient(PeerService, createCocTransport({ baseUrl: front.url, fetch: (url, init) => fetch(`${String(url)}${query}`, init) })),
        });
        direct = side('peer-direct', '');
        relayed = side('peer-relayed', '?node');
    }, 120_000);

    afterAll(() => front?.close());

    /** An answer with the caller, this server's identity and times written the same way for both ways. */
    function shown(value: unknown, side: Side): unknown {
        const text = JSON.stringify(value, (key, v: unknown) => typeof v === 'bigint' ? v.toString()
            : key === 'resultJson' && typeof v === 'string' && v ? decoded(v) : v);
        return JSON.parse(text.split(identity).join('<identity>').split(side.from).join('<caller>')
            .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>'));
    }

    /** The same calls both ways, answered alike. */
    const same = async (ask: (side: Side) => Promise<unknown>): Promise<unknown> => {
        const [one, other] = await Promise.all([direct, relayed].map(async side => shown(await ask(side), side)));
        expect(other).toEqual(one);
        return one;
    };

    it('answers a call from another server, and refuses calls for someone else or that are not allowed', async () => {
        const read = await same(side => settled(side.peers.deliver({ from: side.from, to: identity, events: [rpcCall(side.from, 'read-1', 'ServerService/GetServer', {})] })));
        const [result] = (read as { ok: { results: { accepted: boolean; resultJson: unknown }[] } }).ok.results;
        expect(result.accepted).toBe(true);
        expect(result.resultJson).toMatchObject({ status: 200, body: { server: { identity: '<identity>' } } });
        // Another server never learns this one's paths.
        const { server } = (result.resultJson as { body: { server: Record<string, unknown> } }).body;
        expect([server.dataDir, server.configFilePath]).toEqual([undefined, undefined]);

        await same(side => settled(side.peers.deliver({ from: side.from, to: 'another-server', events: [rpcCall(side.from, 'elsewhere', 'ServerService/GetServer', {})] })));
        await same(side => settled(side.peers.deliver({ from: side.from, to: identity, events: [rpcCall(side.from, 'forbidden', 'ChatService/DeleteChat', { chatId: 'x' })] })));
        await same(side => settled(side.peers.deliver({ from: side.from, to: identity, events: [{ ...rpcCall(side.from, 'broken', 'ServerService/GetServer', {}), payloadJson: '{' }] })));
        await same(side => settled(side.peers.deliver({ from: side.from, to: identity, events: [{ ...rpcCall(side.from, 'unknown', 'ServerService/GetServer', {}), type: 'no.such.type', payloadJson: '{}' }] })));
    });

    it('runs a changing call that came twice once, and answers the repeat with the first answer', async () => {
        const send = (side: Side, id: string) => side.peers.deliver({
            from: side.from, to: identity, events: [rpcCall(side.from, id, 'ChatService/CreateChat', { text: 'Hello', title: side.from })],
        });
        const statuses = [];
        for (const side of [direct, relayed]) {
            const first = shown(await settled(send(side, 'create-1')), side);
            const again = shown(await settled(send(side, 'create-1')), side);
            expect(again).toEqual(first);
            const [result] = (first as { ok: { results: { accepted: boolean; resultJson: { status: number } }[] } }).ok.results;
            statuses.push([result.accepted, result.resultJson.status]);
        }
        expect(statuses).toEqual([[true, 200], [true, 200]]);
        const { chats } = await createCocClient(ChatService, createCocTransport({ baseUrl: front.url })).listChats({});
        for (const { from } of [direct, relayed]) {expect(chats.filter(chat => chat.title === from)).toHaveLength(1);}
    });

    it('says the same about acks, answers and pieces of data nobody asked for', async () => {
        await same(side => settled(side.peers.ack({ peer: side.from, upToSeq: 5n, to: identity })));
        await same(side => settled(side.peers.answer({ from: side.from, to: identity, result: { id: 'no-such-request', accepted: true, resultJson: '{}' } })));
        await same(side => settled(side.peers.fetch({ peer: side.from, to: identity, id: 'no-such-data', offset: 0n })));
        await same(side => settled(side.peers.put({ from: side.from, to: identity, id: 'no-such-data', offset: 0n, chunk: new Uint8Array([1, 2, 3]) })));
    });
});

/**
 * The event channel to other servers kept by coc-server
 * (COC_STORE_OWNER_PEER_CHANNEL=server) and by Node: the same PeerService
 * calls get the same answers from both, and a call that came twice runs once.
 * Each server is asked as another CoC server would ask it, so the identities
 * in the answers are the only difference. Runs with
 * COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChatService, PeerService, ServerService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();
const OWNERS = { node: {}, server: { COC_STORE_OWNER_PEER_CHANNEL: 'server' } } as const;
type Owner = keyof typeof OWNERS;

interface Side { front: RustFront; identity: string; dataDir: string; peers: ReturnType<typeof createCocClient<typeof PeerService>> }

/** One rpc.call event, as PeerRpcTransport sends it. */
const rpcCall = (id: string, method: string, body: object) => ({
    id, type: 'rpc.call', from: 'peer-x', createdAt: '2026-12-24T00:00:00Z', seq: 0n, epoch: '',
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

/** An answer with this server's own identity, data folder and times written the same way for both. */
function shown(value: unknown, side: Side): unknown {
    const text = JSON.stringify(value, (key, v: unknown) => typeof v === 'bigint' ? v.toString()
        : key === 'resultJson' && typeof v === 'string' && v ? decoded(v) : v);
    return JSON.parse(text.split(side.identity).join('<identity>').split(side.dataDir).join('<data>')
        .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>'));
}

/** The settled answer of a call, or its error code and message. */
async function settled<T>(call: Promise<T>): Promise<unknown> {
    try { return { ok: await call }; } catch (error) {
        const { code, rawMessage } = error as { code?: number; rawMessage?: string };
        return { code, message: rawMessage };
    }
}

describe.skipIf(why !== undefined)(`Rust front event channel${why ? ` [skipped: ${why}]` : ''}`, () => {
    let dir: string;
    const sides = {} as Record<Owner, Side>;

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-peer-channel-')));
        for (const owner of Object.keys(OWNERS) as Owner[]) {
            fs.mkdirSync(path.join(dir, owner));
            fs.writeFileSync(path.join(dir, owner, 'config.yaml'), 'skills:\n  autoUpdate: false\n  defaultSkills: []\n');
        }
        const started = await Promise.all((Object.keys(OWNERS) as Owner[]).map(owner => startRustFront('127.0.0.1', OWNERS[owner], false, path.join(dir, owner))));
        for (const [i, owner] of (Object.keys(OWNERS) as Owner[]).entries()) {
            const transport = createCocTransport({ baseUrl: started[i].url });
            const { server } = await createCocClient(ServerService, transport).getServer({});
            sides[owner] = { front: started[i], identity: server!.identity, dataDir: path.join(dir, owner), peers: createCocClient(PeerService, transport) };
        }
    }, 120_000);

    afterAll(async () => {
        await Promise.all(Object.values(sides).map(side => side.front.kill()));
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    /** The same calls on both servers, answered alike. */
    const same = async (ask: (side: Side) => Promise<unknown>): Promise<unknown> => {
        const [node, server] = await Promise.all([ask(sides.node), ask(sides.server)]);
        const shownNode = shown(node, sides.node);
        expect(shown(server, sides.server)).toEqual(shownNode);
        return shownNode;
    };

    it('answers a call from another server, and refuses calls for someone else or that are not allowed', async () => {
        const read = await same(side => settled(side.peers.deliver({ from: 'peer-x', to: side.identity, events: [rpcCall('read-1', 'ServerService/GetServer', {})] })));
        const [result] = (read as { ok: { results: { accepted: boolean; resultJson: unknown }[] } }).ok.results;
        expect(result.accepted).toBe(true);
        expect(result.resultJson).toMatchObject({ status: 200, body: { server: { identity: '<identity>' } } });
        // Another server never learns this one's paths.
        const { server } = (result.resultJson as { body: { server: Record<string, unknown> } }).body;
        expect([server.dataDir, server.configFilePath]).toEqual([undefined, undefined]);

        await same(side => settled(side.peers.deliver({ from: 'peer-x', to: 'another-server', events: [rpcCall('elsewhere', 'ServerService/GetServer', {})] })));
        await same(side => settled(side.peers.deliver({ from: 'peer-x', to: side.identity, events: [rpcCall('forbidden', 'ChatService/DeleteChat', { chatId: 'x' })] })));
        await same(side => settled(side.peers.deliver({ from: 'peer-x', to: side.identity, events: [{ ...rpcCall('broken', 'ServerService/GetServer', {}), payloadJson: '{' }] })));
        await same(side => settled(side.peers.deliver({ from: 'peer-x', to: side.identity, events: [{ ...rpcCall('unknown', 'ServerService/GetServer', {}), type: 'no.such.type', payloadJson: '{}' }] })));
    });

    it('runs a changing call that came twice once, and answers the repeat with the first answer', async () => {
        const send = (side: Side, id: string) => side.peers.deliver({
            from: 'peer-x', to: side.identity, events: [rpcCall(id, 'ChatService/CreateChat', { text: 'Hello', title: 'Once' })],
        });
        // Each server makes its own chat id, so a server's repeat is compared with its own first answer.
        const statuses = [];
        for (const side of Object.values(sides)) {
            const first = shown(await settled(send(side, 'create-1')), side);
            const again = shown(await settled(send(side, 'create-1')), side);
            expect(again).toEqual(first);
            const [result] = (first as { ok: { results: { accepted: boolean; resultJson: { status: number } }[] } }).ok.results;
            statuses.push([result.accepted, result.resultJson.status]);
        }
        expect(statuses).toEqual([[true, 200], [true, 200]]);
        for (const side of Object.values(sides)) {
            const { chats } = await createCocClient(ChatService, createCocTransport({ baseUrl: side.front.url })).listChats({});
            expect(chats.filter(chat => chat.title === 'Once')).toHaveLength(1);
        }
    });

    it('says the same about acks, answers and pieces of data nobody asked for', async () => {
        await same(side => settled(side.peers.ack({ peer: 'peer-x', upToSeq: 5n, to: side.identity })));
        await same(side => settled(side.peers.answer({ from: 'peer-x', to: side.identity, result: { id: 'no-such-request', accepted: true, resultJson: '{}' } })));
        await same(side => settled(side.peers.fetch({ peer: 'peer-x', to: side.identity, id: 'no-such-data', offset: 0n })));
        await same(side => settled(side.peers.put({ from: 'peer-x', to: side.identity, id: 'no-such-data', offset: 0n, chunk: new Uint8Array([1, 2, 3]) })));
    });
});

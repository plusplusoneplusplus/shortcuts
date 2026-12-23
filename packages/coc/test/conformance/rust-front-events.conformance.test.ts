/**
 * EventService.Watch answered by coc-server (COC_SERVICE_OWNER_EVENT_SERVICE)
 * must send what Node sends, byte for byte and in the same order: over HTTP in
 * both encodings and over the dashboard's WebSocket, also after a reconnect.
 * Each check opens the same stream twice, once with `?node`, which coc-server
 * leaves to Node, and lets the same changes reach both.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { gunzipSync } from 'zlib';
import WebSocket from 'ws';
import { fromJson, toBinary, type JsonValue } from '@bufbuild/protobuf';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCocClient, createCocTransport, ProjectService, WatchRequestSchema } from '@plusplusoneplusplus/coc-api';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();
const METHOD = 'coc.v1.EventService/Watch';

type Transport = 'json' | 'proto' | 'gzip' | 'socket';

/** An open stream: everything it has sent, one entry per message, and how it opened. */
interface Stream { sent: string[]; head: unknown; ended: Promise<void>; close(): void }

function envelope(message: Uint8Array): Buffer {
    const head = Buffer.alloc(5);
    head.writeUInt32BE(message.length, 1);
    return Buffer.concat([head, message]);
}

function overHttp(baseUrl: string, transport: Transport, request: JsonValue, node: boolean): Promise<Stream> {
    const codec = transport === 'proto' ? 'proto' : 'json';
    const body = envelope(codec === 'proto' ? toBinary(WatchRequestSchema, fromJson(WatchRequestSchema, request)) : Buffer.from(JSON.stringify(request)));
    return new Promise((resolve, reject) => {
        const req = http.request(new URL(`/rpc/${METHOD}${node ? '?node' : ''}`, baseUrl), {
            method: 'POST',
            headers: {
                'content-type': `application/connect+${codec}`, 'connect-protocol-version': '1', 'content-length': body.length, origin: 'http://localhost:3000',
                ...(transport === 'gzip' ? { 'connect-accept-encoding': 'gzip' } : {}),
            },
        }, res => {
            const sent: string[] = [];
            let buffer = Buffer.alloc(0);
            res.on('data', (chunk: Buffer) => {
                buffer = Buffer.concat([buffer, chunk]);
                while (buffer.length >= 5 && buffer.length >= 5 + buffer.readUInt32BE(1)) {
                    const end = 5 + buffer.readUInt32BE(1);
                    const message = buffer.subarray(5, end);
                    const text = (buffer[0] & 1 ? gunzipSync(message) : message).toString(codec === 'proto' && !(buffer[0] & 2) ? 'hex' : 'utf-8');
                    sent.push(`${buffer[0]} ${text}`);
                    buffer = buffer.subarray(end);
                }
            });
            res.on('error', () => { /* closed by the test */ });
            const { date: _, connection: _c, 'keep-alive': _k, ...headers } = res.headers;
            resolve({
                sent, head: { status: res.statusCode, headers },
                ended: new Promise(done => res.once('close', () => done())), close: () => req.destroy(),
            });
        });
        req.on('error', reject);
        req.end(body);
    });
}

function overSocket(baseUrl: string, first: string, node: boolean): Promise<Stream> {
    const ws = new WebSocket(`${baseUrl.replace('http', 'ws')}/ws/rpc${node ? '?node' : ''}`, { origin: 'http://localhost:3000' });
    const sent: string[] = [];
    ws.on('message', (data, binary) => { sent.push(`${binary ? 'binary ' : ''}${String(data)}`); });
    const ended = new Promise<void>(done => ws.once('close', (code, reason) => { sent.push(`close ${code} ${String(reason)}`); done(); }));
    return new Promise((resolve, reject) => {
        ws.once('error', reject);
        ws.once('open', () => {
            ws.send(first);
            resolve({ sent, head: ws.protocol, ended, close: () => ws.close() });
        });
    });
}

const until = async (what: string, done: () => boolean) => {
    for (const end = Date.now() + 15_000; !done();) {
        if (Date.now() > end) {throw new Error(`timed out waiting for ${what}`);}
        await new Promise(resolve => setTimeout(resolve, 20));
    }
};

describe.skipIf(why)('EventService.Watch in the Rust front', () => {
    let front: RustFront;
    let dir: string;
    const projects = () => createCocClient(ProjectService, createCocTransport({ baseUrl: front.url }));

    beforeAll(async () => {
        dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-events-')));
        front = await startRustFront('127.0.0.1', { COC_SERVICE_OWNER_EVENT_SERVICE: 'server' });
    }, 90_000);
    afterAll(async () => {
        await front?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    /** The same stream from coc-server and from Node. */
    const open = (transport: Transport, request: JsonValue) => Promise.all([false, true].map(node => transport === 'socket'
        ? overSocket(front.url, JSON.stringify({ method: METHOD, request }), node)
        : overHttp(front.url, transport, request, node)));

    /** Messages of one subscription, whose order is fixed; those of two may cross. */
    const of = (stream: Stream, id: string, proto = false) =>
        stream.sent.filter(message => message.includes(proto ? Buffer.from(`\n${String.fromCharCode(id.length)}${id}`).toString('hex') : `"subscriptionId":"${id}"`));

    let repos = 0;
    const createRepo = async () => {
        const root = path.join(dir, `repo-${repos++}`);
        fs.mkdirSync(root);
        const { repo } = await projects().createRepo({ rootPath: root, name: path.basename(root) });
        return repo!;
    };

    it.each<Transport>(['json', 'proto', 'gzip', 'socket'])('sends the same changes in the same order, also after a reconnect (%s)', async transport => {
        const request = { subscriptions: [{ id: 'all', changes: {} }, { id: 'some', changes: { topics: ['repos', 'nothing', 'projects', 'repos'] } }] };
        const proto = transport === 'proto';
        for (const round of ['first', 'reconnected']) {
            const streams = await open(transport, request);
            const [ours, node] = streams;
            expect(ours.head).toEqual(node.head);
            await until('both to listen', () => streams.every(s => s.sent.length >= 3));
            expect(ours.sent[0]).toBe(node.sent[0]);
            const repo = await createRepo();
            const heard = (s: Stream, count: number) => of(s, 'all', proto).length >= count && of(s, 'some', proto).length >= 3;
            await until(`${round}: a new repo`, () => streams.every(s => heard(s, 3)));
            // Past the second in which changes gather, so both start a new round.
            await new Promise(resolve => setTimeout(resolve, 1_500));
            const before = node.sent.length;
            await projects().deleteRepo({ id: repo.id });
            await until(`${round}: the repo's removal`, () => node.sent.length > before && ours.sent.length >= node.sent.length);
            await new Promise(resolve => setTimeout(resolve, 1_500));
            for (const id of ['all', 'some']) {expect(of(ours, id, proto), `${round}: ${id}`).toEqual(of(node, id, proto));}
            streams.forEach(s => s.close());
        }
    }, 60_000);

    it.each<Transport>(['json', 'proto', 'gzip', 'socket'])('carries the targets Node still serves (%s)', async transport => {
        await createRepo();
        const request = { subscriptions: [
            { id: 'projects', projects: {} }, { id: 'chats', chats: {} }, { id: 'gone', chat: { chatId: 'none' } },
            { id: 'files', files: { repoId: 'none' } }, { id: 'c', changes: { topics: ['git'] } }, { id: 'odd', changes: { topics: ['odd'] } }, { id: 'empty' },
        ] };
        const streams = await open(transport, request);
        const ids = request.subscriptions.map(s => s.id);
        const proto = transport === 'proto';
        await until('every subscription', () => streams.every(s => ids.every(id => of(s, id, proto).length > 0)));
        await new Promise(resolve => setTimeout(resolve, 500));
        for (const id of ids) {expect(of(streams[0], id, proto), id).toEqual(of(streams[1], id, proto));}
        streams.forEach(s => s.close());
    }, 30_000);

    it.each<Transport>(['json', 'proto', 'gzip', 'socket'])('refuses and ends like Node (%s)', async transport => {
        const changes = { topics: ['none'] };
        for (const subscriptions of [
            [], [{ changes }], [{ id: 'a', changes }, { id: 'a', changes }],
            Array.from({ length: 33 }, (_, i) => ({ id: `s${i}`, changes })),
            [{ id: 'é "x"', changes }], [{ id: 'a', chat: { chatId: 'none' } }],
        ]) {
            const streams = await open(transport, { subscriptions });
            await Promise.all(streams.map(s => s.ended));
            expect(streams[0].head).toEqual(streams[1].head);
            expect(streams[0].sent).toEqual(streams[1].sent);
        }
    }, 30_000);

    it('treats what the socket is asked like Node', async () => {
        for (const first of [
            '{', '{}', '[]', 'null', '{"method":7}', '{"method":"no.Such/Method"}', '{"method":"/coc.v1.EventService/Watch"}',
            '{"method":"coc.v1.EventService/Watch","request":{"subscriptions":7}}', '{"method":"coc.v1.EventService/Watch","request":"x"}',
            '{"method":"coc.v1.ServerService/GetServer","request":{}}', '{"method":"coc.v1.ServerService/BatchReads","request":{"reads":[]}}',
        ]) {
            const streams = await Promise.all([false, true].map(node => overSocket(front.url, first, node)));
            await Promise.all(streams.map(s => s.ended));
            expect(streams[0].sent, first).toEqual(streams[1].sent);
        }
    }, 30_000);

    it('leaves a page of another origin to Node, which refuses it', async () => {
        const ws = new WebSocket(`${front.url.replace('http', 'ws')}/ws/rpc`, { origin: 'http://example.com' });
        await expect(new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); })).rejects.toThrow();
    });
});

/**
 * EventService.Watch, which only coc-server answers, over HTTP in both
 * encodings and over the dashboard's WebSocket, also after a reconnect. Each
 * check opens the same stream twice, once with `?node`, as a phone or another
 * computer reaches it: through Node, which passes it on. Both must send the
 * same, byte for byte and in the same order.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import WebSocket from 'ws';
import type { JsonValue } from '@bufbuild/protobuf';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCocClient, createCocTransport, ProjectService } from '@plusplusoneplusplus/coc-api';
import { expectLogged, loggedUpdates } from './answer-log';
import { openBoth, overSocket, until, type Stream, type Transport } from './front-streams';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();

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

    const open = (transport: Transport, request: JsonValue) => openBoth(front.url, transport, request);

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

    it.each<Transport>(['json', 'proto', 'gzip', 'socket'])('carries every other target (%s)', async transport => {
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
        if (transport === 'json') {expectLogged(Object.fromEntries(ids.filter(id => id !== 'projects').map(id => [id, loggedUpdates(of(streams[0], id))])));}
        streams.forEach(s => s.close());
    }, 30_000);

    it('ends when its client stops waiting, like Node', async () => {
        const streams = await open('deadline', { subscriptions: [{ id: 'a', changes: { topics: ['repos'] } }] });
        await Promise.all(streams.map(s => s.ended));
        expect(streams[0].head).toEqual(streams[1].head);
        expect(streams[0].sent).toEqual(streams[1].sent);
        expect(streams[0].sent.at(-1)).toBe('2 {}');
    }, 30_000);

    it.each<Transport>(['json', 'proto', 'gzip', 'socket'])('refuses and ends like Node (%s)', async transport => {
        const changes = { topics: ['none'] };
        const log: string[][] = [];
        for (const subscriptions of [
            [], [{ changes }], [{ id: 'a', changes }, { id: 'a', changes }],
            Array.from({ length: 33 }, (_, i) => ({ id: `s${i}`, changes })),
            [{ id: 'é "x"', changes }], [{ id: 'a', chat: { chatId: 'none' } }],
        ]) {
            const streams = await open(transport, { subscriptions });
            await Promise.all(streams.map(s => s.ended));
            expect(streams[0].head).toEqual(streams[1].head);
            expect(streams[0].sent).toEqual(streams[1].sent);
            log.push(loggedUpdates(streams[0].sent));
        }
        expectLogged(log);
    }, 30_000);

    it('treats what the socket is asked like Node', async () => {
        const log: Record<string, string[]> = {};
        for (const first of [
            '{', '{}', '[]', '{"method":7}', '{"method":"no.Such/Method"}', '{"method":"/coc.v1.EventService/Watch"}',
            '{"method":"coc.v1.EventService/Watch","request":{"subscriptions":7}}', '{"method":"coc.v1.EventService/Watch","request":"x"}',
            '{"method":"coc.v1.ServerService/GetServer","request":{}}', '{"method":"coc.v1.ServerService/BatchReads","request":{"reads":[]}}',
        ]) {
            const streams = await Promise.all([false, true].map(node => overSocket(front.url, first, node)));
            await Promise.all(streams.map(s => s.ended));
            expect(streams[0].sent, first).toEqual(streams[1].sent);
            log[first] = loggedUpdates(streams[0].sent);
        }
        expectLogged(log);
    }, 30_000);

    it('leaves a page of another origin to Node, which refuses it', async () => {
        const ws = new WebSocket(`${front.url.replace('http', 'ws')}/ws/rpc`, { origin: 'http://example.com' });
        await expect(new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); })).rejects.toThrow();
    });
});

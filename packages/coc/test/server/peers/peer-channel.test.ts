/**
 * Two servers' event channels over real HTTP: "home" dials "remote" (like
 * the user's machine reaching a sandbox host), "remote" cannot dial back.
 */

import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRpcHandler } from '../../../src/server/rpc/rpc-handler';
import { registerPeerService } from '../../../src/server/rpc/peer-service';
import { PeerChannel, type PeerEventIn } from '../../../src/server/peers/peer-channel';
import { dialablePeers, type NativeDeadPeerEvent, type NativePeerEvent } from '@plusplusoneplusplus/coc-native';
import { tcpHop } from '../../helpers/tcp-hop';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
    while (cleanups.length) {await cleanups.pop()!();}
});

function tempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-channel-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

/** A PeerService server around `channel`; returns its base URL. */
async function serve(channel: PeerChannel): Promise<{ url: string; close(): Promise<void> }> {
    const handler = createRpcHandler(router => registerPeerService(router, channel));
    const server = http.createServer((req, res) => {
        if (!handler(req, res)) { res.writeHead(404); res.end(); }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    const close = () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });
    return { url: `http://127.0.0.1:${port}`, close };
}

/** A TCP hop whose far end can be switched to another server (another server takes the address). */
async function hop(): Promise<{ url: string; to(target: string): void }> {
    const sockets = new Set<net.Socket>();
    let targetPort = 0;
    const server = net.createServer(client => {
        const upstream = net.connect(targetPort, '127.0.0.1');
        for (const s of [client, upstream]) { sockets.add(s); s.on('close', () => sockets.delete(s)); s.on('error', () => {}); }
        client.pipe(upstream).pipe(client);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>(resolve => { for (const s of sockets) {s.destroy();} server.close(() => resolve()); }));
    const to = (target: string) => {
        targetPort = Number(new URL(target).port);
        for (const s of sockets) {s.destroy();}
    };
    return { url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`, to };
}

function open(identity: string, dataDir: string | null): PeerChannel {
    const channel = new PeerChannel(identity, dataDir);
    cleanups.push(() => channel.close());
    return channel;
}

async function until(what: string, check: () => boolean, ms = 10_000): Promise<void> {
    const start = Date.now();
    while (!check()) {
        if (Date.now() - start > ms) {throw new Error(`timed out waiting for ${what}`);}
        await new Promise(r => setTimeout(r, 20));
    }
}

describe('PeerChannel between two servers', () => {
    it('awaits durable sends in order and drains them before closing', async () => {
        let finish!: (id: string) => void;
        const send = vi.fn()
            .mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; }))
            .mockResolvedValue('second');
        const close = vi.fn(async () => {});
        const channel = new PeerChannel('home', null, () => ({ send, close }) as never);
        const first = channel.send('remote', 'note', 1);
        const second = channel.send('remote', 'note', 2);
        const closed = channel.close();
        await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
        expect(close).not.toHaveBeenCalled();
        finish('first');
        expect(await Promise.all([first, second])).toEqual(['first', 'second']);
        await closed;
        expect(send.mock.calls.map(call => call[2])).toEqual(['1', '2']);
        expect(close).toHaveBeenCalledTimes(1);
        await expect(channel.send('remote', 'note', 3)).rejects.toThrow('closed');
    });

    it('reports a failed durable send without stopping later sends', async () => {
        const send = vi.fn().mockRejectedValueOnce(new Error('disk full')).mockResolvedValue('second');
        const channel = new PeerChannel('home', null, () => ({ send, close: async () => {} }) as never);
        const first = channel.send('remote', 'note', 1);
        const second = channel.send('remote', 'note', 2);
        await expect(first).rejects.toThrow('disk full');
        await expect(second).resolves.toBe('second');
        await channel.close();
    });

    it('does not lose a send that wakes a stream while pending is still being read', async () => {
        let finish!: (events: NativePeerEvent[]) => void;
        const event: NativePeerEvent = { id: 'one', type: 'note', payloadJson: '{}', from: 'home', createdAt: '', seq: 1, epoch: 'e' };
        const pending = vi.fn()
            .mockImplementationOnce(() => new Promise<NativePeerEvent[]>(resolve => { finish = resolve; }))
            .mockResolvedValue([event]);
        const channel = new PeerChannel('home', null, () => ({ pending, send: async () => 'one', close: async () => {} }) as never);
        const abort = new AbortController();
        const stream = channel.stream('remote', 0, 'e', abort.signal, { heartbeatMs: 60_000 });
        cleanups.push(async () => { abort.abort(); await stream.return(undefined); await channel.close(); });
        await stream.next();
        const next = stream.next();
        await vi.waitFor(() => expect(pending).toHaveBeenCalledTimes(1));
        await channel.send('remote', 'note', {});
        finish([]);
        let received: unknown;
        void next.then(item => { received = item.value; });
        await vi.waitFor(() => expect(received).toEqual({ event }));
    });

    it('ends the streams it serves when it closes, so their peers dial again at once', async () => {
        const pending = vi.fn().mockResolvedValue([]);
        const channel = new PeerChannel('home', null, () => ({ pending, close: async () => {} }) as never);
        const abort = new AbortController();
        const stream = channel.stream('remote', 0, 'e', abort.signal, { heartbeatMs: 60_000 });
        cleanups.push(async () => { abort.abort(); await stream.return(undefined); });
        expect((await stream.next()).value).toEqual({ heartbeat: true });
        const next = stream.next();
        await vi.waitFor(() => expect(pending).toHaveBeenCalledTimes(1));
        await channel.close();
        await expect(next).resolves.toEqual({ done: true, value: undefined });
        // One opened after the close ends before its first beat.
        const late = channel.stream('remote', 0, 'e', new AbortController().signal);
        await expect(late.next()).resolves.toEqual({ done: true, value: undefined });
    });

    it('carries events both ways, in order, and answers requests', async () => {
        const remote = open('remote-id', null);
        const home = open('home-id', null);
        const atRemote: Array<PeerEventIn<{ n: number }>> = [];
        const atHome: Array<PeerEventIn<{ n: number }>> = [];
        remote.on<{ n: number }>('ping', e => { atRemote.push(e); });
        remote.on<{ text: string }>('echo', e => ({ echoed: e.payload.text, from: e.from }));
        home.on<{ n: number }>('ping', e => { atHome.push(e); });
        const server = await serve(remote);
        cleanups.push(() => server.close());

        // Queued before any link exists: they wait.
        for (let n = 0; n < 3; n++) {remote.send('home-id', 'ping', { n });}
        for (let n = 0; n < 3; n++) {home.send('remote-id', 'ping', { n });}
        home.setPeers([{ identity: 'remote-id', url: server.url }]);

        await until('remote -> home', () => atHome.length === 3);
        await until('home -> remote', () => atRemote.length === 3);
        expect(atHome.map(e => [e.payload.n, e.from])).toEqual([[0, 'remote-id'], [1, 'remote-id'], [2, 'remote-id']]);
        expect(atRemote.map(e => [e.payload.n, e.from])).toEqual([[0, 'home-id'], [1, 'home-id'], [2, 'home-id']]);

        // A new event reaches the open stream at once.
        remote.send('home-id', 'ping', { n: 3 });
        await until('live event', () => atHome.length === 4);

        await expect(home.request('remote-id', 'echo', { text: 'hi' })).resolves.toEqual({ echoed: 'hi', from: 'home-id' });
        // An unknown type is accepted and dropped, never retried forever.
        await expect(home.request('remote-id', 'nobody-handles-this', {})).resolves.toBeUndefined();
        await expect(home.request('elsewhere', 'echo', {})).rejects.toThrow(/cannot be reached/);
        expect(home.status()).toEqual([expect.objectContaining({ peer: 'remote-id', connected: true, supported: true })]);
    });

    it('retries a failed handler without reordering, and keeps events across a remote restart', async () => {
        const remoteDir = tempDir();
        let remote = open('remote-id', remoteDir);
        const home = open('home-id', tempDir());
        const atHome: number[] = [];
        let failNext = true;
        home.on<{ n: number }>('ping', e => {
            if (failNext) { failNext = false; throw new Error('not yet'); }
            atHome.push(e.payload.n);
        });
        let server = await serve(remote);
        home.setPeers([{ identity: 'remote-id', url: server.url }]);
        remote.send('home-id', 'ping', { n: 1 });
        remote.send('home-id', 'ping', { n: 2 });
        await until('both after a retry', () => atHome.length === 2);
        expect(atHome).toEqual([1, 2]);

        // The remote goes down; what it queues meanwhile is kept on disk.
        await server.close();
        await remote.close();
        remote = open('remote-id', remoteDir);
        remote.send('home-id', 'ping', { n: 3 });
        server = await serve(remote);
        cleanups.push(() => server.close());
        home.setPeers([{ identity: 'remote-id', url: server.url }]);
        await until('event queued while down', () => atHome.length === 3, 20_000);
        expect(atHome).toEqual([1, 2, 3]);
    }, 30_000);

    it('delivers what each side queued during a network drop exactly once, soon after the link is back', async () => {
        const remote = open('remote-id', tempDir());
        const home = open('home-id', tempDir());
        const atHome: number[] = [];
        const atRemote: number[] = [];
        home.on<{ n: number }>('ping', e => { atHome.push(e.payload.n); });
        remote.on<{ n: number }>('ping', e => { atRemote.push(e.payload.n); });
        const server = await serve(remote);
        cleanups.push(() => server.close());
        const link = await tcpHop(server.url);
        cleanups.push(() => link.close());
        home.setPeers([{ identity: 'remote-id', url: link.url }]);
        remote.send('home-id', 'ping', { n: 1 });
        home.send('remote-id', 'ping', { n: 1 });
        await until('before the drop', () => atHome.length === 1 && atRemote.length === 1);

        // The network goes away; both servers keep running and queue.
        await link.cut();
        await until('the link noticed', () => home.status()[0]?.connected === false);
        remote.send('home-id', 'ping', { n: 2 });
        home.send('remote-id', 'ping', { n: 2 });
        // Long enough for the retry wait to grow to its cap.
        await new Promise(r => setTimeout(r, 4_000));
        expect(atHome).toEqual([1]);
        expect(atRemote).toEqual([1]);

        await link.restore();
        const back = Date.now();
        await until('after the drop', () => atHome.length === 2 && atRemote.length === 2, 15_000);
        expect(Date.now() - back).toBeLessThan(12_000);
        // Nothing is delivered twice.
        await new Promise(r => setTimeout(r, 500));
        expect(atHome).toEqual([1, 2]);
        expect(atRemote).toEqual([1, 2]);
    }, 40_000);

    it('lets the server that cannot dial ask the one that holds its stream', async () => {
        const remote = open('remote-id', null);
        const home = open('home-id', null);
        home.on<{ text: string }>('echo', e => ({ echoed: e.payload.text, from: e.from }));
        home.on('fail', () => { throw new Error('no thanks'); });
        const server = await serve(remote);
        cleanups.push(() => server.close());
        // No stream from home yet: refused at once, with the reason.
        await expect(remote.request('home-id', 'echo', { text: 'early' })).rejects.toThrow(/no connection open to this server/);

        home.setPeers([{ identity: 'remote-id', url: server.url }]);
        await until('home holds its stream', () => home.status()[0]?.connected === true);
        await expect(remote.request('home-id', 'echo', { text: 'hi' })).resolves.toEqual({ echoed: 'hi', from: 'remote-id' });
        await expect(remote.request('home-id', 'fail', {})).rejects.toThrow(/no thanks/);
        await expect(remote.request('home-id', 'nobody-handles-this', {})).resolves.toBeUndefined();
    });

    it('refuses a request to a server on an older CoC with an update message, instead of waiting', async () => {
        const remote = open('remote-id', null);
        // An older dialer holds its stream without saying it takes requests.
        const abort = new AbortController();
        const stream = remote.stream('home-id', 0, '', abort.signal);
        cleanups.push(() => abort.abort());
        await stream.next();
        await expect(remote.request('home-id', 'echo', {})).rejects.toThrow(/older CoC.*Update CoC on home-id/);
        // Its queued events still go out on that stream.
        remote.send('home-id', 'ping', { n: 1 });
        const next = await stream.next();
        expect(next.value).toMatchObject({ event: { type: 'ping', epoch: expect.any(String) } });
    });

    it('works the same when both servers can dial each other, each event running once', async () => {
        const a = open('a-id', tempDir());
        const b = open('b-id', tempDir());
        const atA: number[] = [];
        const atB: number[] = [];
        a.on<{ n: number }>('ping', e => { atA.push(e.payload.n); });
        b.on<{ n: number }>('ping', e => { atB.push(e.payload.n); });
        a.on<{ n: number }>('double', e => e.payload.n * 2);
        b.on<{ n: number }>('double', e => e.payload.n * 2);
        const serverA = await serve(a);
        const serverB = await serve(b);
        cleanups.push(() => serverA.close(), () => serverB.close());
        for (let n = 0; n < 5; n++) { a.send('b-id', 'ping', { n }); b.send('a-id', 'ping', { n }); }
        a.setPeers([{ identity: 'b-id', url: serverB.url }]);
        b.setPeers([{ identity: 'a-id', url: serverA.url }]);
        await until('both ways', () => atA.length === 5 && atB.length === 5);
        await until('each delivers its own events', () => a.status()[0]?.delivering === true && b.status()[0]?.delivering === true);
        for (let n = 5; n < 10; n++) { a.send('b-id', 'ping', { n }); b.send('a-id', 'ping', { n }); }
        await until('more both ways', () => atA.length >= 10 && atB.length >= 10);
        await new Promise(r => setTimeout(r, 500));
        const all = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
        expect(atA).toEqual(all);
        expect(atB).toEqual(all);
        await expect(a.request('b-id', 'double', { n: 2 })).resolves.toBe(4);
        await expect(b.request('a-id', 'double', { n: 3 })).resolves.toBe(6);
    }, 30_000);

    it('moves data too large for an event both ways, in pieces, each handled once', async () => {
        const remote = open('remote-id', tempDir());
        const home = open('home-id', tempDir());
        const got: Array<{ at: string; meta: unknown; bytes: Buffer; size: number }> = [];
        const keep = (at: string) => (e: PeerEventIn<{ meta: unknown; path: string; size: number }>) => {
            got.push({ at, meta: e.payload.meta, bytes: fs.readFileSync(e.payload.path), size: e.payload.size });
        };
        home.on('upload', keep('home'));
        remote.on('upload', keep('remote'));
        const server = await serve(remote);
        cleanups.push(() => server.close());
        const dir = tempDir();
        const big = Buffer.alloc(2_500_000 + 7);
        for (let i = 0; i < big.length; i++) {big[i] = (i * 31) % 251;}
        const file = path.join(dir, 'big.bin');
        fs.writeFileSync(file, big);
        // An event can't carry it.
        await expect(home.send('remote-id', 'upload', { data: big.toString('base64') })).rejects.toThrow(/at most 256 KB/);

        // remote can't dial home: home fetches it. home dials remote: it pushes.
        await remote.share('home-id', file, 'upload', { name: 'from-remote' });
        await home.share('remote-id', file, 'upload', { name: 'from-home' });
        // The caller may change its file at once: what was shared is a copy.
        fs.writeFileSync(file, 'changed');
        home.setPeers([{ identity: 'remote-id', url: server.url }]);
        await until('both copies', () => got.length === 2, 20_000);
        await new Promise(r => setTimeout(r, 500));
        expect(got.map(g => [g.at, g.meta, g.size]).sort()).toEqual([['home', { name: 'from-remote' }, big.length], ['remote', { name: 'from-home' }, big.length]]);
        for (const g of got) {expect(g.bytes.equals(big)).toBe(true);}
    }, 30_000);

    it('refuses everything meant for another server when a different one answers at its address, and delivers once the right one is back', async () => {
        const home = open('home-id', null);
        const stranger = open('stranger-id', null);
        const remote = open('remote-id', null);
        const atStranger: unknown[] = [];
        const atRemote: Array<PeerEventIn<{ n: number }>> = [];
        stranger.on('ping', e => { atStranger.push(e); });
        stranger.on('echo', e => { atStranger.push(e); return 'wrong server'; });
        remote.on<{ n: number }>('ping', e => { atRemote.push(e); });
        remote.on<{ text: string }>('echo', e => ({ echoed: e.payload.text }));
        // The stranger took the remote's address; its own queued event for home stays where it is.
        const swap = await hop();
        const strangerServer = await serve(stranger);
        cleanups.push(() => strangerServer.close());
        swap.to(strangerServer.url);
        stranger.send('home-id', 'ping', { n: 9 });
        home.send('remote-id', 'ping', { n: 1 });
        home.setPeers([{ identity: 'remote-id', url: swap.url }]);

        await expect(home.request('remote-id', 'echo', { text: 'hi' }))
            .rejects.toThrow(/this server is stranger-id, not remote-id .*nothing in the call was applied/);
        await until('home tried to deliver', () => (home.status()[0]?.lastError ?? '').includes('not remote-id'));
        expect(atStranger).toEqual([]);

        // The right server is back at the address: the queued event arrives once.
        const remoteServer = await serve(remote);
        cleanups.push(() => remoteServer.close());
        swap.to(remoteServer.url);
        await until('delivered to the right server', () => atRemote.length === 1);
        expect(atRemote.map(e => e.payload.n)).toEqual([1]);
        await expect(home.request('remote-id', 'echo', { text: 'hi' })).resolves.toEqual({ echoed: 'hi' });
        expect(atStranger).toEqual([]);
    });

    it('accepts a call that names no server, as one from an older CoC does', async () => {
        const remote = open('remote-id', null);
        const server = await serve(remote);
        cleanups.push(() => server.close());
        remote.on('count', () => ({ ran: true }));
        const event = { id: 'old-1', type: 'count', payloadJson: '{}', createdAt: '', seq: '0', epoch: '' };
        const res = await fetch(`${server.url}/rpc/coc.v1.PeerService/Deliver`, { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ from: 'home-id', events: [event] }) });
        expect(await res.json()).toEqual({ results: [{ id: 'old-1', accepted: true, resultJson: '{"ran":true}' }] });
        const named = await fetch(`${server.url}/rpc/coc.v1.PeerService/Deliver`, { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ from: 'home-id', to: 'someone-else', events: [{ ...event, id: 'old-2' }] }) });
        expect(named.status).toBe(400);
        expect(await named.json()).toMatchObject({ code: 'failed_precondition', message: expect.stringContaining('this server is remote-id, not someone-else') });
    });

    it('answers a repeated delivery from its record without running the handler again', async () => {
        const remote = open('remote-id', null);
        let runs = 0;
        remote.on('count', () => ({ run: ++runs }));
        const event = { id: 'e1', type: 'count', payloadJson: '{}', from: 'home-id', createdAt: '', seq: 0, epoch: '' };
        const [first, second] = await Promise.all([remote.deliver('home-id', [event]), remote.deliver('home-id', [event])]);
        const third = await remote.deliver('home-id', [event]);
        expect(runs).toBe(1);
        for (const r of [first, second, third]) {expect(r).toEqual([{ id: 'e1', accepted: true, resultJson: '{"run":1}', error: '' }]);}
        // The same id from another sender is another event.
        await remote.deliver('other-id', [event]);
        expect(runs).toBe(2);
    });

    it('tells the listener of its type about each event it gave up on, and outlives one that throws', async () => {
        let giveUp!: (events: NativeDeadPeerEvent[]) => void;
        const channel = new PeerChannel('home', null, (_onEvent, onGivenUp) => { giveUp = onGivenUp; return {} as never; });
        const told: string[] = [];
        channel.onGivenUp('message', event => { told.push(event.id); if (event.id === 'a') {throw new Error('broken');} });
        expect(() => channel.onGivenUp('message', () => {})).toThrow(/already registered/);
        const event = (id: string, type: string) => ({ id, type, peer: 'remote', reason: 'expired' }) as NativeDeadPeerEvent;
        giveUp([event('a', 'message'), event('b', 'other'), event('c', 'message')]);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(told).toEqual(['a', 'c']);
    });

    it('dials only remotes with an identity and a URL, never itself', () => {
        expect(dialablePeers([
            { serverIdentity: 'a', effectiveUrl: 'http://127.0.0.1:1' },
            { serverIdentity: 'a', effectiveUrl: 'http://127.0.0.1:2' },
            { serverIdentity: 'b' },
            { effectiveUrl: 'http://127.0.0.1:3' },
            { serverIdentity: 'self', effectiveUrl: 'http://127.0.0.1:4' },
        ], 'self')).toEqual([{ identity: 'a', url: 'http://127.0.0.1:1' }]);
    });
});

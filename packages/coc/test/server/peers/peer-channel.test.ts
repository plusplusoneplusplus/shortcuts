/**
 * Two servers' event channels over real HTTP: "home" dials "remote" (like
 * the user's machine reaching a sandbox host), "remote" cannot dial back.
 */

import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRpcHandler } from '../../../src/server/rpc/rpc-handler';
import { registerPeerService } from '../../../src/server/rpc/peer-service';
import { PeerChannel, type PeerEventIn } from '../../../src/server/peers/peer-channel';
import { dialablePeers } from '../../../src/server/peers/peer-links';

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
        remote.close();
        remote = open('remote-id', remoteDir);
        remote.send('home-id', 'ping', { n: 3 });
        server = await serve(remote);
        cleanups.push(() => server.close());
        home.setPeers([{ identity: 'remote-id', url: server.url }]);
        await until('event queued while down', () => atHome.length === 3, 20_000);
        expect(atHome).toEqual([1, 2, 3]);
    }, 30_000);

    it('answers a repeated delivery from its record without running the handler again', async () => {
        const remote = open('remote-id', null);
        let runs = 0;
        remote.on('count', () => ({ run: ++runs }));
        const event = { id: 'e1', type: 'count', payloadJson: '{}', from: 'home-id', createdAt: '', seq: 0 };
        const [first, second] = await Promise.all([remote.deliver('home-id', [event]), remote.deliver('home-id', [event])]);
        const third = await remote.deliver('home-id', [event]);
        expect(runs).toBe(1);
        for (const r of [first, second, third]) {expect(r).toEqual([{ id: 'e1', accepted: true, resultJson: '{"run":1}', error: '' }]);}
        // The same id from another sender is another event.
        await remote.deliver('other-id', [event]);
        expect(runs).toBe(2);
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

/** `sandboxes.changed`: a host's chat changes reach the server its sandboxes were made for. */

import * as http from 'http';
import { ServerChangeFeed } from '@plusplusoneplusplus/coc-api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRpcHandler } from '../../../src/server/rpc/rpc-handler';
import { registerPeerService } from '../../../src/server/rpc/peer-service';
import { PeerChannel } from '../../../src/server/peers/peer-channel';
import { registerSandboxChanges, SANDBOXES_CHANGED, signalSandboxOrigins, startSandboxChangeSignals } from '../../../src/server/peers/sandbox-changes';
import type { PeerHandler } from '../../../src/server/peers/peer-channel';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
    vi.useRealTimers();
    while (cleanups.length) {await cleanups.pop()!();}
});

async function until(check: () => boolean, ms = 10_000): Promise<void> {
    const start = Date.now();
    while (!check()) {
        if (Date.now() - start > ms) {throw new Error('timed out');}
        await new Promise(r => setTimeout(r, 20));
    }
}

describe('sandboxes.changed', () => {
    it('signals each origin server once per batch of chat or sandbox record changes in sandboxes hosted for it', () => {
        vi.useFakeTimers();
        const feed = new ServerChangeFeed();
        const send = vi.fn(() => 'id');
        const hostedFor = (ws: string) => ({ 'sandbox-a': 'home-id', 'sandbox-b': 'home-id', 'sandbox-c': 'other-id' } as Record<string, string>)[ws];
        const stop = startSandboxChangeSignals({ feed, channel: { send }, hostedFor });

        feed.notifyItems('chats', 'sandbox-a', ['c1']);
        feed.notifyItems('chats', 'sandbox-b', ['c2']);
        // A record save (a PR state, a removal) signals too.
        feed.notifyIn('sandbox-c', 'sandboxes');
        // Not chats or sandboxes, not a sandbox for another server, or no workspace: nothing.
        feed.notifyIn('sandbox-a', 'git');
        feed.notifyItems('chats', 'ws-mine', ['c4']);
        feed.notify('chats');
        feed.notify('sandboxes');
        expect(send).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1_000);
        expect(send.mock.calls).toEqual([
            ['home-id', SANDBOXES_CHANGED, {}, { coalesceKey: SANDBOXES_CHANGED }],
            ['other-id', SANDBOXES_CHANGED, {}, { coalesceKey: SANDBOXES_CHANGED }],
        ]);

        // Stopped: no more signals.
        stop();
        feed.notifyItems('chats', 'sandbox-a', ['c1']);
        vi.advanceTimersByTime(1_000);
        expect(send).toHaveBeenCalledTimes(2);
    });

    it('signals each origin server once at host start', () => {
        const send = vi.fn(() => 'id');
        signalSandboxOrigins({ send }, ['home-id', undefined, 'other-id', 'home-id']);
        expect(send.mock.calls).toEqual([
            ['home-id', SANDBOXES_CHANGED, {}, { coalesceKey: SANDBOXES_CHANGED }],
            ['other-id', SANDBOXES_CHANGED, {}, { coalesceKey: SANDBOXES_CHANGED }],
        ]);
        // A closed channel is not an error at start.
        expect(() => signalSandboxOrigins({ send: () => { throw new Error('closed'); } }, ['home-id'])).not.toThrow();
    });

    it('re-reads the threads and refreshes thread lists on a signal', async () => {
        let handler: PeerHandler | undefined;
        const notify = vi.fn();
        const hostChanged = vi.fn(async (_from: string) => undefined);
        registerSandboxChanges({ channel: { on: (_type: string, h: PeerHandler) => { handler = h; } } as never, feed: { notify }, hostChanged });
        await handler!({ id: 'e', type: SANDBOXES_CHANGED, payload: {}, from: 'arm-id', createdAt: '' } as never);
        expect(notify).toHaveBeenCalledWith('sandboxes');
        expect(hostChanged).toHaveBeenCalledExactlyOnceWith('arm-id');
    });

    it('keeps one signal waiting while home is away, and a new one once the last was handed over', async () => {
        const remote = new PeerChannel('arm-id', null);
        const home = new PeerChannel('home-id', null);
        cleanups.push(() => remote.close(), () => home.close());
        let reports = 0;
        registerSandboxChanges({ channel: home, feed: { notify: () => undefined }, hostChanged: async () => { reports++; } });
        const handler = createRpcHandler(router => registerPeerService(router, remote));
        const server = http.createServer((req, res) => { if (!handler(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));

        const signal = () => remote.send('home-id', SANDBOXES_CHANGED, {}, { coalesceKey: SANDBOXES_CHANGED });
        expect(await signal()).toBe(await signal());
        home.setPeers([{ identity: 'arm-id', url: `http://127.0.0.1:${(server.address() as { port: number }).port}` }]);
        await until(() => reports === 1);
        signal();
        await until(() => reports === 2);
        await new Promise(r => setTimeout(r, 200));
        expect(reports).toBe(2);
    });
});

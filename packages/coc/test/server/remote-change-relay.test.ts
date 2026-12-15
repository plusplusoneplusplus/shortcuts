import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ChatService, createCocClient, createCocTransport, ServerChangeFeed, startMockCocServer, type MockCocServer } from '@plusplusoneplusplus/coc-api';
import { RemoteChangeRelay } from '../../src/server/sandboxes/remote-change-relay';

function fakeScheduler() {
    const jobs = new Map<string, { run: () => unknown }>();
    return {
        jobs,
        register: (spec: { id: string; run: () => unknown }) => { jobs.set(spec.id, spec); },
        cancel: (id: string) => { jobs.delete(id); },
    };
}

describe('RemoteChangeRelay', () => {
    let remote: MockCocServer;
    let relay: RemoteChangeRelay | undefined;
    beforeAll(async () => { remote = await startMockCocServer({ port: 0, replyDelayMs: 0 }); });
    afterAll(async () => { await remote.close(); });
    afterEach(() => { relay?.stop(); relay = undefined; });

    it('signals sandboxes when the remote connects and when its chats change', async () => {
        const feed = new ServerChangeFeed();
        const scheduler = fakeScheduler();
        relay = new RemoteChangeRelay({ servers: () => [{ id: 'r1', effectiveUrl: remote.url }, { id: 'offline' }], feed, scheduler });
        relay.start();
        expect(relay.relayed()).toEqual(['r1']);
        expect(scheduler.jobs.has('remote-changes:relay')).toBe(true);
        // `synced` on connect re-reads once.
        await vi.waitFor(() => expect(feed.version('sandboxes')).toBe(1));
        await createCocClient(ChatService, createCocTransport({ baseUrl: remote.url }))
            .updateChat({ chat: { id: 'chat-global-1', title: 'Relayed' }, updateMask: { paths: ['title'] } });
        await vi.waitFor(() => expect(feed.version('sandboxes')).toBe(2));
        expect(feed.version('chats')).toBe(0);
    });

    it('follows the server list and stops cleanly', async () => {
        let servers: Array<{ id: string; effectiveUrl?: string }> = [{ id: 'r1', effectiveUrl: remote.url }];
        const scheduler = fakeScheduler();
        relay = new RemoteChangeRelay({ servers: () => servers, feed: new ServerChangeFeed(), scheduler });
        relay.start();
        expect(relay.relayed()).toEqual(['r1']);
        servers = [];
        relay.reconcile();
        expect(relay.relayed()).toEqual([]);
        relay.stop();
        expect(scheduler.jobs.size).toBe(0);
    });

    it('signals on each reconcile for a remote without change signals', async () => {
        const feed = new ServerChangeFeed();
        // An old remote: Watch answers, but the changes subscription ends as invalid_argument.
        const frames = (messages: unknown[]) => {
            const parts = messages.map((m, i) => {
                const json = new TextEncoder().encode(JSON.stringify(m));
                const out = new Uint8Array(5 + json.length);
                out[0] = i === messages.length - 1 ? 2 : 0;
                new DataView(out.buffer).setUint32(1, json.length);
                out.set(json, 5);
                return out;
            });
            const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
            let at = 0;
            for (const p of parts) { all.set(p, at); at += p.length; }
            return all;
        };
        const fetchImpl = vi.fn(async () => new Response(frames([
            { heartbeat: true },
            { subscriptionId: 'changes', ended: { code: 'invalid_argument', message: 'subscription has no target' } },
            {},
        ]), { status: 200, headers: { 'content-type': 'application/connect+json' } }));
        relay = new RemoteChangeRelay({ servers: () => [{ id: 'old', effectiveUrl: 'http://old.test' }], feed, scheduler: fakeScheduler(), fetch: fetchImpl as unknown as typeof fetch });
        relay.start();
        await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
        await new Promise(r => setTimeout(r, 20));
        relay.reconcile();
        relay.reconcile();
        expect(feed.version('sandboxes')).toBe(2);
        expect(fetchImpl).toHaveBeenCalledTimes(1);
    });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectError, Code } from '@connectrpc/connect';
import { resetWatchSockets, watchEvents, watchSocketUrl } from '../../../src/react/api/watchSocket';

class FakeSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static instances: FakeSocket[] = [];
    readyState = FakeSocket.CONNECTING;
    sent: string[] = [];
    onopen?: () => void;
    onmessage?: (event: { data: unknown }) => void;
    onerror?: () => void;
    onclose?: () => void;
    constructor(readonly url: string) { FakeSocket.instances.push(this); }
    send(data: string) { this.sent.push(data); }
    close() { if (this.readyState !== 3) { this.readyState = 3; this.onclose?.(); } }
    open() { this.readyState = FakeSocket.OPEN; this.onopen?.(); }
    frame(data: string) { this.onmessage?.({ data }); }
    refuse() { this.readyState = 3; this.onerror?.(); this.onclose?.(); }
}

function envelope(json: string, flags = 0): Uint8Array {
    const payload = new TextEncoder().encode(json);
    const out = new Uint8Array(5 + payload.length);
    out[0] = flags;
    new DataView(out.buffer).setUint32(1, payload.length);
    out.set(payload, 5);
    return out;
}

function httpWatch(): ReturnType<typeof vi.fn> {
    return vi.fn(async () => {
        const a = envelope('{"subscriptionId":"http","heartbeat":true}');
        const b = envelope('{}', 2);
        const body = new Uint8Array(a.length + b.length);
        body.set(a);
        body.set(b, a.length);
        return new Response(body, { status: 200, headers: { 'content-type': 'application/connect+json' } });
    });
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

describe('watchEvents', () => {
    beforeEach(() => {
        FakeSocket.instances = [];
        resetWatchSockets();
        vi.stubGlobal('WebSocket', FakeSocket);
        (globalThis as { __COC_RPC_WS__?: boolean }).__COC_RPC_WS__ = true;
    });
    afterEach(() => {
        vi.unstubAllGlobals();
        (globalThis as { __COC_RPC_WS__?: boolean }).__COC_RPC_WS__ = false;
    });

    it('builds the socket URL from the server base', () => {
        expect(watchSocketUrl({ apiBase: 'http://127.0.0.1:4001/api' })).toBe('ws://127.0.0.1:4001/ws/rpc');
        expect(watchSocketUrl({ apiBase: 'https://m.test/remote/x/api' })).toBe('wss://m.test/remote/x/ws/rpc');
        (globalThis as { __COC_RPC_WS__?: boolean }).__COC_RPC_WS__ = false;
        expect(watchSocketUrl({ apiBase: 'http://127.0.0.1:4001/api' })).toBeUndefined();
    });

    it('sends the Watch request on the socket and yields its responses', async () => {
        const fetch = httpWatch();
        const abort = new AbortController();
        const seen: unknown[] = [];
        const done = (async () => {
            for await (const res of watchEvents({ apiBase: 'http://127.0.0.1:4001/api', fetch }, { subscriptions: [{ id: 'changes', target: { case: 'changes', value: { topics: ['chats'] } } }] }, abort.signal)) {
                seen.push(res);
            }
        })();
        await tick();
        const socket = FakeSocket.instances[0];
        socket.open();
        expect(JSON.parse(socket.sent[0])).toEqual({
            method: 'coc.v1.EventService/Watch',
            request: { subscriptions: [{ id: 'changes', changes: { topics: ['chats'] } }] },
        });
        socket.frame('m{"subscriptionId":"changes","heartbeat":true}');
        socket.frame('m{"subscriptionId":"changes","changed":{"topic":"chats"},"futureField":1}');
        socket.frame('e{}');
        await done;
        expect(seen).toHaveLength(2);
        expect(seen[0]).toMatchObject({ subscriptionId: 'changes', event: { case: 'heartbeat', value: true } });
        expect(seen[1]).toMatchObject({ event: { case: 'changed' } });
        expect(fetch).not.toHaveBeenCalled();
    });

    it('throws the end frame error as a ConnectError', async () => {
        const run = (async () => {
            for await (const _ of watchEvents({ apiBase: 'http://127.0.0.1:4001/api', fetch: httpWatch() }, {}, new AbortController().signal)) { /* none */ }
        })();
        await tick();
        FakeSocket.instances[0].open();
        FakeSocket.instances[0].frame('e{"error":{"code":"not_found","message":"gone"}}');
        const error = await run.catch(e => e);
        expect(error).toBeInstanceOf(ConnectError);
        expect((error as ConnectError).code).toBe(Code.NotFound);
    });

    it('falls back to the HTTP stream when the server refuses the socket, and stops trying it', async () => {
        const fetch = httpWatch();
        const target = { apiBase: 'http://127.0.0.1:4001/api', fetch };
        const seen: unknown[] = [];
        const run = (async () => {
            for await (const res of watchEvents(target, {}, new AbortController().signal)) {seen.push(res);}
        })();
        await tick();
        FakeSocket.instances[0].refuse();
        await run;
        expect(seen).toEqual([expect.objectContaining({ subscriptionId: 'http' })]);
        expect(fetch).toHaveBeenCalledTimes(1);

        for await (const _ of watchEvents(target, {}, new AbortController().signal)) { /* HTTP again */ }
        expect(FakeSocket.instances).toHaveLength(1);
        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it('a socket that drops after opening is an error, not a fallback', async () => {
        const fetch = httpWatch();
        const run = (async () => {
            for await (const _ of watchEvents({ apiBase: 'http://127.0.0.1:4001/api', fetch }, {}, new AbortController().signal)) { /* none */ }
        })();
        await tick();
        FakeSocket.instances[0].open();
        FakeSocket.instances[0].close();
        await expect(run).rejects.toBeInstanceOf(ConnectError);
        expect(fetch).not.toHaveBeenCalled();
    });

    it('closes the socket when the caller aborts', async () => {
        const abort = new AbortController();
        const run = (async () => {
            for await (const _ of watchEvents({ apiBase: 'http://127.0.0.1:4001/api', fetch: httpWatch() }, {}, abort.signal)) { /* none */ }
        })();
        await tick();
        const socket = FakeSocket.instances[0];
        socket.open();
        abort.abort();
        await run;
        expect(socket.readyState).toBe(3);
    });
});

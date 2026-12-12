// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { subscribeRealtime, setRealtimeSocketFactoryForTests } from '../../../src/react/api/realtimeSocket';

class FakeSocket {
    readyState = 0;
    sent: string[] = [];
    closed = false;
    private listeners: Record<string, ((event: { data?: unknown }) => void)[]> = {};
    constructor(readonly url: string) {}
    addEventListener(type: string, listener: (event: { data?: unknown }) => void) {
        (this.listeners[type] ??= []).push(listener);
    }
    send(data: string) { this.sent.push(data); }
    close() { this.closed = true; }
    fire(type: 'open' | 'close' | 'message', data?: string) {
        if (type === 'open') this.readyState = 1;
        if (type === 'close') this.readyState = 3;
        for (const l of this.listeners[type] ?? []) l({ data });
    }
}

const URL_A = 'ws://a.test/ws';
const URL_B = 'ws://b.test/ws';
const sub = (id: string) => JSON.stringify({ type: 'subscribe-file', filePath: id });
const unsub = (id: string) => JSON.stringify({ type: 'unsubscribe-file', filePath: id });

let sockets: FakeSocket[];
let restore: () => void;

beforeEach(() => {
    vi.useFakeTimers();
    sockets = [];
    restore = setRealtimeSocketFactoryForTests(url => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
    });
});

afterEach(() => {
    restore();
    vi.useRealTimers();
});

describe('subscribeRealtime', () => {
    it('shares one socket per URL and closes it with the last listener', () => {
        const offA1 = subscribeRealtime(URL_A, { onMessage: () => {} });
        const offA2 = subscribeRealtime(URL_A, { onMessage: () => {} });
        const offB = subscribeRealtime(URL_B, { onMessage: () => {} });
        expect(sockets.map(s => s.url)).toEqual([URL_A, URL_B]);
        offA1();
        expect(sockets[0].closed).toBe(false);
        offA2();
        offA2(); // idempotent
        expect(sockets[0].closed).toBe(true);
        offB();
        // A new listener after close opens a fresh socket.
        const offA3 = subscribeRealtime(URL_A, { onMessage: () => {} });
        expect(sockets).toHaveLength(3);
        offA3();
    });

    it('delivers parsed JSON to every listener and drops non-JSON frames', () => {
        const a: unknown[] = [];
        const b: unknown[] = [];
        const offA = subscribeRealtime(URL_A, { onMessage: m => a.push(m) });
        const offB = subscribeRealtime(URL_A, { onMessage: m => b.push(m) });
        sockets[0].fire('message', 'not json');
        sockets[0].fire('message', JSON.stringify({ type: 'x' }));
        expect(a).toEqual([{ type: 'x' }]);
        expect(b).toEqual([{ type: 'x' }]);
        offA();
        offB();
    });

    it('ref-counts subscribe frames: sent once, unsubscribed when the last holder leaves', () => {
        const frames = { subscribe: sub('f'), unsubscribe: unsub('f') };
        const off1 = subscribeRealtime(URL_A, { frames, onMessage: () => {} });
        const offOther = subscribeRealtime(URL_A, { onMessage: () => {} });
        const socket = sockets[0];
        socket.fire('open');
        expect(socket.sent).toEqual([sub('f')]);
        const off2 = subscribeRealtime(URL_A, { frames, onMessage: () => {} });
        expect(socket.sent).toEqual([sub('f')]);
        off1();
        expect(socket.sent).toEqual([sub('f')]);
        off2();
        expect(socket.sent).toEqual([sub('f'), unsub('f')]);
        // A new holder on an open socket subscribes right away.
        const off3 = subscribeRealtime(URL_A, { frames, onMessage: () => {} });
        expect(socket.sent.at(-1)).toBe(sub('f'));
        off3();
        offOther();
    });

    it('reports status, reconnects with backoff and re-sends held frames', () => {
        const status: boolean[] = [];
        const off = subscribeRealtime(URL_A, { frames: { subscribe: sub('f') }, onMessage: () => {}, onStatus: c => status.push(c) });
        sockets[0].fire('open');
        expect(status).toEqual([true]);
        sockets[0].fire('close');
        expect(status).toEqual([true, false]);
        vi.advanceTimersByTime(999);
        expect(sockets).toHaveLength(1);
        vi.advanceTimersByTime(1);
        expect(sockets).toHaveLength(2);
        sockets[1].fire('close');
        vi.advanceTimersByTime(1999);
        expect(sockets).toHaveLength(2);
        vi.advanceTimersByTime(1);
        expect(sockets).toHaveLength(3);
        sockets[2].fire('open');
        expect(sockets[2].sent).toEqual([sub('f')]);
        expect(status.at(-1)).toBe(true);
        // A late listener is told the socket is already connected.
        const late: boolean[] = [];
        const offLate = subscribeRealtime(URL_A, { onMessage: () => {}, onStatus: c => late.push(c) });
        expect(late).toEqual([true]);
        offLate();
        off();
    });

    it('stops reconnecting once nobody listens', () => {
        const off = subscribeRealtime(URL_A, { onMessage: () => {} });
        sockets[0].fire('close');
        off();
        vi.advanceTimersByTime(60_000);
        expect(sockets).toHaveLength(1);
    });
});

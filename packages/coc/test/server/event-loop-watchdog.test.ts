import { EventEmitter } from 'events';
import { afterEach, describe, expect, it } from 'vitest';
import { startEventLoopWatchdog, trackRequest, trackWork, type EventLoopStall } from '../../src/server/logging/event-loop-watchdog';

function busyWait(ms: number): void {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* hold the event loop */ }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function fakeResponse(): EventEmitter {
    return new EventEmitter();
}

describe('event loop watchdog', () => {
    let stop: (() => void) | undefined;
    afterEach(() => { stop?.(); stop = undefined; });

    it('reports a stall and names the request that blocked and the one still waiting', async () => {
        const stalls: EventLoopStall[] = [];
        stop = startEventLoopWatchdog({ intervalMs: 20, stallMs: 100, onStall: s => stalls.push(s) });
        await sleep(30);

        const waiting = fakeResponse();
        trackRequest({ method: 'POST', url: '/rpc/coc.v1.ChatService/ListChats' }, waiting);
        const blocker = fakeResponse();
        trackRequest({ method: 'POST', url: '/rpc/coc.v1.ChatService/GetChat?x=1' }, blocker);
        busyWait(200);
        blocker.emit('finish');
        await sleep(60);

        expect(stalls).toHaveLength(1);
        expect(stalls[0].blockedMs).toBeGreaterThanOrEqual(100);
        expect(stalls[0].inFlight).toBe(1);
        const byName = Object.fromEntries(stalls[0].suspects.map(s => [s.request, s]));
        expect(byName['POST /rpc/coc.v1.ChatService/GetChat']).toMatchObject({ finished: true });
        expect(byName['POST /rpc/coc.v1.ChatService/GetChat'].ms).toBeGreaterThanOrEqual(190);
        expect(byName['POST /rpc/coc.v1.ChatService/ListChats']).toMatchObject({ finished: false });
        waiting.emit('close');
    });

    it('stays quiet without a stall and leaves out requests that finished earlier', async () => {
        const stalls: EventLoopStall[] = [];
        stop = startEventLoopWatchdog({ intervalMs: 20, stallMs: 100, onStall: s => stalls.push(s) });
        const early = fakeResponse();
        trackRequest({ method: 'GET', url: '/api/health' }, early);
        early.emit('finish');
        await sleep(80);
        expect(stalls).toHaveLength(0);

        busyWait(150);
        await sleep(40);
        expect(stalls).toHaveLength(1);
        expect(stalls[0].suspects).toEqual([]);
    });

    it('keeps running until the last server stops it', async () => {
        const stalls: EventLoopStall[] = [];
        const stopA = startEventLoopWatchdog({ intervalMs: 20, stallMs: 100, onStall: s => stalls.push(s) });
        const stopB = startEventLoopWatchdog({ intervalMs: 20, stallMs: 100, onStall: () => { throw new Error('second options ignored'); } });
        stopA();
        stopA();
        await sleep(30);
        busyWait(150);
        await sleep(40);
        expect(stalls).toHaveLength(1);
        stopB();
        busyWait(150);
        await sleep(40);
        expect(stalls).toHaveLength(1);
    });

    it('leaves out Connect streams and names tracked work such as batched reads', async () => {
        const stalls: EventLoopStall[] = [];
        stop = startEventLoopWatchdog({ intervalMs: 20, stallMs: 100, onStall: s => stalls.push(s) });
        await sleep(30);
        const watch = fakeResponse();
        trackRequest({ method: 'POST', url: '/rpc/coc.v1.EventService/Watch', headers: { 'content-type': 'application/connect+json' } }, watch);
        const endRead = trackWork('BatchReads POST /rpc/coc.v1.ChatService/ListChats');
        busyWait(150);
        endRead();
        await sleep(40);
        expect(stalls).toHaveLength(1);
        expect(stalls[0].inFlight).toBe(0);
        expect(stalls[0].suspects.map(s => s.request)).toEqual(['BatchReads POST /rpc/coc.v1.ChatService/ListChats']);
        watch.emit('close');
    });
});

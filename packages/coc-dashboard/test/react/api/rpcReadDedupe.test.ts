import { afterEach, describe, it, expect, vi } from 'vitest';
import { dedupeRpcReads, invalidateRpcReads, READ_REUSE_MS } from '../../../src/react/api/rpcReadDedupe';

const URL_GET = 'http://h/rpc/coc.v1.SettingService/GetSettings';
const json = { 'content-type': 'application/json' };
const init = (body: string, extra: RequestInit = {}): RequestInit => ({ method: 'POST', headers: json, body, ...extra });

function deferredFetch() {
    const pending: Array<(r: Response) => void> = [];
    const fn = vi.fn((_url: string, _init?: RequestInit) => new Promise<Response>(resolve => { pending.push(resolve); }));
    return { fn, resolveAll: (body: string) => pending.splice(0).forEach(r => r(new Response(body, { headers: json }))) };
}

afterEach(() => { vi.useRealTimers(); invalidateRpcReads(); });

describe('dedupeRpcReads', () => {
    it('sends one request for identical concurrent reads and gives each caller its own body', async () => {
        const base = deferredFetch();
        const f = dedupeRpcReads(base.fn);
        const a = f(URL_GET, init('{"scope":1}'));
        const b = f(URL_GET, init('{"scope":1}'));
        expect(base.fn).toHaveBeenCalledTimes(1);
        base.resolveAll('{"ok":true}');
        expect(await (await a).json()).toEqual({ ok: true });
        expect(await (await b).json()).toEqual({ ok: true });
    });

    it('reuses a response that arrived a moment ago, then asks again', async () => {
        vi.useFakeTimers();
        const base = deferredFetch();
        const f = dedupeRpcReads(base.fn);
        const a = f(URL_GET, init('{}'));
        base.resolveAll('{"v":1}');
        await a;
        expect(await (await f(URL_GET, init('{}'))).json()).toEqual({ v: 1 });
        expect(base.fn).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(READ_REUSE_MS + 1);
        f(URL_GET, init('{}'));
        expect(base.fn).toHaveBeenCalledTimes(2);
    });

    it('asks again after a write, a change signal, a refresh body or a failed response', async () => {
        const base = deferredFetch();
        const f = dedupeRpcReads(base.fn);
        const settle = async (body: string, status = 200) => {
            base.resolveAll(body);
            await Promise.resolve();
            await Promise.resolve();
        };
        const first = f(URL_GET, init('{}'));
        await settle('{}');
        await first;
        f('http://h/rpc/coc.v1.SettingService/UpdateSettings', init('{}'));
        f(URL_GET, init('{}'));
        expect(base.fn).toHaveBeenCalledTimes(3);
        await settle('{}');
        await Promise.resolve();
        f(URL_GET, init('{}'));
        expect(base.fn).toHaveBeenCalledTimes(4);
        await settle('{}');
        invalidateRpcReads();
        f(URL_GET, init('{}'));
        expect(base.fn).toHaveBeenCalledTimes(5);
        await settle('{}');
        f(URL_GET, init('{"refresh":true}'));
        f(URL_GET, init('{"refresh":true}'));
        expect(base.fn).toHaveBeenCalledTimes(6);
        base.fn.mockImplementationOnce(async () => new Response('{}', { status: 500, headers: json }));
        await f(URL_GET, init('{"x":1}'));
        f(URL_GET, init('{"x":1}'));
        expect(base.fn).toHaveBeenCalledTimes(8);
    });

    it('keeps different bodies, writes and streams separate', () => {
        const base = deferredFetch();
        const f = dedupeRpcReads(base.fn);
        f(URL_GET, init('{"a":1}'));
        f(URL_GET, init('{"a":2}'));
        f('http://h/rpc/coc.v1.SettingService/UpdateSettings', init('{}'));
        f('http://h/rpc/coc.v1.SettingService/UpdateSettings', init('{}'));
        f('http://h/rpc/coc.v1.EventService/WatchChanges', init('{}'));
        f('http://h/rpc/coc.v1.ChatService/ListChats', { method: 'POST', headers: { 'content-type': 'application/connect+json' }, body: 'x' });
        f('http://h/rpc/coc.v1.ChatService/ListChats', { method: 'POST', headers: { 'content-type': 'application/connect+json' }, body: 'x' });
        expect(base.fn).toHaveBeenCalledTimes(7);
    });

    it('lets one caller abort without cancelling the shared request for the others', async () => {
        const base = deferredFetch();
        const f = dedupeRpcReads(base.fn);
        const ac = new AbortController();
        const a = f(URL_GET, init('{}', { signal: ac.signal }));
        const b = f(URL_GET, init('{}'));
        expect(base.fn.mock.calls[0][1]?.signal).toBeUndefined();
        ac.abort();
        await expect(a).rejects.toBeDefined();
        base.resolveAll('{"v":1}');
        expect(await (await b).json()).toEqual({ v: 1 });
    });
});

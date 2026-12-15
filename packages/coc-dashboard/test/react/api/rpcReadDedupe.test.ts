import { describe, it, expect, vi } from 'vitest';
import { dedupeRpcReads } from '../../../src/react/api/rpcReadDedupe';

const URL_GET = 'http://h/rpc/coc.v1.SettingService/GetSettings';
const json = { 'content-type': 'application/json' };
const init = (body: string, extra: RequestInit = {}): RequestInit => ({ method: 'POST', headers: json, body, ...extra });

function deferredFetch() {
    const pending: Array<(r: Response) => void> = [];
    const fn = vi.fn((_url: string, _init?: RequestInit) => new Promise<Response>(resolve => { pending.push(resolve); }));
    return { fn, resolveAll: (body: string) => pending.splice(0).forEach(r => r(new Response(body, { headers: json }))) };
}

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

    it('sends again once the first response is back (no caching)', async () => {
        const base = deferredFetch();
        const f = dedupeRpcReads(base.fn);
        const a = f(URL_GET, init('{}'));
        base.resolveAll('{}');
        await a;
        f(URL_GET, init('{}'));
        expect(base.fn).toHaveBeenCalledTimes(2);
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

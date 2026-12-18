import { afterEach, describe, it, expect, vi } from 'vitest';
import { CocClient } from '../../../src/react/api/coc-client';
import { dedupeRpcReads, invalidateRpcReads, READ_REUSE_MS, sharedReadCount } from '../../../src/react/api/rpcReadDedupe';

const URL_GET = 'http://h/rpc/coc.v1.SettingService/GetSettings';
const json = { 'content-type': 'application/json' };
const init = (body: string, extra: RequestInit = {}): RequestInit => ({ method: 'POST', headers: json, body, ...extra });

function deferredFetch() {
    const pending: Array<(r: Response) => void> = [];
    const fn = vi.fn((_url: string, _init?: RequestInit) => new Promise<Response>(resolve => { pending.push(resolve); }));
    return { fn, resolveAll: (body: string) => pending.splice(0).forEach(r => r(new Response(body, { headers: json }))) };
}

afterEach(() => { vi.useRealTimers(); invalidateRpcReads(); });

const svc = (name: string, service = 'ChatService') => `http://h/rpc/coc.v1.${service}/${name}`;
const settled = async (base: ReturnType<typeof deferredFetch>, body = '{}') => {
    base.resolveAll(body);
    for (let i = 0; i < 5; i++) {await Promise.resolve();}
};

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

    it('drops a shared entry when its time ends', async () => {
        vi.useFakeTimers();
        const base = deferredFetch();
        const f = dedupeRpcReads(base.fn);
        const before = sharedReadCount();
        for (const [name, body] of [['GetSettings', '{"keys":["a"]}'], ['ListRepos', '{"all":true}'], ['GetServer', '{}']]) {f(svc(name), init(body));}
        await settled(base);
        expect(sharedReadCount()).toBe(before + 3);
        vi.advanceTimersByTime(READ_REUSE_MS + 1);
        expect(sharedReadCount()).toBe(before);
    });

    it('reuses only the allowlisted slow reads; live reads are shared while in flight only', async () => {
        const base = deferredFetch();
        const f = dedupeRpcReads(base.fn);
        for (const name of ['GetChat', 'ListMessages', 'GetQueue', 'ListChats', 'GetStatus', 'ListComments']) {
            f(svc(name), init('{"id":"c1"}'));
            await settled(base);
            f(svc(name), init('{"id":"c1"}'));
        }
        expect(base.fn).toHaveBeenCalledTimes(12);
        base.fn.mockClear();
        for (const [name, body] of [['ListRepos', '{"all":true}'], ['GetServer', '{}'], ['GetSettings', '{"scope":{"kind":"USER"}}'], ['GetExtension', '{"id":"x"}'], ['ListExtensions', '{"kinds":["SKILL"]}']]) {
            f(svc(name), init(body));
            await settled(base);
            f(svc(name), init(body));
        }
        expect(base.fn).toHaveBeenCalledTimes(5);
    });

    it('sends an allowlisted read that asks for live or on-demand data', async () => {
        const base = deferredFetch();
        const f = dedupeRpcReads(base.fn);
        for (const [name, body] of [
            ['GetServer', '{"readMask":{"paths":["data_stats"]}}'],
            ['ListRepos', '{"ids":["r"],"git":true}'],
            ['ListRepos', '{"all":true,"tasks":true}'],
            ['ListRepos', '{"ids":["r"],"badges":true}'],
            ['GetExtension', '{"id":"x","filePath":"SKILL.md"}'],
            ['ListExtensions', '{"checkUpdates":true}'],
            ['ListExtensions', '{"providerQuota":true}'],
            ['GetSettings', '{"scope":{},"unknownOption":true}'],
        ]) {
            base.fn.mockClear();
            f(svc(name), init(body));
            await settled(base);
            f(svc(name), init(body));
            expect(base.fn, `${name} ${body}`).toHaveBeenCalledTimes(2);
        }
    });

    it('a read right after a chat stream event reaches the server', async () => {
        const base = deferredFetch();
        const f = dedupeRpcReads(base.fn);
        f(svc('GetChat'), init('{"id":"c1"}'));
        await settled(base, '{"status":"running"}');
        // chatStream reports the chat finished, then the page refetches
        f(svc('GetChat'), init('{"id":"c1"}'));
        f(svc('ListMessages'), init('{"chatId":"c1"}'));
        expect(base.fn).toHaveBeenCalledTimes(3);
    });

    it('ends the sharing on every mutating Resolve*/Report* call and keeps it for the explicit read-only list', async () => {
        const base = deferredFetch();
        const f = dedupeRpcReads(base.fn);
        const reused = async (name: string, service: string) => {
            f(svc('GetSettings', 'SettingService'), init('{}'));
            await settled(base);
            base.fn.mockClear();
            f(svc(name, service), init('{}'));
            await settled(base);
            base.fn.mockClear();
            f(svc('GetSettings', 'SettingService'), init('{}'));
            const sent = base.fn.mock.calls.length;
            invalidateRpcReads();
            return sent === 0;
        };
        for (const [name, service] of [['ResolveComments', 'ReviewService'], ['ResolveReviewThread', 'ReviewService'], ['ResolveAnything', 'X']]) {
            expect(await reused(name, service), name).toBe(false);
        }
        for (const [name, service] of [['ReportActiveRepo', 'ProjectService'], ['Compare', 'GitService'], ['Diff', 'GitService'], ['SearchChats', 'ChatService'], ['SearchFiles', 'FileService'], ['SearchMessages', 'MessagingService']]) {
            expect(await reused(name, service), name).toBe(true);
        }
    });

    it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('a REST %s ends the sharing; a REST GET does not', async method => {
        const base = deferredFetch();
        const f = dedupeRpcReads(base.fn);
        const rest = vi.fn(async () => new Response('{}', { headers: json }));
        const client = new CocClient({ baseUrl: 'http://h', apiBasePath: '/api', fetch: rest as unknown as typeof fetch });
        f(URL_GET, init('{}'));
        await settled(base);
        await client.request('/x', { method: 'GET' });
        f(URL_GET, init('{}'));
        expect(base.fn).toHaveBeenCalledTimes(1);
        await client.request('/x', { method, body: {} });
        f(URL_GET, init('{}'));
        expect(base.fn).toHaveBeenCalledTimes(2);
    });
});

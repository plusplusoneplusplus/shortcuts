import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ChatService, ProjectService, ServerService, startMockCocServer, type MockCocServer } from '@plusplusoneplusplus/coc-api';
import { createRpcClient } from '../../../src/react/api/rpc';
import { batchReadsSupported, batchRpcReads, resetBatchReadsSupport, setBatchReadsSupported } from '../../../src/react/api/rpcReadBatch';

describe('RPC reads batched into ServerService.BatchReads', () => {
    let server: MockCocServer;
    beforeAll(async () => { server = await startMockCocServer({ port: 0, replyDelayMs: 0 }); });
    afterAll(async () => { await server.close(); });
    afterEach(() => resetBatchReadsSupport());

    /** A fetch that records each request's RPC method and passes it on. */
    function countingFetch() {
        const methods: string[] = [];
        const fetch = (url: string, init?: RequestInit) => {
            methods.push(url.slice(url.indexOf('/rpc/') + '/rpc/'.length));
            return globalThis.fetch(url, init);
        };
        return { methods, fetch };
    }

    const target = (fetch: (url: string, init?: RequestInit) => Promise<Response>) => ({ apiBase: `${server.url}/api`, fetch });

    it('learns support from GetServer, then sends reads started together as one request', async () => {
        const { methods, fetch } = countingFetch();
        const chats = createRpcClient(ChatService, target(fetch));
        const projects = createRpcClient(ProjectService, target(fetch));
        const srv = createRpcClient(ServerService, target(fetch));

        // A server the page called GetServer on is learned from that answer, with no extra probe.
        await srv.getServer({});
        await vi.waitFor(() => expect(batchReadsSupported(server.url)).toBe(true));
        expect(methods).toEqual(['coc.v1.ServerService/GetServer']);

        methods.length = 0;
        const direct = await createRpcClient(ChatService, { apiBase: `${server.url}/api` }).listChats({ pageSize: 3 });
        resetBatchReadsSupport();
        setBatchReadsSupported(server.url, true);
        const [listed, projectList, missing] = await Promise.all([
            chats.listChats({ pageSize: 3 }),
            projects.listRepos({}),
            chats.getChat({ id: 'no-such-chat' }).catch((err: unknown) => err),
        ]);
        expect(methods).toEqual(['coc.v1.ServerService/BatchReads']);
        expect(listed.chats.map(c => c.id)).toEqual(direct.chats.map(c => c.id));
        expect(projectList.repos.length).toBeGreaterThan(0);
        expect(missing).toMatchObject({ code: 5 }); // Code.NotFound, as a direct call answers
    });

    it('asks an unknown server GetServer once on its first reads, then batches', async () => {
        const { methods, fetch } = countingFetch();
        const chats = createRpcClient(ChatService, target(fetch));
        const projects = createRpcClient(ProjectService, target(fetch));

        // Before the server is known: separate requests, plus one GetServer to learn.
        await Promise.all([chats.listChats({ pageSize: 2 }), projects.listRepos({})]);
        await vi.waitFor(() => expect(batchReadsSupported(server.url)).toBe(true));
        expect(methods.sort()).toEqual(['coc.v1.ChatService/ListChats', 'coc.v1.ProjectService/ListRepos', 'coc.v1.ServerService/GetServer']);
        expect(batchReadsSupported(server.url)).toBe(true);

        methods.length = 0;
        // (ListRepos {} answers from the 1 s reuse window, so read other things.)
        await Promise.all([chats.listChats({ pageSize: 3 }), chats.getChat({ id: 'no-such-chat' }).catch(() => undefined)]);
        expect(methods).toEqual(['coc.v1.ServerService/BatchReads']);
    });

    it('does not ask again after a server said no or refused a batch', async () => {
        setBatchReadsSupported(server.url, false);
        const { methods, fetch } = countingFetch();
        const chats = createRpcClient(ChatService, target(fetch));
        await chats.listChats({ pageSize: 1 });
        await vi.waitFor(() => expect(methods.filter(m => m.endsWith('/GetServer'))).toHaveLength(1));
        await chats.listChats({ pageSize: 1 });
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(methods.filter(m => m.endsWith('/GetServer'))).toHaveLength(1);
    });

    it('leaves writes and lone reads as ordinary requests', async () => {
        setBatchReadsSupported(server.url, true);
        const { methods, fetch } = countingFetch();
        const chats = createRpcClient(ChatService, target(fetch));
        await chats.listChats({ pageSize: 1 });
        await chats.updateChat({}).catch(() => undefined);
        expect(methods).toEqual(['coc.v1.ChatService/ListChats', 'coc.v1.ChatService/UpdateChat']);
    });

    it('sends slow health checks separately from quick health and other reads', async () => {
        vi.useFakeTimers();
        const base = 'http://isolated-health.test';
        setBatchReadsSupported(base, true);
        const calls: string[] = [];
        const fetch = batchRpcReads((url, init) => {
            const id = JSON.parse(String(init?.body)).id;
            calls.push(`${url.slice(url.lastIndexOf('/') + 1)}:${id ?? ''}`);
            if (id === 'slow') return new Promise(resolve => setTimeout(() => resolve(new Response('slow')), 10_000));
            return Promise.resolve(new Response('fast'));
        });
        const init = (id: string): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) });
        try {
            const slow = fetch(`${base}/rpc/coc.v1.ServerService/GetRemoteServer`, init('slow'));
            const fast = fetch(`${base}/rpc/coc.v1.ServerService/GetRemoteServer`, init('fast'));
            const other = fetch(`${base}/rpc/coc.v1.SettingService/GetSettings`, init('settings'));
            expect(await (await fast).text()).toBe('fast');
            await vi.advanceTimersByTimeAsync(4);
            expect(await (await other).text()).toBe('fast');
            expect(calls).toEqual(['GetRemoteServer:slow', 'GetRemoteServer:fast', 'GetSettings:settings']);
            await vi.advanceTimersByTimeAsync(9_996);
            expect(await (await slow).text()).toBe('slow');
        } finally { vi.useRealTimers(); }
    });

    it('falls back to separate requests and stops batching when the server refuses the batch', async () => {
        setBatchReadsSupported(server.url, true);
        const methods: string[] = [];
        const fetch = (url: string, init?: RequestInit) => {
            const method = url.slice(url.indexOf('/rpc/') + '/rpc/'.length);
            methods.push(method);
            if (method.endsWith('/BatchReads')) {return Promise.resolve(new Response('not found', { status: 404 }));}
            return globalThis.fetch(url, init);
        };
        const chats = createRpcClient(ChatService, target(fetch));
        const projects = createRpcClient(ProjectService, target(fetch));
        const [listed, projectList] = await Promise.all([chats.listChats({ pageSize: 1 }), projects.listRepos({})]);
        expect(listed.chats.length).toBeLessThanOrEqual(1);
        expect(projectList.repos.length).toBeGreaterThan(0);
        expect(methods[0]).toBe('coc.v1.ServerService/BatchReads');
        expect(methods.slice(1).sort()).toEqual(['coc.v1.ChatService/ListChats', 'coc.v1.ProjectService/ListRepos']);
        expect(batchReadsSupported(server.url)).toBe(false);
    });

    it('rejects only the caller that aborts', async () => {
        setBatchReadsSupported(server.url, true);
        const { fetch } = countingFetch();
        const chats = createRpcClient(ChatService, target(fetch));
        const projects = createRpcClient(ProjectService, target(fetch));
        const abort = new AbortController();
        const gaveUp = chats.listChats({ pageSize: 4 }, { signal: abort.signal }).catch((err: unknown) => err);
        const kept = projects.listRepos({});
        abort.abort();
        expect(await gaveUp).toBeInstanceOf(Error);
        expect((await kept).repos.length).toBeGreaterThan(0);
    });

    it('gets large batched answers gzipped and decodes them', async () => {
        setBatchReadsSupported(server.url, true);
        const flags: number[] = [];
        let accept = '';
        const fetch = async (url: string, init?: RequestInit) => {
            const res = await globalThis.fetch(url, init);
            if (url.endsWith('/BatchReads')) {
                accept = new Headers(init?.headers).get('connect-accept-encoding') ?? '';
                const bytes = new Uint8Array(await res.clone().arrayBuffer());
                for (let at = 0; at + 5 <= bytes.length;) {
                    flags.push(bytes[at]);
                    at += 5 + new DataView(bytes.buffer, at + 1, 4).getUint32(0);
                }
            }
            return res;
        };
        const chats = createRpcClient(ChatService, target(fetch));
        const projects = createRpcClient(ProjectService, target(fetch));
        const direct = await createRpcClient(ChatService, { apiBase: `${server.url}/api` }).listChats({ pageSize: 100, includeDetail: true });
        const [listed] = await Promise.all([chats.listChats({ pageSize: 100, includeDetail: true }), projects.listRepos({})]);
        expect(accept).toBe('gzip');
        expect(listed.chats.map(c => c.id)).toEqual(direct.chats.map(c => c.id));
        // At least one answer was big enough to come back compressed (flag 0x01).
        expect(flags.some(f => (f & 1) === 1)).toBe(true);
    });

    it('asks a server on another origin for no gzip, so older servers allow the batch', async () => {
        setBatchReadsSupported(server.url, true);
        const g = globalThis as { location?: unknown };
        const had = 'location' in g;
        const saved = g.location;
        g.location = { href: 'http://127.0.0.1:1/', origin: 'http://127.0.0.1:1' };
        try {
            let headers: Headers | undefined;
            const fetch = (url: string, init?: RequestInit) => {
                if (url.endsWith('/BatchReads')) {headers = new Headers(init?.headers);}
                return globalThis.fetch(url, init);
            };
            const chats = createRpcClient(ChatService, target(fetch));
            const projects = createRpcClient(ProjectService, target(fetch));
            await Promise.all([chats.listChats({ pageSize: 1 }), projects.listRepos({})]);
            expect(headers).toBeDefined();
            expect(headers!.has('connect-accept-encoding')).toBe(false);
            // Only headers every server's CORS allowlist has.
            const allowed = new Set(['content-type', 'connect-protocol-version', 'connect-timeout-ms', 'authorization']);
            expect([...headers!.keys()].filter(k => !allowed.has(k))).toEqual([]);
        } finally {
            if (had) {g.location = saved;} else {delete g.location;}
        }
    });

    it('sends each read alone when the batch request itself fails (refused preflight, network)', async () => {
        setBatchReadsSupported(server.url, true);
        const methods: string[] = [];
        const fetch = (url: string, init?: RequestInit) => {
            const method = url.slice(url.indexOf('/rpc/') + '/rpc/'.length);
            methods.push(method);
            if (method.endsWith('/BatchReads')) {return Promise.reject(new TypeError('Failed to fetch'));}
            return globalThis.fetch(url, init);
        };
        const chats = createRpcClient(ChatService, target(fetch));
        const projects = createRpcClient(ProjectService, target(fetch));
        const [listed, projectList] = await Promise.all([chats.listChats({ pageSize: 1 }), projects.listRepos({})]);
        expect(listed.chats.length).toBeLessThanOrEqual(1);
        expect(projectList.repos.length).toBeGreaterThan(0);
        expect(methods.slice(1).sort()).toEqual(['coc.v1.ChatService/ListChats', 'coc.v1.ProjectService/ListRepos']);
    });

    it('asks another origin for gzip once its GetServer says its CORS allows it', async () => {
        const g = globalThis as { location?: unknown };
        const had = 'location' in g;
        const saved = g.location;
        g.location = { href: 'http://127.0.0.1:1/', origin: 'http://127.0.0.1:1' };
        try {
            let accept: string | null = null;
            let batches = 0;
            const fetchFor = (advertise: boolean) => async (url: string, init?: RequestInit) => {
                if (url.endsWith('/BatchReads')) {batches++; accept = new Headers(init?.headers).get('connect-accept-encoding');}
                const res = await globalThis.fetch(url, init);
                if (!url.endsWith('/GetServer')) {return res;}
                const body = await res.json() as { server: Record<string, unknown> };
                if (advertise) {body.server.features = { ...(body.server.features as object ?? {}), batchReadsGzip: true };}
                return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
            };
            const readAll = async (fetch: ReturnType<typeof fetchFor>) => {
                await createRpcClient(ServerService, target(fetch)).getServer({});
                await vi.waitFor(() => expect(batchReadsSupported(server.url)).toBe(true));
                const chats = createRpcClient(ChatService, target(fetch));
                const projects = createRpcClient(ProjectService, target(fetch));
                return Promise.all([chats.listChats({ pageSize: 100, includeDetail: true }), projects.listRepos({})]);
            };

            // An older server (no feature): batched, but no gzip header.
            await readAll(fetchFor(false));
            expect(batches).toBe(1);
            expect(accept).toBeNull();

            // A server that says its CORS allows the header (separate fetch: no shared reads).
            const [listed] = await readAll(fetchFor(true));
            expect(accept).toBe('gzip');
            expect(listed.chats.length).toBeGreaterThan(0);
        } finally {
            if (had) {g.location = saved;} else {delete g.location;}
        }
    });
});

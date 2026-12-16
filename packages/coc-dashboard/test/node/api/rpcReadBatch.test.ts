import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ChatService, ProjectService, ServerService, startMockCocServer, type MockCocServer } from '@plusplusoneplusplus/coc-api';
import { createRpcClient } from '../../../src/react/api/rpc';
import { batchReadsSupported, resetBatchReadsSupport, setBatchReadsSupported } from '../../../src/react/api/rpcReadBatch';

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

        // Before the server is known: separate requests.
        await Promise.all([chats.listChats({ pageSize: 2 }), projects.listRepos({})]);
        expect(methods).toEqual(expect.arrayContaining(['coc.v1.ChatService/ListChats', 'coc.v1.ProjectService/ListRepos']));
        expect(batchReadsSupported(server.url)).toBe(false);

        await srv.getServer({});
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(batchReadsSupported(server.url)).toBe(true);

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

    it('leaves writes and lone reads as ordinary requests', async () => {
        setBatchReadsSupported(server.url, true);
        const { methods, fetch } = countingFetch();
        const chats = createRpcClient(ChatService, target(fetch));
        await chats.listChats({ pageSize: 1 });
        await chats.updateChat({}).catch(() => undefined);
        expect(methods).toEqual(['coc.v1.ChatService/ListChats', 'coc.v1.ChatService/UpdateChat']);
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
});

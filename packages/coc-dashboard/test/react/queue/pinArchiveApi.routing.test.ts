/**
 * Chat pin/archive goes to the owning clone's server over ChatService.UpdateChat;
 * pin reorder still uses the clone's CoC client.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface StubClient {
    baseUrl: string;
    processes: {
        setPinOrder: ReturnType<typeof vi.fn>;
    };
}

const stubsByBaseUrl = new Map<string, StubClient>();

function makeStub(baseUrl: string): StubClient {
    return {
        baseUrl,
        processes: {
            setPinOrder: vi.fn(async () => ({ chats: [], groups: [] })),
        },
    };
}

const LOCAL = makeStub('LOCAL');

function clientFor(baseUrl?: string): StubClient {
    if (!baseUrl) return LOCAL;
    let stub = stubsByBaseUrl.get(baseUrl);
    if (!stub) {
        stub = makeStub(baseUrl);
        stubsByBaseUrl.set(baseUrl, stub);
    }
    return stub;
}

function clearStub(stub: StubClient): void {
    for (const fn of Object.values(stub.processes)) fn.mockClear();
}

vi.mock('../../../src/react/api/cocClient', () => ({
    getSpaCocClient: () => LOCAL,
    getCocClientFor: (baseUrl?: string) => clientFor(baseUrl),
    toSpaCocRequestOptions: (options?: unknown) => options ?? {},
    translateSpaCocClientError: (error: unknown) => { throw error; },
}));

import {
    archiveProcess,
    archiveProcesses,
    pinProcess,
    setPinOrder,
    unarchiveProcess,
    unarchiveProcesses,
    unpinProcess,
} from '../../../src/react/queue/hooks/pinArchiveApi';
import {
    registerCloneBaseUrls,
    resetCloneRegistryForTests,
} from '../../../src/react/repos/cloneRegistry';

const REMOTE_WS = 'remote-ws';
const REMOTE_URL = 'http://127.0.0.1:4000';
const LOCAL_WS = 'local-ws';

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
    fetchMock = vi.fn(async () => new Response(JSON.stringify({ chat: { id: 'x' } }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    resetCloneRegistryForTests();
    stubsByBaseUrl.clear();
    clearStub(LOCAL);
    registerCloneBaseUrls([{ workspaceId: REMOTE_WS, baseUrl: REMOTE_URL }]);
});

afterEach(() => {
    vi.unstubAllGlobals();
    resetCloneRegistryForTests();
});

/** Each ChatService.UpdateChat call: the server origin it went to, and the request. */
function updateCalls(): Array<{ origin: string; id: string; fields: Record<string, unknown>; mask: string }> {
    return fetchMock.mock.calls
        .filter(([url]) => String(url).endsWith('/rpc/coc.v1.ChatService/UpdateChat'))
        .map(([url, init]) => {
            const body = JSON.parse(typeof init?.body === 'string' ? init.body : new TextDecoder().decode(init?.body as Uint8Array));
            const { id, ...fields } = body.chat;
            return { origin: String(url).replace('/rpc/coc.v1.ChatService/UpdateChat', ''), id, fields, mask: body.updateMask };
        });
}

describe('pinArchiveApi clone routing', () => {
    it('routes remote chat pin and unpin to the remote server', async () => {
        await pinProcess('proc-1', REMOTE_WS);
        await unpinProcess('proc-1', REMOTE_WS);

        expect(updateCalls()).toEqual([
            { origin: REMOTE_URL, id: 'proc-1', fields: { pinned: true }, mask: 'pinned' },
            { origin: REMOTE_URL, id: 'proc-1', fields: {}, mask: 'pinned' },
        ]);
    });

    it('routes remote chat archive and unarchive to the remote server', async () => {
        await archiveProcess('proc-2', REMOTE_WS);
        await unarchiveProcess('proc-2', REMOTE_WS);

        expect(updateCalls()).toEqual([
            { origin: REMOTE_URL, id: 'proc-2', fields: { archived: true }, mask: 'archived' },
            { origin: REMOTE_URL, id: 'proc-2', fields: {}, mask: 'archived' },
        ]);
    });

    it('archives and unarchives a remote batch one chat at a time on the remote server', async () => {
        await archiveProcesses(['proc-3', 'proc-4'], REMOTE_WS);
        await unarchiveProcesses(['proc-3', 'proc-4'], REMOTE_WS);

        expect(updateCalls().map(c => [c.origin, c.id, c.fields.archived ?? false])).toEqual([
            [REMOTE_URL, 'proc-3', true], [REMOTE_URL, 'proc-4', true],
            [REMOTE_URL, 'proc-3', false], [REMOTE_URL, 'proc-4', false],
        ]);
    });

    it('routes a remote pin reorder to the remote server', async () => {
        const entries = [{ kind: 'chat' as const, id: 'proc-5' }, { kind: 'group' as const, type: 'ralph-session', groupId: 'r1' }];
        await setPinOrder(REMOTE_WS, entries);

        expect(clientFor(REMOTE_URL).processes.setPinOrder).toHaveBeenCalledWith(REMOTE_WS, entries);
        expect(LOCAL.processes.setPinOrder).not.toHaveBeenCalled();
    });

    it('keeps local chat pin/archive actions on this page\'s server', async () => {
        await pinProcess('local-proc', LOCAL_WS);
        await archiveProcess('local-proc', LOCAL_WS);
        await archiveProcesses(['local-proc'], LOCAL_WS);

        expect(updateCalls().map(c => [c.origin, c.mask])).toEqual([['', 'pinned'], ['', 'archived'], ['', 'archived']]);
    });

    it('uses an explicitly given client\'s server', async () => {
        const fetchSpy = vi.fn((url: string, init?: RequestInit) => fetchMock(url, init));
        await pinProcess('owned', LOCAL_WS, { options: { baseUrl: 'https://owner.test', apiBasePath: '/api', fetch: fetchSpy } } as never);
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(updateCalls()).toEqual([{ origin: 'https://owner.test', id: 'owned', fields: { pinned: true }, mask: 'pinned' }]);
    });

    it('rejects with the server\'s message when it refuses', async () => {
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ code: 'not_found', message: 'chat gone not found' }), { status: 404, headers: { 'content-type': 'application/json' } }));
        await expect(pinProcess('gone', LOCAL_WS)).rejects.toThrow('chat gone not found');
    });
});

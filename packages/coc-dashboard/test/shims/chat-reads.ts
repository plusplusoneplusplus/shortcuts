import { CocClient, buildApiUrl, encodePathSegment as encodeSegment } from '../../src/react/api/coc-client';
import { vi } from 'vitest';

// Chat reads go over ChatService, but component tests fake them as
// `client.processes.<op>` (get, listTurns, pinnedTurns, list, summaries, search) or answer
// the old `/api/processes` REST paths through a fetch fake. Route
// `chatReads(client)` to the client's processes methods, which do both.
// Tests of api/chatReads itself call `vi.unmock` on it.
type Rec = Record<string, unknown>;
type Opts = { signal?: AbortSignal; priority?: string };
type ProcessesInternals = { transport: { request(path: string, options?: Rec): Promise<unknown> }; options: { baseUrl: string; apiBasePath: string } };

// Component tests spy on (or fetch-fake) the old `client.processes` methods,
// which the real client no longer has: give every client a test-only
// `processes` object (one per client, so spies stick) whose methods are the
// old `/api/processes` REST requests.
class TestProcessesClient {
    constructor(readonly transport: ProcessesInternals['transport'], readonly options: ProcessesInternals['options']) {}
}
{
    const query = (q?: Rec) => (q ? Object.fromEntries(Object.entries(q).map(([k, v]) => [k, Array.isArray(v) ? (v.length ? v.join(',') : undefined) : v])) : undefined);
    const opts = (o?: Opts) => ({ ...(o?.signal ? { signal: o.signal } : {}), ...(o?.priority ? { priority: o.priority } : {}) });
    const id = (processId: string) => `/processes/${encodeSegment(processId)}`;
    Object.assign(TestProcessesClient.prototype, {
        get(this: ProcessesInternals, processId: string, q?: Rec, o?: Opts) { return this.transport.request(id(processId), { query: query(q), ...opts(o) }); },
        listTurns(this: ProcessesInternals, processId: string, q?: Rec, o?: Opts) { return this.transport.request(`${id(processId)}/turns`, { query: q ? { ...q } : undefined, ...opts(o) }); },
        pinnedTurns(this: ProcessesInternals, processId: string, q?: Rec, o?: Opts) { return this.transport.request(`${id(processId)}/turns/pinned`, { query: q ? { ...q } : undefined, ...opts(o) }); },
        list(this: ProcessesInternals, q?: Rec) { return this.transport.request('/processes', { query: query(q) }); },
        summaries(this: ProcessesInternals, q?: Rec, o?: Opts) { return this.transport.request('/processes/summaries', { query: query(q), ...opts(o) }); },
        search(this: ProcessesInternals, q: Rec, o?: Opts) { return this.transport.request('/processes/search', { query: query(q), ...opts(o) }); },
        // The REST API had no title search: no title matches, and no request, unless a test fakes it.
        searchTitles() { return Promise.resolve([]); },
        streamUrl(this: ProcessesInternals, processId: string, q?: { workspace?: string }) {
            return buildApiUrl(this.options.baseUrl, this.options.apiBasePath, `${id(processId)}/stream`, q);
        },
        create(this: ProcessesInternals, request: Rec) { return this.transport.request('/processes', { method: 'POST', body: request }); },
        sendMessage(this: ProcessesInternals, processId: string, request: Rec, q?: Rec) { return this.transport.request(`${id(processId)}/message`, { method: 'POST', query: q, body: { ...request } }); },
        createPendingMessage(this: ProcessesInternals, processId: string, request: Rec, q?: Rec) { return this.transport.request(`${id(processId)}/pending-messages`, { method: 'POST', query: q, body: { ...request } }); },
    });
    const perClient = new WeakMap<object, TestProcessesClient>();
    Object.defineProperty(CocClient.prototype, 'processes', {
        configurable: true,
        get(this: { transport: ProcessesInternals['transport']; options: ProcessesInternals['options'] }) {
            let processes = perClient.get(this);
            if (!processes) {perClient.set(this, processes = new TestProcessesClient(this.transport, this.options));}
            return processes;
        },
    });
}

vi.mock('../../src/react/api/chatReads', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/chatReads')>();
    return {
        ...actual,
        chatReads: ((client: { processes?: Record<string, unknown> }) => {
            const fake = client.processes;
            return new Proxy({}, {
                get: (_target, prop) => {
                    if (prop === 'then') return undefined;
                    const faked = fake?.[prop as string];
                    if (typeof faked === 'function') return faked.bind(fake);
                    return () => Promise.reject(new Error(`chatReads.${String(prop)} is not faked in this test`));
                },
            });
        }) as unknown as typeof actual.chatReads,
    };
});

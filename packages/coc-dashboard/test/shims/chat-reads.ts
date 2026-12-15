import { ProcessesClient, buildApiUrl, encodePathSegment as encodeSegment } from '@plusplusoneplusplus/coc-client';
import { vi } from 'vitest';

// Chat reads go over ChatService, but component tests fake them as
// `client.processes.<op>` (get, listTurns, pinnedTurns, list, summaries, search) or answer
// the old `/api/processes` REST paths through a fetch fake. Route
// `chatReads(client)` to the client's processes methods, which do both.
// Tests of api/chatReads itself call `vi.unmock` on it.
type Rec = Record<string, unknown>;
type Opts = { signal?: AbortSignal; priority?: string };
type ProcessesInternals = { transport: { request(path: string, options?: Rec): Promise<unknown> }; options: { baseUrl: string; apiBasePath: string } };

// Component tests spy on (or fetch-fake) the old ProcessesClient read methods,
// which the real client no longer has: put them back on the prototype for
// tests only, as the old `/api/processes` REST requests.
{
    const query = (q?: Rec) => (q ? Object.fromEntries(Object.entries(q).map(([k, v]) => [k, Array.isArray(v) ? (v.length ? v.join(',') : undefined) : v])) : undefined);
    const opts = (o?: Opts) => ({ ...(o?.signal ? { signal: o.signal } : {}), ...(o?.priority ? { priority: o.priority } : {}) });
    const id = (processId: string) => `/processes/${encodeSegment(processId)}`;
    Object.assign(ProcessesClient.prototype, {
        get(this: ProcessesInternals, processId: string, q?: Rec, o?: Opts) { return this.transport.request(id(processId), { query: query(q), ...opts(o) }); },
        listTurns(this: ProcessesInternals, processId: string, q?: Rec, o?: Opts) { return this.transport.request(`${id(processId)}/turns`, { query: q ? { ...q } : undefined, ...opts(o) }); },
        pinnedTurns(this: ProcessesInternals, processId: string, q?: Rec, o?: Opts) { return this.transport.request(`${id(processId)}/turns/pinned`, { query: q ? { ...q } : undefined, ...opts(o) }); },
        list(this: ProcessesInternals, q?: Rec) { return this.transport.request('/processes', { query: query(q) }); },
        summaries(this: ProcessesInternals, q?: Rec, o?: Opts) { return this.transport.request('/processes/summaries', { query: query(q), ...opts(o) }); },
        search(this: ProcessesInternals, q: Rec, o?: Opts) { return this.transport.request('/processes/search', { query: query(q), ...opts(o) }); },
        streamUrl(this: ProcessesInternals, processId: string, q?: { workspace?: string }) {
            return buildApiUrl(this.options.baseUrl, this.options.apiBasePath, `${id(processId)}/stream`, q);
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

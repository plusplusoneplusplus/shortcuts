import { vi } from 'vitest';

// MCP sign-ins go over ExtensionService (api/mcpAuth). Component tests fake
// the old `/api/mcp-oauth` REST wire: either fetches (spied global fetch or
// the target's fetch) or `client.request(path)` on the client they hand in.
// Route `mcpAuthApi(target)` to those fetches and `mcpAuthRequest(client)` to
// `client.request` when the client has no `options`. Tests of api/mcpAuth
// itself call `vi.unmock` on this module.
vi.mock('../../src/react/api/mcpAuth', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/mcpAuth')>();
    type Target = { apiBase: string; fetch?: (url: string, init?: RequestInit) => Promise<Response> };
    const rest = (target: Target) => {
        const doFetch = (url: string, init?: RequestInit) => (target.fetch ?? fetch)(url, init);
        const qs = (o?: Record<string, string | undefined>) => {
            const p = new URLSearchParams();
            for (const [k, v] of Object.entries(o ?? {})) {if (v) {p.set(k, v);}}
            const t = p.toString();
            return t ? `?${t}` : '';
        };
        const json = async (url: string, init?: RequestInit) => {
            const res = await doFetch(url, init);
            if (!res.ok) {
                const text = await res.text().catch(() => '');
                throw Object.assign(new Error(text || `HTTP ${res.status}`), { status: res.status });
            }
            return res.json();
        };
        const post = (body?: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
        const item = (id: string) => `${target.apiBase}/mcp-oauth/pending/${encodeURIComponent(id)}`;
        return {
            list: (f?: Record<string, string | undefined>) => json(`${target.apiBase}/mcp-oauth/pending${qs(f)}`),
            get: (id: string, o?: Record<string, string | undefined>) => json(`${item(id)}${qs(o)}`),
            start: (input: unknown) => json(`${target.apiBase}/mcp-oauth/start`, post(input)),
            resolve: (id: string, status: string, error?: string) => json(`${item(id)}/resolve`, post({ status, error })),
            completeAndRetry: (id: string, o?: Record<string, string | undefined>) => json(`${item(id)}/complete-and-retry${qs(o)}`, post()),
            remove: (id: string, o?: Record<string, string | undefined>) => json(`${item(id)}${qs(o)}`, { method: 'DELETE' }),
        };
    };
    return {
        ...actual,
        mcpAuthApi: ((target: Target) => rest(target)) as unknown as typeof actual.mcpAuthApi,
        mcpAuthRequest: ((client: { options?: unknown; request?: (...args: unknown[]) => unknown }) => {
            if (!client.options && typeof client.request === 'function') {return client.request.bind(client);}
            return actual.mcpAuthRequest(client as never);
        }) as unknown as typeof actual.mcpAuthRequest,
    };
});

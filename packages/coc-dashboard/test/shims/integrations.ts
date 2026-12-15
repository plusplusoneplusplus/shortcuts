import { vi } from 'vitest';

// Repo instructions, integration credentials and browser approved sites go
// over SettingService (api/integrations). Component tests fake them the
// REST-era way; route each facade there:
// - repoInstructionsApi: `client.workspaces.getInstructions|updateInstruction|deleteInstruction`
//   fakes on the client handed in, else `client.request` on the old
//   `/workspaces/:id/instructions[/:mode]` paths.
// - integrationCredentialsApi: `client.request('/providers/config')` (GET / PUT).
// - browserSitesApi: fetches to `/api/admin/browser-approved-sites` through
//   the client's fetch (or the global one).
// Tests of api/integrations itself call `vi.unmock` on this module.
vi.mock('../../src/react/api/integrations', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/integrations')>();
    type Fn = (...args: any[]) => Promise<any>;
    type Client = {
        options?: { baseUrl?: string; apiBasePath?: string; fetch?: typeof fetch };
        request?: Fn;
        workspaces?: { getInstructions?: Fn; updateInstruction?: Fn; deleteInstruction?: Fn };
    };
    const enc = encodeURIComponent;
    const view = (d: any) => ({ base: d?.base ?? null, ask: d?.ask ?? null, autopilot: d?.autopilot ?? null });
    return {
        ...actual,
        repoInstructionsApi: ((client: Client) => {
            const ws = client.workspaces;
            const r = (path: string, init?: unknown) => client.request!(path, init);
            const base = (id: string) => `/workspaces/${enc(id)}/instructions`;
            return {
                get: async (id: string) => view(ws?.getInstructions ? await ws.getInstructions(id) : await r(base(id))),
                save: async (id: string, mode: string, content: string) => {
                    if (ws?.updateInstruction) {await ws.updateInstruction(id, mode, { content });}
                    else {await r(`${base(id)}/${enc(mode)}`, { method: 'PUT', body: { content } });}
                    return view({ [mode]: content });
                },
                remove: async (id: string, mode: string) => {
                    if (ws?.deleteInstruction) {await ws.deleteInstruction(id, mode);}
                    else {await r(`${base(id)}/${enc(mode)}`, { method: 'DELETE' });}
                    return view({});
                },
            };
        }) as unknown as typeof actual.repoInstructionsApi,
        integrationCredentialsApi: ((client: Client) => {
            const get = async () => {
                const data = await client.request!('/providers/config');
                return { adoOrgUrl: data?.providers?.ado?.orgUrl ?? '', hasTavilyApiKey: !!data?.providers?.tavily?.hasApiKey };
            };
            return {
                get,
                saveAdoOrgUrl: async (orgUrl: string) => { await client.request!('/providers/config', { method: 'PUT', body: { ado: { orgUrl } } }); return get().catch(() => ({ adoOrgUrl: orgUrl, hasTavilyApiKey: false })); },
                saveTavilyApiKey: async (apiKey: string) => { await client.request!('/providers/config', { method: 'PUT', body: { tavily: { apiKey } } }); return { adoOrgUrl: '', hasTavilyApiKey: true }; },
            };
        }) as unknown as typeof actual.integrationCredentialsApi,
        browserSitesApi: ((client: Client) => {
            const doFetch = (...args: [string, RequestInit?]) => (client.options?.fetch ?? fetch)(...(args.length === 1 ? [args[0]] : args) as [string]);
            const url = `${client.options?.baseUrl ?? ''}${client.options?.apiBasePath ?? '/api'}/admin/browser-approved-sites`;
            return {
                async list() {
                    const res = await doFetch(url);
                    if (!res.ok) {throw new Error(`HTTP ${res.status}`);}
                    const data = await res.json();
                    return Array.isArray(data?.sites) ? data.sites : [];
                },
                async add(siteUrl: string) {
                    const res = await doFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: siteUrl }) });
                    if (!res.ok) {throw new Error(`HTTP ${res.status}`);}
                    const data = await res.json();
                    if (!Array.isArray(data.sites) || typeof data.site !== 'string' || typeof data.added !== 'boolean') {throw new Error('Invalid server response');}
                    return data;
                },
                async remove(site: string) {
                    const res = await doFetch(`${url}/${enc(site)}`, { method: 'DELETE' });
                    if (!res.ok && res.status !== 404) {throw new Error(`HTTP ${res.status}`);}
                    const data = res.ok ? await res.json() : null;
                    return Array.isArray(data?.sites) ? data.sites : null;
                },
            };
        }) as unknown as typeof actual.browserSitesApi,
    };
});

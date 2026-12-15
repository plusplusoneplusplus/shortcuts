import { vi } from 'vitest';

// Terminal session management now travels over the ServerService RPC
// (src/react/api/terminals.ts). Component tests fake a CocClient
// (`workspaces.deleteTerminal`, …) or stub `fetch` with the old REST paths.
// This shim keeps those fakes meaningful: each call goes to the fake client
// method when the client has one, and otherwise to `client.request(<legacy
// path>)`, which reaches the stubbed fetch. A 404 from either counts as "not
// found". Tests of the module itself opt out with
// `vi.unmock('../../src/react/api/terminals')`.
vi.mock('../../src/react/api/terminals', async (importOriginal) => {
    type Client = any;
    const real = await importOriginal<typeof import('../../src/react/api/terminals')>();
    const path = (ws: string, id?: string) =>
        `/workspaces/${encodeURIComponent(ws)}/terminals${id === undefined ? '' : `/${encodeURIComponent(id)}`}`;
    const via = (client: Client, method: string, args: unknown[], legacy: string, init?: { method: string }): Promise<any> => {
        const fn = client?.workspaces?.[method];
        return typeof fn === 'function' ? fn.apply(client.workspaces, args) : client.request(legacy, init);
    };
    return {
        ...real,
        isTerminalNotFound: (err: any) => real.isTerminalNotFound(err) || err?.status === 404,
        terminals: (client: Client) => ({
            async list(ws: string) {
                const body = await via(client, 'listTerminals', [ws], path(ws));
                return Array.isArray(body?.sessions) ? body.sessions : [];
            },
            delete: (ws: string, id: string) => via(client, 'deleteTerminal', [ws, id], path(ws, id), { method: 'DELETE' }),
            restart: (ws: string, id: string) => via(client, 'restartTerminal', [ws, id], `${path(ws, id)}/restart`, { method: 'POST' }),
        }),
    };
});

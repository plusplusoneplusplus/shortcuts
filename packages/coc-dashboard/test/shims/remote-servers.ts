import { vi } from 'vitest';

// The server registry goes over Connect RPC, but most tests fake it through
// the `/api/servers` REST routes. Answer ServerService's remote-server calls by
// calling those routes on the test's fetch; every other call uses the real client.
// Tests of the RPC client itself call `vi.unmock` on this module.
vi.mock('../../src/react/api/rpc', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/rpc')>();
    const { createRemoteServerRestClient } = await import('../helpers/remote-server-rest-shim');
    return {
        ...actual,
        createRpcClient: ((service: { typeName: string }, target?: { apiBase: string; fetch?: (url: string, init?: RequestInit) => Promise<Response> }) =>
            service.typeName === 'coc.v1.ServerService'
                ? { ...actual.createRpcClient(service as never, target), ...createRemoteServerRestClient(target ?? { apiBase: '/api' }) }
                : actual.createRpcClient(service as never, target)) as typeof actual.createRpcClient,
    };
});

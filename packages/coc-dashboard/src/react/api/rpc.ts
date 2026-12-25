/**
 * Connect RPC clients for the dashboard. The CoC server mounts its generated services at `/rpc` beside the REST
 * routes at `/api`, so an RPC base is the REST base without its `/api` suffix: `''` (same origin) for the connected
 * server, the origin for a remote, and the agent-scoped prefix in container mode, whose proxy passes `rpc/` through
 * to the agent's `/rpc`.
 */

import type { DescService } from '@bufbuild/protobuf';
import { ConnectError, type Client, type Interceptor } from '@connectrpc/connect';
import { localLimitTimes } from '@plusplusoneplusplus/coc-shared/coc';
import { createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { browserTimeZone } from '../features/schedules/scheduleClock';
import { getApiBase } from '../utils/config';
import { getCocClientFor } from './cocClient';
import { batchRpcReads } from './rpcReadBatch';
import { dedupeRpcReads } from './rpcReadDedupe';

/** `/api` → `''`, `https://m.test/api` → `https://m.test`, `/api/agent/a1` stays. */
export function rpcBaseFromApiBase(apiBase: string): string {
    const trimmed = apiBase.replace(/\/+$/, '');
    return trimmed.endsWith('/api') ? trimmed.slice(0, -'/api'.length) : trimmed;
}

/** The requests that carry what the user writes to an agent, which is told the user's time zone. */
const WRITES = new Set(['SendMessage', 'CreateChat', 'CreateSandboxThread']);

/** Sends the browser's time zone with the user's messages, and shows the times of limit errors in it. */
const inBrowserZone: Interceptor = next => async req => {
    if (!req.stream && WRITES.has(req.method.name)) {Object.assign(req.message, { timeZone: browserTimeZone() ?? '' });}
    try {
        return await next(req);
    } catch (error) {
        if (!(error instanceof ConnectError)) {throw error;}
        const shown = localLimitTimes(error.rawMessage);
        if (shown === error.rawMessage) {throw error;}
        const local = new ConnectError(shown, error.code, error.metadata, undefined, error.cause);
        local.details = error.details;
        throw local;
    }
};

/** A typed client that reaches the server behind `apiBase` through `fetch`. */
export function createRpcClient<T extends DescService>(
    service: T,
    target: { apiBase: string; fetch?: (url: string, init?: RequestInit) => Promise<Response> } = { apiBase: getApiBase() },
): Client<T> {
    const fetchImpl = target.fetch;
    // Identical concurrent Get*/List* calls share one request (page load fires many),
    // and the rest that start together go to the server as one BatchReads request.
    const reads = dedupeRpcReads(batchRpcReads(fetchImpl), () => fetchImpl ?? globalThis.fetch);
    return createCocClient(service, createCocTransport({
        baseUrl: rpcBaseFromApiBase(target.apiBase),
        // Connect passes a URL string; bind so the scoped admin fetch keeps its selection.
        fetch: ((input, init) => reads(String(input), init)) as typeof fetch,
        interceptors: [inBrowserZone],
    }));
}

/** The RPC target for a server by its REST base URL (`undefined` = the connected server). */
export function rpcTargetForBaseUrl(baseUrl?: string): { apiBase: string; fetch?: (url: string, init?: RequestInit) => Promise<Response> } {
    const { baseUrl: base, apiBasePath, fetch } = getCocClientFor(baseUrl).options;
    return { apiBase: `${base ?? ''}${apiBasePath ?? '/api'}`, fetch };
}

/** The RPC target behind a CocClient: its REST base and its fetch. */
export function rpcTargetOf(client: { options?: { baseUrl?: string; apiBasePath?: string; fetch?: (url: string, init?: RequestInit) => Promise<Response> } }): { apiBase: string; fetch?: (url: string, init?: RequestInit) => Promise<Response> } {
    const { baseUrl, apiBasePath, fetch } = client.options ?? {};
    return { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch };
}

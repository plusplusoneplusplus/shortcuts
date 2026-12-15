/**
 * A server's dashboard runtime config (feature flags, host name, bind
 * address) from ServerService.GetServer (`Server.features`), in the shape the
 * old `GET /api/config/runtime` answered. Servers too old to answer
 * `Server.features` get that route instead.
 */

import { ServerService } from '@plusplusoneplusplus/coc-api';
import type { RuntimeDashboardConfig } from '@plusplusoneplusplus/coc-shared/coc';
import { createRpcClient } from './rpc';

export interface RuntimeConfigTarget {
    /** REST base of the server, for example `/api` or `https://m.test/api`. */
    apiBase: string;
    fetch?: (url: string, init?: RequestInit) => Promise<Response>;
}

export async function fetchRuntimeConfig(target: RuntimeConfigTarget, options: { signal?: AbortSignal } = {}): Promise<RuntimeDashboardConfig> {
    try {
        const { server } = await createRpcClient(ServerService, target).getServer({}, { signal: options.signal });
        if (server?.features) {
            return {
                revision: Number(server.configRevision),
                features: server.features as unknown as RuntimeDashboardConfig['features'],
                hostname: server.name,
                bindAddress: server.bindAddress,
            };
        }
    } catch (error) {
        if (options.signal?.aborted) {throw error;}
    }
    const response = await (target.fetch ?? fetch)(`${target.apiBase.replace(/\/+$/, '')}/config/runtime`, { signal: options.signal });
    if (!response.ok) {throw new Error(`HTTP ${response.status}`);}
    return await response.json() as RuntimeDashboardConfig;
}

/** The runtime config target of a clone-aware `CocClient`: same server, same fetch. */
export function runtimeTargetOf(client: { options: { baseUrl?: string; apiBasePath?: string; fetch?: RuntimeConfigTarget['fetch'] } }): RuntimeConfigTarget {
    const { baseUrl, apiBasePath, fetch } = client.options;
    return { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch };
}

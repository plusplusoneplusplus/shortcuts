/**
 * Provider account quota over ProviderService.ListProviders (`quota`), aimed
 * at the same server (and through the same fetch) as the `CocClient` the caller
 * holds. Answers in the REST-era `/api/agent-providers/quota` shape.
 *
 * A server from before the RPC answered quota ignores `quota` and sends no
 * `quota_updated_at`; for it, read its old quota route instead.
 */

import { ProviderService, createProviderQuotaFacade, type ProvidersQuotaRecord } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import type { AgentProvidersQuotaResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { createRpcClient } from './rpc';

export interface ProviderQuotaApi {
    getAgentProvidersQuota(options?: { force?: boolean; signal?: AbortSignal }): Promise<AgentProvidersQuotaResponse>;
}

export function providerQuotaApi(client: Pick<CocClient, 'options'>): ProviderQuotaApi {
    const { baseUrl, apiBasePath, fetch: clientFetch } = client.options;
    const apiBase = `${baseUrl ?? ''}${apiBasePath ?? '/api'}`;
    const doFetch = clientFetch ?? ((url: string, init?: RequestInit) => fetch(url, init));
    const facade = createProviderQuotaFacade(createRpcClient(ProviderService, { apiBase, fetch: clientFetch }));
    return {
        async getAgentProvidersQuota(options = {}) {
            const answer: ProvidersQuotaRecord = await facade.getAgentProvidersQuota(options);
            if (answer.lastUpdated !== null || answer.providers.length > 0) {return answer as AgentProvidersQuotaResponse;}
            try {
                const res = await doFetch(`${apiBase}/agent-providers/quota${options.force ? '?force=1' : ''}`, options.signal ? { signal: options.signal } : undefined);
                if (res.ok) {return await res.json() as AgentProvidersQuotaResponse;}
            } catch { /* keep the RPC answer */ }
            return answer as AgentProvidersQuotaResponse;
        },
    };
}

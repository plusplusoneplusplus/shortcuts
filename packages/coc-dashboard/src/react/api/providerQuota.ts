/**
 * Provider account quota over ExtensionService.ListExtensions
 * (`provider_quota`), aimed at the same server (and through the same fetch)
 * as the `CocClient` the caller holds, in the dashboard's quota shape.
 */

import { ExtensionKind, ExtensionService } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from './coc-client';
import type { AgentProvidersQuotaResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { createRpcClient } from './rpc';

export interface ProviderQuotaApi {
    getAgentProvidersQuota(options?: { force?: boolean; signal?: AbortSignal }): Promise<AgentProvidersQuotaResponse>;
}

export function providerQuotaApi(client: Pick<CocClient, 'options'>): ProviderQuotaApi {
    const { baseUrl, apiBasePath, fetch: clientFetch } = client.options;
    const rpc = createRpcClient(ExtensionService, { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch: clientFetch });
    return {
        async getAgentProvidersQuota(options = {}) {
            const res = await rpc.listExtensions(
                { kinds: [ExtensionKind.PROVIDER], providerQuota: true, refresh: options.force === true },
                options.signal ? { signal: options.signal } : undefined,
            );
            return {
                providers: res.extensions.flatMap(x => {
                    const quota = x.agentProvider?.quota;
                    if (!quota) {return [];}
                    return [{
                        id: x.id.replace(/^provider:/, ''),
                        quotaTypes: quota.snapshots.map(q => ({
                            type: q.type,
                            isUnlimitedEntitlement: q.unlimited,
                            usedRequests: q.usedRequests,
                            entitlementRequests: q.entitlementRequests,
                            remainingPercentage: q.remainingPercentage,
                            usageAllowedWithExhaustedQuota: q.usageAllowedWithExhaustedQuota,
                            overage: q.overage,
                            ...(q.resetDate ? { resetDate: q.resetDate } : {}),
                        })),
                        ...(quota.error ? { error: quota.error } : {}),
                    }];
                }),
                lastUpdated: res.quotaUpdatedAt || null,
            } as AgentProvidersQuotaResponse;
        },
    };
}

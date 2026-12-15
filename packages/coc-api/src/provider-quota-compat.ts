/**
 * The old provider quota REST read (GET /api/agent-providers/quota) over
 * ProviderService.ListProviders (`quota`), keeping the REST answer's shape so
 * the dashboard's quota views move onto the RPC without changing their shapes.
 * Browser-safe.
 */
import type { Client } from '@connectrpc/connect';
import type { ProviderQuota, ProviderService } from './gen/coc/v1/provider_pb';

/** The REST shapes (coc-client contracts/admin.ts). */
export interface ProviderQuotaTypeRecord {
    type: string;
    isUnlimitedEntitlement: boolean;
    usedRequests: number;
    entitlementRequests: number;
    remainingPercentage: number;
    usageAllowedWithExhaustedQuota: boolean;
    overage: number;
    resetDate?: string;
}
export interface ProviderQuotaRecord {
    id: string;
    quotaTypes: ProviderQuotaTypeRecord[];
    error?: string;
}
export interface ProvidersQuotaRecord {
    providers: ProviderQuotaRecord[];
    lastUpdated: string | null;
}

export interface ProviderQuotaFacade {
    /** Every provider the server checks quota for; `force` reads them live. */
    getAgentProvidersQuota(options?: { force?: boolean; signal?: AbortSignal }): Promise<ProvidersQuotaRecord>;
}

export function providerQuotaRecord(id: string, quota: ProviderQuota): ProviderQuotaRecord {
    return {
        id,
        quotaTypes: quota.snapshots.map(s => ({
            type: s.type,
            isUnlimitedEntitlement: s.unlimited,
            usedRequests: s.usedRequests,
            entitlementRequests: s.entitlementRequests,
            remainingPercentage: s.remainingPercentage,
            usageAllowedWithExhaustedQuota: s.usageAllowedWithExhaustedQuota,
            overage: s.overage,
            ...(s.resetDate ? { resetDate: s.resetDate } : {}),
        })),
        ...(quota.error ? { error: quota.error } : {}),
    };
}

export function createProviderQuotaFacade(rpc: Client<typeof ProviderService>): ProviderQuotaFacade {
    return {
        async getAgentProvidersQuota(options = {}) {
            const res = await rpc.listProviders(
                { includeDisabled: true, statusOnly: true, quota: true, refreshQuota: options.force === true },
                options.signal ? { signal: options.signal } : undefined,
            );
            return {
                providers: res.providers.flatMap(p => p.quota ? [providerQuotaRecord(p.id, p.quota)] : []),
                lastUpdated: res.quotaUpdatedAt || null,
            };
        },
    };
}

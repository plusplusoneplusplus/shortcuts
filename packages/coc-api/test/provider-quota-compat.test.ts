import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProviderService, createCocClient, createCocTransport, createProviderQuotaFacade } from '../src';
import { startMockCocServer, type MockCocServer } from '../src/mock';

describe('createProviderQuotaFacade (provider quota REST shape over ProviderService.ListProviders)', () => {
    let server: MockCocServer;
    beforeAll(async () => { server = await startMockCocServer({ port: 0, replyDelayMs: 0 }); });
    afterAll(async () => { await server.close(); });
    const rpc = () => createCocClient(ProviderService, createCocTransport({ baseUrl: server.url }));

    it('answers only the providers the server checks quota for', async () => {
        const quota = await createProviderQuotaFacade(rpc()).getAgentProvidersQuota({ force: true });
        expect(quota.providers).toEqual([{
            id: 'copilot',
            quotaTypes: [{
                type: 'premium_interactions', isUnlimitedEntitlement: false, usedRequests: 120, entitlementRequests: 300,
                remainingPercentage: 0.6, usageAllowedWithExhaustedQuota: false, overage: 0,
            }],
        }]);
        expect(quota.lastUpdated).toEqual(expect.any(String));
    });

    it('leaves quota out unless asked', async () => {
        const res = await rpc().listProviders({});
        expect(res.providers.some(p => p.quota)).toBe(false);
        expect(res.quotaUpdatedAt).toBe('');
    });
});

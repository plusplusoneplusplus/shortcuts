import { describe, expect, it, vi } from 'vitest';

vi.unmock('../../../src/react/api/providerQuota');
import { providerQuotaApi } from '../../../src/react/api/providerQuota';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const clientWith = (fetch: (url: string, init?: RequestInit) => Promise<Response>) =>
    ({ options: { baseUrl: 'https://m.test', apiBasePath: '/api', fetch } }) as never;
const bodyOf = (init?: RequestInit) => JSON.parse(typeof init?.body === 'string' ? init.body : new TextDecoder().decode(init?.body as Uint8Array));

describe('providerQuotaApi', () => {
    it('reads quota from the provider list on the client\'s server, in the dashboard shape', async () => {
        const fetch = vi.fn(async (_url: string, _init?: RequestInit) => json({
            extensions: [
                { id: 'provider:copilot', agentProvider: { quota: { snapshots: [{ type: 'chat', usedRequests: 3, entitlementRequests: 10, remainingPercentage: 0.7 }] } } },
                { id: 'provider:codex', agentProvider: { quota: { error: 'signed out' } } },
                { id: 'provider:claude', agentProvider: {} },
            ],
            quotaUpdatedAt: '2026-12-14T20:00:00.000Z',
        }));
        const quota = await providerQuotaApi(clientWith(fetch)).getAgentProvidersQuota({ force: true });
        expect(fetch.mock.calls[0][0]).toBe('https://m.test/rpc/coc.v1.ExtensionService/ListExtensions');
        expect(bodyOf(fetch.mock.calls[0][1])).toEqual({ kinds: ['EXTENSION_KIND_PROVIDER'], refresh: true, providerQuota: true });
        expect(quota).toEqual({
            providers: [
                { id: 'copilot', quotaTypes: [{ type: 'chat', isUnlimitedEntitlement: false, usedRequests: 3, entitlementRequests: 10, remainingPercentage: 0.7, usageAllowedWithExhaustedQuota: false, overage: 0 }] },
                { id: 'codex', quotaTypes: [], error: 'signed out' },
            ],
            lastUpdated: '2026-12-14T20:00:00.000Z',
        });
    });
});

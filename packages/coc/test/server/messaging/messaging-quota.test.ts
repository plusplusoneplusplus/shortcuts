import { describe, expect, it } from 'vitest';
import type { AgentProvidersQuotaResponse, ProviderQuotaType } from '@plusplusoneplusplus/coc-shared/coc';
import { formatQuotaReply } from '@plusplusoneplusplus/coc-native';
import { readQuotaReply } from '../../../src/server/messaging/messaging-commands';
import { quotaResultToProviderQuotaTypes } from '../../../src/server/agent-providers/quota-cache';

function quota(type: string, remainingPercentage: number, resetDate?: string): ProviderQuotaType {
    return {
        type, remainingPercentage, resetDate, isUnlimitedEntitlement: false,
        usedRequests: 100 * (1 - remainingPercentage), entitlementRequests: 100,
        usageAllowedWithExhaustedQuota: false, overage: 0,
    };
}

function data(quotaTypes: ProviderQuotaType[]): AgentProvidersQuotaResponse {
    return { lastUpdated: '2026-10-01T00:00:00Z', providers: [{ id: 'codex', quotaTypes }] };
}

describe('messaging quota replies', () => {
    it.each(['codex', 'claude'] as const)('reports both normalized %s windows with their own remaining and resets', id => {
        const { type: _fiveHourType, ...fiveHour } = quota('five_hour', 0.72, '2026-10-06T18:00:00Z');
        const { type: _sevenDayType, ...sevenDay } = quota('seven_day', 0.19, '2026-10-12T00:00:00Z');
        const quotaTypes = quotaResultToProviderQuotaTypes({ quotaSnapshots: { five_hour: fiveHour, seven_day: sevenDay } });
        const response = { ...data(quotaTypes), providers: [{ id, quotaTypes }] };
        const before = JSON.stringify(response);
        expect(formatQuotaReply(response, Date.parse('2026-10-06T13:20:00Z'))).toBe(
            `${id}: 72% left (5h, resets in 5h); 19% left (7d, resets in 5d)`);
        expect(JSON.stringify(response)).toBe(before);
    });

    it('shares the formatter for successful reads, including cached snapshots', async () => {
        const response = data([quota('five_hour', 0.72), quota('seven_day', 0.19)]);
        expect(await readQuotaReply(async () => response)).toBe('codex: 72% left (5h); 19% left (7d)');
    });

    it('preserves unavailable replies without exposing errors', async () => {
        expect(formatQuotaReply(undefined, 0)).toBe('Quota data is unavailable.');
        expect(formatQuotaReply(null, 0)).toBe('Quota data is unavailable.');
        expect(formatQuotaReply({ lastUpdated: null, providers: [] }, 0)).toBe('Quota data is unavailable.');
        expect(await readQuotaReply(undefined)).toBe('Quota data is unavailable.');
        expect(await readQuotaReply(async () => null)).toBe('Quota data is unavailable.');
        expect(await readQuotaReply(async () => { throw new Error('private'); })).toBe('Quota data is unavailable.');
    });
});

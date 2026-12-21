/** The Claude session capability through the addon: quota windows and context snapshots. */

import { describe, expect, it } from 'vitest';
import {
    claudeAccountInfoQuota,
    claudeContextSnapshot,
    claudeOAuthUsageQuota,
    claudeRateLimitQuota,
    loadNativeClaudeSession,
} from '../src/claude-session';

describe('Claude session capability', () => {
    it('maps a rate-limit event, leaving resetDate out when there is none', () => {
        expect(claudeRateLimitQuota({ status: 'rejected' })).toEqual({
            claude: {
                isUnlimitedEntitlement: false,
                entitlementRequests: 100,
                usedRequests: 100,
                usageAllowedWithExhaustedQuota: false,
                remainingPercentage: 0,
                overage: 0,
            },
        });
        expect('resetDate' in claudeRateLimitQuota({}).claude!).toBe(false);
        expect(claudeRateLimitQuota({ rateLimitType: 'five_hour', utilization: 50, resetsAt: 1_780_000_000 }).five_hour!.resetDate)
            .toBe(new Date(1_780_000_000_000).toISOString());
    });

    it('keys account info and OAuth usage windows', () => {
        expect(Object.keys(claudeAccountInfoQuota({ apiProvider: 'bedrock' }))).toEqual(['bedrock']);
        expect(Object.keys(claudeOAuthUsageQuota({ seven_day: { utilization: 1 }, five_hour: { utilization: 2 } })))
            .toEqual(['five_hour', 'seven_day']);
        expect(claudeOAuthUsageQuota({})).toEqual({});
    });

    it('reads context numbers and answers undefined for a reply without any', () => {
        expect(claudeContextSnapshot({ maxTokens: 200_000, totalTokens: 1_000, systemPromptSections: [{ tokens: 5 }] }))
            .toEqual({ tokenLimit: 200_000, currentTokens: 1_000, systemTokens: 5 });
        expect(claudeContextSnapshot({ maxTokens: 0 })).toBeUndefined();
        expect(claudeContextSnapshot(undefined)).toBeUndefined();
    });

    it('rejects text that is not JSON', () => {
        expect(() => loadNativeClaudeSession().claudeContextSnapshot('{')).toThrow('context usage is not JSON');
        expect(() => loadNativeClaudeSession().claudeRateLimitQuota('nope')).toThrow('rate limit info is not JSON');
    });
});

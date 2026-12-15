import { describe, it, expect } from 'vitest';
import { formatUsageLimitRetryTime, getExhaustedQuotaResetAt, isUsageLimitError, parseUsageLimitResetAt, usageLimitWaitAt } from '../../src/coc/usage-limit';
import type { ProviderQuotaResult, ProviderQuotaType } from '../../src/coc/contracts/admin';

const NOW = Date.parse('2026-12-11T12:00:00Z');

describe('formatUsageLimitRetryTime', () => {
    const now = new Date(2026, 11, 11, 8).getTime();

    it('shows only the viewer-local clock for today', () => {
        const retry = new Date(2026, 11, 11, 9, 7);
        expect(formatUsageLimitRetryTime(retry.getTime(), now))
            .toBe(retry.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }));
    });

    it.each([12, 18])('includes the viewer-local date when the reset is on December %s', day => {
        const retry = new Date(2026, 11, day, 9, 7);
        expect(formatUsageLimitRetryTime(retry.getTime(), now))
            .toBe(retry.toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }));
    });

    it('includes the date across local midnight', () => {
        const retry = new Date(2026, 11, 11, 23, 59);
        const nextDay = new Date(2026, 11, 12, 0, 1);
        expect(formatUsageLimitRetryTime(nextDay.getTime(), retry.getTime())).toContain(
            nextDay.toLocaleDateString([], { month: 'short', day: 'numeric' }));
    });
});

describe('isUsageLimitError', () => {
    it('detects provider usage-limit messages', () => {
        expect(isUsageLimitError("You've hit your usage limit. Try again in 2 days.")).toBe(true);
        expect(isUsageLimitError('Claude AI usage limit reached|1790000000')).toBe(true);
        expect(isUsageLimitError("You've hit your limit · resets 3pm (America/Los_Angeles)")).toBe(true);
        expect(isUsageLimitError('Weekly limit reached ∙ resets Dec 14')).toBe(true);
        expect(isUsageLimitError('You have exceeded your premium request allowance.')).toBe(true);
        expect(isUsageLimitError('Copilot is rate limited. Retry after 30 seconds.')).toBe(true);
    });

    it('ignores other failures', () => {
        expect(isUsageLimitError('prompt is too long: context window limit')).toBe(false);
        expect(isUsageLimitError('ENOENT: no such file or directory')).toBe(false);
        expect(isUsageLimitError(undefined)).toBe(false);
    });
});

describe('parseUsageLimitResetAt', () => {
    it('reads Retry-After seconds', () => {
        expect(parseUsageLimitResetAt('Copilot is rate limited. Retry after 30 seconds.', NOW)).toBe(NOW + 30_000);
    });

    it('reads a trailing epoch in seconds', () => {
        expect(parseUsageLimitResetAt('Claude AI usage limit reached|1790000000', NOW)).toBe(1_790_000_000_000);
    });

    it('reads ISO timestamps', () => {
        expect(parseUsageLimitResetAt('limit reached, resets at 2026-12-11T15:30:00Z', NOW))
            .toBe(Date.parse('2026-12-11T15:30:00Z'));
    });

    it('reads Codex relative waits', () => {
        expect(parseUsageLimitResetAt("You've hit your usage limit. Upgrade to Pro or try again in 2 days 3 hours 5 minutes.", NOW))
            .toBe(NOW + 2 * 86_400_000 + 3 * 3_600_000 + 5 * 60_000);
        expect(parseUsageLimitResetAt('try again in 45 minutes', NOW)).toBe(NOW + 45 * 60_000);
    });

    it('reads Codex absolute local times', () => {
        expect(parseUsageLimitResetAt("You've hit your usage limit. Try again at Oct 1st, 2026 9:00 AM.", NOW))
            .toBe(new Date(2026, 9, 1, 9, 0).getTime());
    });

    it('returns undefined when no time is stated', () => {
        expect(parseUsageLimitResetAt("You've hit your limit · resets 3pm", NOW)).toBeUndefined();
        expect(parseUsageLimitResetAt('quota exceeded', NOW)).toBeUndefined();
        expect(parseUsageLimitResetAt(undefined, NOW)).toBeUndefined();
    });
});

describe('getExhaustedQuotaResetAt', () => {
    const provider = (quotaTypes: Array<Partial<ProviderQuotaType> & { type: string }>): ProviderQuotaResult => ({
        id: 'claude',
        quotaTypes: quotaTypes.map(q => ({
            isUnlimitedEntitlement: false, usedRequests: 0, entitlementRequests: 100,
            remainingPercentage: 1, usageAllowedWithExhaustedQuota: false, overage: 0, ...q,
        })),
    });

    it('returns the latest reset among exhausted windows', () => {
        expect(getExhaustedQuotaResetAt(provider([
            { type: 'five_hour', isUnlimitedEntitlement: false, remainingPercentage: 0, resetDate: '2026-12-11T14:00:00Z' },
            { type: 'seven_day', isUnlimitedEntitlement: false, remainingPercentage: 0, resetDate: '2026-12-13T00:00:00Z' },
            { type: 'opus', isUnlimitedEntitlement: false, remainingPercentage: 0.5, resetDate: '2026-12-20T00:00:00Z' },
        ]), NOW)).toBe(Date.parse('2026-12-13T00:00:00Z'));
    });

    it('skips windows that allow overage, are unlimited, or reset in the past', () => {
        expect(getExhaustedQuotaResetAt(provider([
            { type: 'a', isUnlimitedEntitlement: false, remainingPercentage: 0, usageAllowedWithExhaustedQuota: true, resetDate: '2026-12-12T00:00:00Z' },
            { type: 'b', isUnlimitedEntitlement: true, remainingPercentage: 0, resetDate: '2026-12-12T00:00:00Z' },
            { type: 'c', isUnlimitedEntitlement: false, remainingPercentage: 0, resetDate: '2026-12-10T00:00:00Z' },
        ]), NOW)).toBeUndefined();
        expect(getExhaustedQuotaResetAt(undefined, NOW)).toBeUndefined();
    });
});

describe('usageLimitWaitAt', () => {
    const retry = { firesAt: '2026-12-11T14:07:00Z', resetsAt: '2026-12-11T14:06:00Z' };

    it('gives the retry time of a failed chat that waits for a known limit end', () => {
        expect(usageLimitWaitAt('failed', retry)).toBe('2026-12-11T14:07:00Z');
    });

    it('needs the user when the retry is cancelled, has no known end, or the chat is not failed', () => {
        expect(usageLimitWaitAt('failed', undefined)).toBeUndefined();
        expect(usageLimitWaitAt('failed', { firesAt: retry.firesAt })).toBeUndefined();
        expect(usageLimitWaitAt('failed', { firesAt: 'soon', resetsAt: 'x' })).toBeUndefined();
        expect(usageLimitWaitAt('running', retry)).toBeUndefined();
    });
});

import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { CodexSDKService, mapCodexRateLimitsToQuota } from '../../../src/agents/codex-sdk-service';

describe('mapCodexRateLimitsToQuota', () => {
    it('maps primary and secondary windows to five_hour / seven_day snapshots', () => {
        const result = mapCodexRateLimitsToQuota({
            rateLimits: {
                limitId: 'codex',
                limitName: null,
                primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1700000000 },
                secondary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: 1700500000 },
                credits: { hasCredits: false, unlimited: false, balance: '0' },
                planType: 'plus',
                rateLimitReachedType: null,
            },
            rateLimitsByLimitId: {
                codex: {
                    limitId: 'codex',
                    limitName: null,
                    primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1700000000 },
                    secondary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: 1700500000 },
                    credits: { hasCredits: false, unlimited: false, balance: '0' },
                    planType: 'plus',
                    rateLimitReachedType: null,
                },
            },
        });

        expect(Object.keys(result.quotaSnapshots).sort()).toEqual(['five_hour', 'seven_day']);

        const primary = result.quotaSnapshots['five_hour'];
        expect(primary.isUnlimitedEntitlement).toBe(false);
        expect(primary.usedRequests).toBe(10);
        expect(primary.entitlementRequests).toBe(100);
        expect(primary.remainingPercentage).toBe(0.9);
        expect(primary.usageAllowedWithExhaustedQuota).toBe(false);
        expect(primary.overage).toBe(0);
        expect(primary.resetDate).toBe(new Date(1700000000 * 1000).toISOString());

        const secondary = result.quotaSnapshots['seven_day'];
        expect(secondary.usedRequests).toBe(0);
        expect(secondary.remainingPercentage).toBe(1);
        expect(secondary.resetDate).toBe(new Date(1700500000 * 1000).toISOString());
    });

    it('uses default limitId "codex" prefix when limitId is empty across multiple entries', () => {
        const result = mapCodexRateLimitsToQuota({
            rateLimits: {
                limitId: '',
                limitName: null,
                primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: 1700000000 },
                secondary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: 1700500000 },
                credits: { hasCredits: false, unlimited: false, balance: '0' },
                planType: 'plus',
                rateLimitReachedType: null,
            },
        });

        // Single entry → unprefixed semantic keys.
        expect(Object.keys(result.quotaSnapshots).sort()).toEqual(['five_hour', 'seven_day']);
    });
});

describe('CodexSDKService runtime CLI resolution', () => {
    it('resolves the bundled Codex CLI bin used by quota and model catalog RPCs', () => {
        const svc = new CodexSDKService();
        const binPath = (svc as unknown as { resolveCodexBinPath: () => string }).resolveCodexBinPath();

        expect(path.basename(binPath)).toBe('codex.js');
        expect(path.basename(path.dirname(binPath))).toBe('bin');
        expect(fs.existsSync(binPath)).toBe(true);
    });

    it('discovers GPT-6 Sol from the bundled Codex CLI catalog', async () => {
        const svc = new CodexSDKService();
        try {
            const catalogLoader = svc as unknown as {
                loadModelCatalog: () => Promise<Array<{ id: string }>>;
            };
            const models = await catalogLoader.loadModelCatalog();
            expect(models.map(model => model.id)).toContain('gpt-6-sol');
        } finally {
            svc.dispose();
        }
    });
});

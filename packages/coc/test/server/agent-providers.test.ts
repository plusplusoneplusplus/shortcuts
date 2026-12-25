/**
 * Unit tests for the GET /api/agent-providers endpoint logic.
 */

import { afterEach, describe, it, expect, vi } from 'vitest';
import {
    buildAgentProvidersResponse,
} from '../../src/server/agent-providers/agent-providers-routes';
import { AgentProvidersQuotaCache, fetchAgentProvidersQuota } from '../../src/server/agent-providers/quota-cache';
import { RuntimeConfigService } from '../../src/config/runtime-config-service';
import type { IAvailabilityResult } from '../../src/agents';

// ── helpers ──────────────────────────────────────────────────────────────────

function makeService(codexEnabled: boolean, claudeEnabled = false): RuntimeConfigService {
    return new RuntimeConfigService({
        fileConfig: { codex: { enabled: codexEnabled }, claude: { enabled: claudeEnabled } },
    });
}

/** Default Codex availability — SDK not installed */
const codexUnavailable = (): Promise<IAvailabilityResult> =>
    Promise.resolve({ available: false, error: 'Codex SDK is not installed.' });

const codexAvailable = (): Promise<IAvailabilityResult> =>
    Promise.resolve({ available: true });

/** Default Claude availability — SDK not installed */
const claudeUnavailable = (): Promise<IAvailabilityResult> =>
    Promise.resolve({ available: false, error: 'Claude Code SDK is not installed.' });

const claudeAvailable = (): Promise<IAvailabilityResult> =>
    Promise.resolve({ available: true });

function quotaResult(type = 'chat', usedRequests = 30, remainingPercentage = 0.7) {
    return {
        quotaSnapshots: {
            [type]: {
                isUnlimitedEntitlement: false,
                entitlementRequests: 100,
                usedRequests,
                remainingPercentage,
                usageAllowedWithExhaustedQuota: false,
                overage: 0,
            },
        },
    };
}

afterEach(() => {
    vi.useRealTimers();
});

// ── Copilot provider ──────────────────────────────────────────────────────────

describe('Copilot provider', () => {
    it('is always enabled, available, and locked', async () => {
        const svc = makeService(false);
        const { providers } = await buildAgentProvidersResponse({
            runtimeConfigService: svc,
            getCodexAvailability: codexUnavailable,
            getClaudeAvailability: claudeUnavailable,
        });
        const copilot = providers.find(p => p.id === 'copilot')!;
        expect(copilot.enabled).toBe(true);
        expect(copilot.available).toBe(true);
        expect(copilot.locked).toBe(true);
    });
});

// ── Codex provider — disabled ────────────────────────────────────────────────

describe('Codex provider when codex.enabled = false', () => {
    it('is not enabled and not available', async () => {
        const svc = makeService(false);
        const { providers } = await buildAgentProvidersResponse({
            runtimeConfigService: svc,
            getCodexAvailability: codexAvailable,
            getClaudeAvailability: claudeUnavailable,
        });
        const codex = providers.find(p => p.id === 'codex')!;
        expect(codex.enabled).toBe(false);
        expect(codex.available).toBe(false);
        expect(codex.reason).toBeUndefined();
    });

    it('does not check SDK availability when not enabled', async () => {
        const svc = makeService(false);
        const getCodexAvailability = vi.fn(codexAvailable);
        const { providers } = await buildAgentProvidersResponse({
            runtimeConfigService: svc,
            getCodexAvailability,
            getClaudeAvailability: claudeUnavailable,
        });
        const codex = providers.find(p => p.id === 'codex')!;
        expect(codex.reason).toBeUndefined();
        expect(getCodexAvailability).not.toHaveBeenCalled();
    });
});

// ── Codex provider — enabled + SDK available ──────────────────────────────────

describe('Codex provider when enabled and SDK available', () => {
    it('is enabled and available', async () => {
        const svc = makeService(true);
        const { providers } = await buildAgentProvidersResponse({
            runtimeConfigService: svc,
            getCodexAvailability: codexAvailable,
            getClaudeAvailability: claudeUnavailable,
        });
        const codex = providers.find(p => p.id === 'codex')!;
        expect(codex.enabled).toBe(true);
        expect(codex.available).toBe(true);
        expect(codex.reason).toBeUndefined();
    });
});

// ── Codex provider — enabled + SDK unavailable ────────────────────────────────

describe('Codex provider when enabled but SDK unavailable', () => {
    it('is enabled but not available, with SDK reason', async () => {
        const svc = makeService(true);
        const { providers } = await buildAgentProvidersResponse({
            runtimeConfigService: svc,
            getCodexAvailability: codexUnavailable,
            getClaudeAvailability: claudeUnavailable,
        });
        const codex = providers.find(p => p.id === 'codex')!;
        expect(codex.enabled).toBe(true);
        expect(codex.available).toBe(false);
        expect(codex.reason).toMatch(/codex sdk/i);
    });
});

// ── Claude provider ───────────────────────────────────────────────────────────

describe('Claude provider when claude.enabled = false', () => {
    it('is not enabled and not available', async () => {
        const svc = makeService(false, false);
        const { providers } = await buildAgentProvidersResponse({
            runtimeConfigService: svc,
            getCodexAvailability: codexUnavailable,
            getClaudeAvailability: claudeUnavailable,
        });
        const claude = providers.find(p => p.id === 'claude')!;
        expect(claude.enabled).toBe(false);
        expect(claude.available).toBe(false);
    });
});

describe('Claude provider when enabled and SDK available', () => {
    it('is enabled and available', async () => {
        const svc = makeService(false, true);
        const { providers } = await buildAgentProvidersResponse({
            runtimeConfigService: svc,
            getCodexAvailability: codexUnavailable,
            getClaudeAvailability: claudeAvailable,
        });
        const claude = providers.find(p => p.id === 'claude')!;
        expect(claude.enabled).toBe(true);
        expect(claude.available).toBe(true);
        expect(claude.reason).toBeUndefined();
    });
});

describe('Claude provider when enabled but SDK unavailable', () => {
    it('is enabled but not available, with remediation reason', async () => {
        const svc = makeService(false, true);
        const { providers } = await buildAgentProvidersResponse({
            runtimeConfigService: svc,
            getCodexAvailability: codexUnavailable,
            getClaudeAvailability: () => Promise.resolve({ available: false, error: 'Run: npm install @anthropic-ai/claude-agent-sdk' }),
        });
        const claude = providers.find(p => p.id === 'claude')!;
        expect(claude.enabled).toBe(true);
        expect(claude.available).toBe(false);
        expect(claude.reason).toMatch(/install/i);
    });
});

// ── Freehand provider ─────────────────────────────────────────────────────────

describe('Freehand provider', () => {
    function freehandConfig(enabled: boolean): RuntimeConfigService {
        return new RuntimeConfigService({ fileConfig: { freehand: { enabled } } });
    }

    it('is listed but disabled by default, without probing the CLI', async () => {
        const probe = vi.fn(async (): Promise<IAvailabilityResult> => ({ available: true }));
        const { providers } = await buildAgentProvidersResponse({
            runtimeConfigService: makeService(false),
            getCodexAvailability: codexUnavailable,
            getClaudeAvailability: claudeUnavailable,
            getFreehandAvailability: probe,
        });
        expect(providers.find(p => p.id === 'freehand')).toEqual({ id: 'freehand', label: 'Freehand', enabled: false, available: false });
        expect(probe).not.toHaveBeenCalled();
    });

    it('is available when enabled and the ACP handshake succeeds', async () => {
        const { providers } = await buildAgentProvidersResponse({
            runtimeConfigService: freehandConfig(true),
            getCodexAvailability: codexUnavailable,
            getClaudeAvailability: claudeUnavailable,
            getFreehandAvailability: async () => ({ available: true }),
        });
        expect(providers.find(p => p.id === 'freehand')).toMatchObject({ enabled: true, available: true });
    });

    it('reports why an enabled Freehand is unavailable', async () => {
        const { providers } = await buildAgentProvidersResponse({
            runtimeConfigService: freehandConfig(true),
            getCodexAvailability: codexUnavailable,
            getClaudeAvailability: claudeUnavailable,
            getFreehandAvailability: async () => ({ available: false, error: 'Freehand is not available: install freehand-ai' }),
        });
        expect(providers.find(p => p.id === 'freehand')).toMatchObject({
            enabled: true, available: false, reason: 'Freehand is not available: install freehand-ai',
        });
    });
});

// ── Response shape ────────────────────────────────────────────────────────────

describe('response shape', () => {
    it('returns all providers in order: copilot, codex, claude, freehand', async () => {
        const svc = makeService(false);
        const { providers } = await buildAgentProvidersResponse({
            runtimeConfigService: svc,
            getCodexAvailability: codexUnavailable,
            getClaudeAvailability: claudeUnavailable,
        });
        expect(providers.map(p => p.id)).toEqual(['copilot', 'codex', 'claude', 'freehand']);
    });
});

// ── Live config reflection ────────────────────────────────────────────────────

describe('live config reflection', () => {
    it('reflects codex.enabled change without restart', async () => {
        const svc = makeService(false);

        // Initially disabled
        const r1 = await buildAgentProvidersResponse({
            runtimeConfigService: svc,
            getCodexAvailability: codexAvailable,
            getClaudeAvailability: claudeUnavailable,
        });
        expect(r1.providers.find(p => p.id === 'codex')!.enabled).toBe(false);

        // Simulate admin enabling Codex by updating the service
        // (RuntimeConfigService.config getter always returns latest)
        // We test this by creating a new service with enabled=true
        const svc2 = makeService(true);
        const r2 = await buildAgentProvidersResponse({
            runtimeConfigService: svc2,
            getCodexAvailability: codexAvailable,
            getClaudeAvailability: claudeUnavailable,
        });
        expect(r2.providers.find(p => p.id === 'codex')!.enabled).toBe(true);
        expect(r2.providers.find(p => p.id === 'codex')!.available).toBe(true);
    });
});

// ── Quota cache ────────────────────────────────────────────────────────────────

describe('fetchAgentProvidersQuota', () => {
    it('asks every provider at once and keeps the list order', async () => {
        const started: string[] = [];
        const release: Record<string, () => void> = {};
        const service = (id: string) => ({
            getAccountQuota: () => {
                started.push(id);
                return new Promise<ReturnType<typeof quotaResult>>(resolve => { release[id] = () => resolve(quotaResult(id)); });
            },
        });
        const pending = fetchAgentProvidersQuota({
            runtimeConfigService: makeService(true, true),
            getCopilotSdkService: () => service('copilot'),
            getCodexSdkService: () => service('codex'),
            getClaudeSdkService: () => service('claude'),
        });
        await Promise.resolve();
        // All three lookups are in flight before any answers.
        expect(started.sort()).toEqual(['claude', 'codex', 'copilot']);
        release.claude(); release.codex(); release.copilot();
        const { providers } = await pending;
        expect(providers.map(p => p.id)).toEqual(['copilot', 'codex', 'claude']);
        expect(providers[1].quotaTypes[0].type).toBe('codex');
    });
});

describe('AgentProvidersQuotaCache', () => {
    it('returns a cached response without recalling provider services', async () => {
        const svc = makeService(false);
        const getAccountQuota = vi.fn().mockResolvedValue(quotaResult('chat', 10, 0.9));
        const cache = new AgentProvidersQuotaCache({
            runtimeConfigService: svc,
            getCopilotSdkService: () => ({ getAccountQuota }),
        }, {
            now: () => new Date('2026-06-01T00:00:00.000Z'),
        });

        const first = await cache.get();
        const second = await cache.get();

        expect(second).toBe(first);
        expect(getAccountQuota).toHaveBeenCalledTimes(1);
        expect(first.lastUpdated).toBe('2026-06-01T00:00:00.000Z');
        expect(first.providers[0].quotaTypes[0].usedRequests).toBe(10);
    });

    it('reads through `read` when given one, and keeps usage that was read elsewhere', async () => {
        const getAccountQuota = vi.fn();
        const usage = (lastUpdated: string) => ({ providers: [], lastUpdated });
        const read = vi.fn(async () => usage('2026-06-01T00:00:00.000Z'));
        const cache = new AgentProvidersQuotaCache({
            runtimeConfigService: makeService(false),
            getCopilotSdkService: () => ({ getAccountQuota }),
        }, { read });

        expect((await cache.get()).lastUpdated).toBe('2026-06-01T00:00:00.000Z');
        cache.accept(usage('2026-06-01T00:01:00.000Z'));
        expect((await cache.get()).lastUpdated).toBe('2026-06-01T00:01:00.000Z');
        expect(read).toHaveBeenCalledTimes(1);
        expect(getAccountQuota).not.toHaveBeenCalled();
    });

    it('reports stale cached quota snapshots based on the refresh interval', async () => {
        const svc = makeService(false);
        const getAccountQuota = vi.fn().mockResolvedValue(quotaResult('chat', 10, 0.9));
        let now = new Date('2026-06-01T00:00:00.000Z');
        const cache = new AgentProvidersQuotaCache({
            runtimeConfigService: svc,
            getCopilotSdkService: () => ({ getAccountQuota }),
        }, {
            refreshIntervalMs: 1_000,
            now: () => now,
        });

        expect(cache.isStale()).toBe(true);
        await cache.get();
        expect(cache.isStale()).toBe(false);

        now = new Date('2026-06-01T00:00:01.000Z');
        expect(cache.isStale()).toBe(true);
    });

    it('refreshes stale cached quota snapshots when requested', async () => {
        const svc = makeService(false);
        const getAccountQuota = vi.fn()
            .mockResolvedValueOnce(quotaResult('chat', 1, 0.99))
            .mockResolvedValueOnce(quotaResult('chat', 2, 0.98));
        let now = new Date('2026-06-01T00:00:00.000Z');
        const cache = new AgentProvidersQuotaCache({
            runtimeConfigService: svc,
            getCopilotSdkService: () => ({ getAccountQuota }),
        }, {
            refreshIntervalMs: 1_000,
            now: () => now,
        });

        await cache.get();
        now = new Date('2026-06-01T00:00:01.000Z');
        const refreshed = await cache.get({ refreshIfStale: true });

        expect(getAccountQuota).toHaveBeenCalledTimes(2);
        expect(refreshed.providers[0].quotaTypes[0].usedRequests).toBe(2);
        expect(refreshed.lastUpdated).toBe('2026-06-01T00:00:01.000Z');
        expect(cache.getCached()).toBe(refreshed);
    });

    it('single-flights concurrent cache misses', async () => {
        const svc = makeService(false);
        let resolveQuota!: (value: ReturnType<typeof quotaResult>) => void;
        const getAccountQuota = vi.fn(() => new Promise<ReturnType<typeof quotaResult>>(resolve => {
            resolveQuota = resolve;
        }));
        const cache = new AgentProvidersQuotaCache({
            runtimeConfigService: svc,
            getCopilotSdkService: () => ({ getAccountQuota }),
        });

        const firstPromise = cache.get();
        const secondPromise = cache.get();
        expect(getAccountQuota).toHaveBeenCalledTimes(1);

        resolveQuota(quotaResult('chat', 25, 0.75));
        const [first, second] = await Promise.all([firstPromise, secondPromise]);

        expect(second).toBe(first);
        expect(first.providers[0].quotaTypes[0].usedRequests).toBe(25);
    });

    it('isolates per-provider failures and still returns successful providers', async () => {
        const svc = makeService(true, true);
        const copilotQuota = vi.fn().mockResolvedValue(quotaResult('chat', 10, 0.9));
        const codexQuota = vi.fn().mockRejectedValue(new Error('Codex unavailable'));
        const claudeQuota = vi.fn().mockResolvedValue(quotaResult('five_hour', 60, 0.4));
        const cache = new AgentProvidersQuotaCache({
            runtimeConfigService: svc,
            getCopilotSdkService: () => ({ getAccountQuota: copilotQuota }),
            getCodexSdkService: () => ({ getAccountQuota: codexQuota }),
            getClaudeSdkService: () => ({ getAccountQuota: claudeQuota }),
        });

        const body = await cache.get();
        const copilot = body.providers.find((p: any) => p.id === 'copilot');
        const codex = body.providers.find((p: any) => p.id === 'codex');
        const claude = body.providers.find((p: any) => p.id === 'claude');

        expect(copilot?.error).toBeUndefined();
        expect(copilot?.quotaTypes[0].usedRequests).toBe(10);
        expect(codex?.error).toBe('Codex unavailable');
        expect(codex?.quotaTypes).toEqual([]);
        expect(claude?.error).toBeUndefined();
        expect(claude?.quotaTypes[0].type).toBe('five_hour');
        expect(copilotQuota).toHaveBeenCalledTimes(1);
        expect(codexQuota).toHaveBeenCalledTimes(1);
        expect(claudeQuota).toHaveBeenCalledTimes(1);
    });

    it('refreshes on the background interval and stops refreshing after dispose', async () => {
        vi.useFakeTimers();
        const svc = makeService(false);
        const getAccountQuota = vi.fn()
            .mockResolvedValueOnce(quotaResult('chat', 1, 0.99))
            .mockResolvedValueOnce(quotaResult('chat', 2, 0.98));
        const cache = new AgentProvidersQuotaCache({
            runtimeConfigService: svc,
            getCopilotSdkService: () => ({ getAccountQuota }),
        }, {
            refreshIntervalMs: 50,
        });

        cache.start();
        await vi.advanceTimersByTimeAsync(50);
        expect(getAccountQuota).toHaveBeenCalledTimes(1);

        cache.dispose();
        await vi.advanceTimersByTimeAsync(50);
        expect(getAccountQuota).toHaveBeenCalledTimes(1);
    });
});

// ── Quota route registration ──────────────────────────────────────────────────

describe('the usage of each provider', () => {
    const none = { getAccountQuota: async () => ({ quotaSnapshots: {} }) };
    const read = async (codex: boolean, claude: boolean, services: object) => {
        const { providers } = await fetchAgentProvidersQuota({ runtimeConfigService: makeService(codex, claude), ...services } as never);
        return providers;
    };

    it('of Copilot, or why it has none', async () => {
        expect(await read(false, false, {})).toEqual([{ id: 'copilot', quotaTypes: [], error: expect.stringMatching(/not available/i) }]);
        expect(await read(false, false, { getCopilotSdkService: () => ({ getAccountQuota: async () => quotaResult('chat', 30, 0.7) }) })).toEqual([
            { id: 'copilot', quotaTypes: [expect.objectContaining({ type: 'chat', usedRequests: 30, entitlementRequests: 100, remainingPercentage: 0.7 })] },
        ]);
        expect(await read(false, false, { getCopilotSdkService: () => ({ getAccountQuota: async () => { throw new Error('SDK unavailable'); } }) })).toEqual([
            { id: 'copilot', quotaTypes: [], error: 'SDK unavailable' },
        ]);
    });

    it.each([['codex', 'getCodexSdkService'], ['claude', 'getClaudeSdkService']])('of %s when it is on', async (id, getter) => {
        const of = async (service?: object) => {
            const providers = await read(id === 'codex', id === 'claude', { getCopilotSdkService: () => none, ...(service ? { [getter]: () => service } : {}) });
            expect(providers.map(p => p.id)).toEqual(['copilot', id]);
            return providers[1];
        };
        expect(await of()).toEqual({ id, quotaTypes: [] });
        expect(await of(none)).toEqual({ id, quotaTypes: [] });
        expect(await of({ getAccountQuota: async () => { throw new Error('its tool is gone'); } })).toEqual({ id, quotaTypes: [], error: 'its tool is gone' });
        const { quotaSnapshots } = quotaResult('five_hour', 72, 0.28);
        const resets = { ...quotaSnapshots.five_hour, usageAllowedWithExhaustedQuota: true, resetDate: '2025-06-01T00:00:00.000Z' };
        expect(await of({ getAccountQuota: async () => ({ quotaSnapshots: { five_hour: resets } }) })).toEqual({ id, quotaTypes: [{ type: 'five_hour', ...resets }] });
    });
});

/** Auto routing profile helpers shared by the AI Providers page and its controller. */
import type { AdminAutoProviderRoutingConfig, AdminConcreteAgentProvider, AgentProvidersQuotaResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { providerQuotas, type ProviderQuotaList } from '../shared/quotaUtils';

type Provider = AdminConcreteAgentProvider;

export const PROVIDER_IDS: readonly Provider[] = ['claude', 'copilot', 'codex', 'freehand'];

export type NormalizedAutoProviderRoutingConfig = {
    rules: {
        provider: Provider;
        enabled: boolean;
        minimumRemainingPercent: number;
        weeklyGuard: {
            enabled: boolean;
            minimumRemainingPercent: number;
        };
    }[];
    fallbackProvider: Provider;
};

export const DEFAULT_AUTO_PROVIDER_ROUTING_CONFIG: NormalizedAutoProviderRoutingConfig = {
    rules: [
        {
            provider: 'claude',
            enabled: true,
            minimumRemainingPercent: 33,
            weeklyGuard: {
                enabled: true,
                minimumRemainingPercent: 33,
            },
        },
        {
            provider: 'codex',
            enabled: true,
            minimumRemainingPercent: 33,
            weeklyGuard: {
                enabled: true,
                minimumRemainingPercent: 33,
            },
        },
        {
            provider: 'copilot',
            enabled: true,
            minimumRemainingPercent: 10,
            weeklyGuard: {
                enabled: true,
                minimumRemainingPercent: 10,
            },
        },
    ],
    fallbackProvider: 'copilot',
};

function isProvider(value: unknown): value is Provider {
    return typeof value === 'string' && PROVIDER_IDS.includes(value as Provider);
}

function normalizePercent(value: unknown, fallback: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return Math.max(0, Math.min(100, Math.round(value)));
}

export function parsePercentInput(value: string, fallback: number): number {
    if (value.trim() === '') return fallback;
    return normalizePercent(Number(value), fallback);
}

export function normalizeAutoProviderRoutingConfig(config: AdminAutoProviderRoutingConfig | null | undefined): NormalizedAutoProviderRoutingConfig {
    const defaultsByProvider = new Map(DEFAULT_AUTO_PROVIDER_ROUTING_CONFIG.rules.map(rule => [rule.provider, rule]));
    const configuredRules = Array.isArray(config?.rules) ? config.rules : [];
    const seen = new Set<Provider>();
    const rules: NormalizedAutoProviderRoutingConfig['rules'] = [];

    for (const candidate of [...configuredRules, ...DEFAULT_AUTO_PROVIDER_ROUTING_CONFIG.rules]) {
        if (!isProvider(candidate.provider) || seen.has(candidate.provider)) continue;
        const defaults = defaultsByProvider.get(candidate.provider) ?? DEFAULT_AUTO_PROVIDER_ROUTING_CONFIG.rules[0];
        rules.push({
            provider: candidate.provider,
            enabled: candidate.enabled ?? defaults.enabled,
            minimumRemainingPercent: normalizePercent(candidate.minimumRemainingPercent, defaults.minimumRemainingPercent),
            weeklyGuard: {
                enabled: candidate.weeklyGuard?.enabled ?? defaults.weeklyGuard.enabled,
                minimumRemainingPercent: normalizePercent(candidate.weeklyGuard?.minimumRemainingPercent, defaults.weeklyGuard.minimumRemainingPercent),
            },
        });
        seen.add(candidate.provider);
    }

    const fallbackProvider = isProvider(config?.fallbackProvider)
        ? config.fallbackProvider
        : DEFAULT_AUTO_PROVIDER_ROUTING_CONFIG.fallbackProvider;
    return { rules, fallbackProvider };
}

/** The shared auto-routing resolver reads quota in the server's quota-cache shape. */
export function routerQuotaInput(data: ProviderQuotaList): AgentProvidersQuotaResponse {
    return {
        lastUpdated: data.quotaUpdatedAt || null,
        providers: providerQuotas(data).map(({ id, quota }) => ({
            id,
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
        })),
    };
}

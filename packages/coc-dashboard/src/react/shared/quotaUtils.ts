import type { ListExtensionsResponse, ProviderQuota, QuotaSnapshot } from '@plusplusoneplusplus/coc-api';
import type { AgentProviderId } from '@plusplusoneplusplus/coc-shared/coc';
import { tr } from '../../i18n';

/**
 * Provider quota as ExtensionService.ListExtensions answers it with
 * `provider_quota`: each provider extension's `agent_provider.quota`.
 */
export type ProviderQuotaList = Pick<ListExtensionsResponse, 'extensions' | 'quotaUpdatedAt'>;

/** One provider's quota, keyed by the provider id (the extension id without `provider:`). */
export interface ProviderQuotaEntry {
    id: AgentProviderId;
    quota: ProviderQuota;
}

export interface MostConstrainedQuota {
    provider: ProviderQuotaEntry;
    quotaType: QuotaSnapshot;
    remainingPercent: number;
    usedPercent: number;
}

/** The providers that answered a quota (in server order). */
export function providerQuotas(data: ProviderQuotaList | null | undefined): ProviderQuotaEntry[] {
    return (data?.extensions ?? []).flatMap(x => x.agentProvider?.quota
        ? [{ id: x.id.replace(/^provider:/, '') as AgentProviderId, quota: x.agentProvider.quota }]
        : []);
}

export function getQuotaPercent(remainingPercentage: number | undefined): number {
    return Math.max(0, Math.min(100, Math.round((remainingPercentage ?? 1) * 100)));
}

export function getQuotaUsedPercent(remainingPercentage: number | undefined): number {
    return Math.max(0, Math.min(100, Math.round((1 - (remainingPercentage ?? 1)) * 100)));
}

export function getFiniteQuotaTypes(snapshots: readonly QuotaSnapshot[] | undefined): QuotaSnapshot[] {
    return (snapshots ?? []).filter(q => !q.unlimited);
}

export function getUnlimitedQuotaTypes(snapshots: readonly QuotaSnapshot[] | undefined): QuotaSnapshot[] {
    return (snapshots ?? []).filter(q => q.unlimited);
}

export function getTightestFiniteQuotaType(snapshots: readonly QuotaSnapshot[] | undefined): QuotaSnapshot | null {
    const finite = getFiniteQuotaTypes(snapshots);
    if (finite.length === 0) return null;
    return finite.reduce((best, q) => getQuotaPercent(q.remainingPercentage) < getQuotaPercent(best.remainingPercentage) ? q : best, finite[0]);
}

export function getMostConstrainedProviderQuota(
    data: ProviderQuotaList | null | undefined,
    enabledProviderIds?: readonly string[],
): MostConstrainedQuota | null {
    const enabled = enabledProviderIds ? new Set(enabledProviderIds) : null;
    let most: MostConstrainedQuota | null = null;
    for (const provider of providerQuotas(data)) {
        if (provider.quota.error || (enabled && !enabled.has(provider.id))) continue;
        const quotaType = getTightestFiniteQuotaType(provider.quota.snapshots);
        if (!quotaType) continue;
        const remainingPercent = getQuotaPercent(quotaType.remainingPercentage);
        if (!most || remainingPercent < most.remainingPercent) {
            most = { provider, quotaType, remainingPercent, usedPercent: getQuotaUsedPercent(quotaType.remainingPercentage) };
        }
    }
    return most;
}

const QUOTA_TYPE_LABELS: Record<string, string> = {
    five_hour: '5h',
    seven_day: tr('shared.weekly'),
};

export interface QuotaRiskClasses {
    barClass: string;
    badgeClass: string;
    badgeLabel: string;
}

export function formatQuotaTypeLabel(type: string): string {
    const normalized = type.trim();
    const knownLabel = QUOTA_TYPE_LABELS[normalized];
    if (knownLabel) return knownLabel;
    const readable = normalized.replace(/[_-]+/g, ' ').trim();
    if (!readable) return tr('shared.quota');
    return readable.charAt(0).toUpperCase() + readable.slice(1);
}

export function getQuotaRiskClasses(pct: number): QuotaRiskClasses {
    return {
        barClass: pct < 25 ? 'aip-bar-danger' : pct < 50 ? 'aip-bar-warning' : '',
        badgeClass: pct < 25 ? 'ar-badge-danger' : pct < 50 ? 'ar-badge-warning' : 'ar-badge-success',
        badgeLabel: pct < 25 ? tr('shared.risk') : pct < 50 ? tr('shared.watch') : tr('shared.ok'),
    };
}

/**
 * Returns a simple risk tier string for a remaining-percent value (0–100). ≥ 50 → 'safe' ≥ 25 → 'watch' < 25 → 'risk'
 */
export function getQuotaRiskClass(remainingPercent: number): 'safe' | 'watch' | 'risk' {
    if (remainingPercent >= 50) return 'safe';
    if (remainingPercent >= 25) return 'watch';
    return 'risk';
}

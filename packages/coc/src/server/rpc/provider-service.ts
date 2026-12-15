import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import { EffortTierSchema, ModelSchema, ProviderQuotaSchema, ProviderSchema, ProviderService, type EffortTier, type Model, type Provider, type ProviderQuota } from '@plusplusoneplusplus/coc-api';
import type { ProviderQuotaResult } from '@plusplusoneplusplus/coc-shared/coc';
import { getSupportedReasoningEfforts } from '@plusplusoneplusplus/coc-shared/models/model-reasoning';
import {
    buildAgentProvidersResponse,
    getProviderEffortTiers,
    getProviderModelEfforts,
    listProviderModels,
    listProviderModelsWithEnabled,
    queryProviderModel,
    replaceProviderEffortTiers,
    setProviderEnabledModels,
    setProviderModelEffort,
    type AgentProvidersRouteContext,
    type EffortTiersMap,
    type ProviderEffortTiers,
} from '../agent-providers/agent-providers-routes';
import { getResolvedInstallState, installProviderSdk } from '../providers/provider-install';
import { AgentProvidersQuotaCache } from '../agent-providers/quota-cache';

export interface ProviderServiceDeps {
    agentProviders: AgentProvidersRouteContext;
    /** The provider a new chat uses when none is picked. */
    getDefaultProvider: () => string;
    /** Where InstallProvider runs `npm install` (the coc package root). */
    cocInstallDir?: string;
    /** Tests: how long a built provider list is served before a background refresh. */
    providersFreshMs?: number;
    /** ListProviders check_sdk: every registered SDK's own availability check, by provider id. */
    checkSdks?: () => Promise<Record<string, { available: boolean; error?: string }>>;
}

/** A catalog model as the provider lists it, with its enabled flag. */
interface CatalogModel {
    id: string;
    name?: string;
    enabled?: boolean;
    defaultReasoningEffort?: unknown;
    capabilities?: { supports?: { vision?: boolean }; limits?: { max_context_window_tokens?: number; max_prompt_tokens?: number } };
    billing?: { multiplier?: number; tokenPrices?: { longContext?: { contextMax?: number } } };
}

const int = (value: unknown) => BigInt(typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0);

/** The catalog model as a proto Model, with its efforts and settings. */
export function toModel(m: CatalogModel): Model {
    const efforts: string[] = getSupportedReasoningEfforts(m as Parameters<typeof getSupportedReasoningEfforts>[0]) ?? [];
    const defaultEffort = typeof m.defaultReasoningEffort === 'string' && efforts.includes(m.defaultReasoningEffort) ? m.defaultReasoningEffort : '';
    return create(ModelSchema, {
        id: m.id,
        name: m.name || m.id,
        efforts: efforts.map(e => ({ id: e, name: EFFORT_NAMES[e] ?? e })),
        defaultEffort,
        enabled: m.enabled === true,
        contextWindowTokens: int(m.capabilities?.limits?.max_context_window_tokens),
        maxPromptTokens: int(m.capabilities?.limits?.max_prompt_tokens),
        vision: m.capabilities?.supports?.vision === true,
        billingMultiplier: typeof m.billing?.multiplier === 'number' ? m.billing.multiplier : 0,
        longContextMaxTokens: int(m.billing?.tokenPrices?.longContext?.contextMax),
    });
}

/** Effort tiers as the proto answers them. */
function toEffortTiers({ effortTiers, defaults }: ProviderEffortTiers) {
    const tier = (entry: { model: string; reasoningEffort?: string | null; source?: string } | undefined): EffortTier | undefined => entry
        ? create(EffortTierSchema, { model: entry.model, effort: entry.reasoningEffort ?? '', source: entry.source ?? '' })
        : undefined;
    const map = (raw: Record<string, { model: string; reasoningEffort?: string | null; source?: string } | undefined>) =>
        Object.fromEntries(Object.entries(raw).flatMap(([key, entry]) => {
            const value = tier(entry);
            return value ? [[key, value]] : [];
        })) as Record<string, EffortTier>;
    return { tiers: map(effortTiers), defaults: map(defaults) };
}

/** One provider's quota-cache entry as the proto answers it. */
export function toProviderQuota(entry: ProviderQuotaResult): ProviderQuota {
    return create(ProviderQuotaSchema, {
        snapshots: entry.quotaTypes.map(q => ({
            type: q.type,
            unlimited: q.isUnlimitedEntitlement === true,
            usedRequests: q.usedRequests ?? 0,
            entitlementRequests: q.entitlementRequests ?? 0,
            remainingPercentage: q.remainingPercentage ?? 0,
            usageAllowedWithExhaustedQuota: q.usageAllowedWithExhaustedQuota === true,
            overage: q.overage ?? 0,
            resetDate: q.resetDate ?? '',
        })),
        error: entry.error ?? '',
    });
}

/** How long a built provider list is served before a background refresh. */
export const PROVIDERS_FRESH_MS = 30_000;

const EFFORT_NAMES: Record<string, string> = { minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' };

/** ProviderService over the agent-provider status, model catalog, model settings and SDK installs. */
export function registerProviderService(router: ConnectRouter, deps: ProviderServiceDeps): void {
    const ctx = deps.agentProviders;
    const requireProvider = (provider: string) => {
        if (!provider) {throw new ConnectError('provider is required', Code.InvalidArgument);}
        return provider;
    };

    /** Every provider's status (turned-off ones too), without models. */
    async function statuses(): Promise<Provider[]> {
        const { providers } = await buildAgentProvidersResponse(ctx);
        return providers.map(p => create(ProviderSchema, {
            id: p.id,
            name: p.label,
            available: p.available,
            unavailableReason: p.available ? '' : p.reason ?? '',
            enabled: p.enabled,
            locked: p.locked === true,
            installStatus: p.installStatus ?? '',
            installError: p.installStatus === 'install-failed' ? getResolvedInstallState(p.id).error ?? '' : '',
        }));
    }

    // Building the list with models reads every provider's model catalog (~0.5 s on a
    // small VM). Answer from the last build and refresh in the background once it is
    // older than PROVIDERS_FRESH_MS; model setting changes drop it right away.
    let cached: { at: number; value: Provider[] } | undefined;
    let building: Promise<Provider[]> | undefined;
    const rebuild = () => building ??= buildProviders().then(value => {
        cached = { at: Date.now(), value };
        return value;
    }).finally(() => { building = undefined; });
    const providers = async (): Promise<Provider[]> => {
        if (!cached) {return rebuild();}
        if (Date.now() - cached.at > (deps.providersFreshMs ?? PROVIDERS_FRESH_MS)) {rebuild().catch(() => { /* keep the last answer */ });}
        return cached.value;
    };
    const invalidate = () => { cached = undefined; };

    async function buildProviders(): Promise<Provider[]> {
        return Promise.all((await statuses()).map(async p => {
            if (!p.available) {return p;}
            const models = await listProviderModels(ctx, p.id);
            return create(ProviderSchema, {
                ...p,
                models: models.map(m => create(ModelSchema, {
                    id: m.id,
                    name: m.name || m.id,
                    efforts: (getSupportedReasoningEfforts(m as Parameters<typeof getSupportedReasoningEfforts>[0]) ?? [])
                        .map(e => ({ id: e, name: EFFORT_NAMES[e] ?? e })),
                })),
            });
        }));
    }

    // Quota reads go through the server's quota cache (single-flighted, refreshed on a timer).
    let quotaCache = ctx.quotaCache;
    const readQuota = (refresh: boolean) => (quotaCache ??= new AgentProvidersQuotaCache(ctx)).get({ force: refresh });

    const impl: ServiceImpl<typeof ProviderService> = {
        async listProviders(req) {
            const [list, quota] = await Promise.all([
                req.statusOnly ? statuses() : providers(),
                req.quota ? readQuota(req.refreshQuota) : undefined,
            ]);
            let listed = req.includeDisabled ? list : list.filter(p => p.enabled);
            if (req.checkSdk) {
                const sdks = await (deps.checkSdks?.() ?? Promise.resolve({} as Record<string, { available: boolean; error?: string }>));
                listed = listed.map(p => create(ProviderSchema, {
                    ...p,
                    sdkAvailable: sdks[p.id]?.available ?? false,
                    sdkError: sdks[p.id]?.error ?? '',
                }));
            }
            if (quota) {
                const byId = new Map(quota.providers.map(q => [q.id as string, q]));
                listed = listed.map(p => {
                    const entry = byId.get(p.id);
                    return entry ? create(ProviderSchema, { ...p, quota: toProviderQuota(entry) }) : p;
                });
            }
            return {
                providers: listed,
                defaultProvider: deps.getDefaultProvider(),
                quotaUpdatedAt: quota?.lastUpdated ?? '',
            };
        },

        async listModels(req) {
            const models = await listProviderModelsWithEnabled(ctx, requireProvider(req.provider));
            return { models: models.map(m => toModel(m as CatalogModel)) };
        },

        async setEnabledModels(req) {
            const modelIds = setProviderEnabledModels(ctx, requireProvider(req.provider), req.modelIds);
            invalidate();
            return { modelIds };
        },

        async listModelEfforts(req) {
            return { efforts: getProviderModelEfforts(ctx, requireProvider(req.provider)) };
        },

        async setModelEffort(req) {
            const efforts = setProviderModelEffort(ctx, requireProvider(req.provider), req.modelId, req.effort);
            invalidate();
            return { efforts };
        },

        async getEffortTiers(req) {
            return toEffortTiers(getProviderEffortTiers(ctx, requireProvider(req.provider)));
        },

        async setEffortTiers(req) {
            const tiers: EffortTiersMap = {};
            for (const [key, entry] of Object.entries(req.tiers)) {
                tiers[key as keyof EffortTiersMap] = { model: entry.model, reasoningEffort: entry.effort || null };
            }
            return toEffortTiers(await replaceProviderEffortTiers(ctx, requireProvider(req.provider), tiers));
        },

        async installProvider(req) {
            if (!deps.cocInstallDir) {throw new ConnectError('provider installs are not available on this server', Code.Unimplemented);}
            const result = installProviderSdk(requireProvider(req.provider), deps.cocInstallDir);
            invalidate();
            return result;
        },

        async queryModel(req) {
            const result = await queryProviderModel(ctx, requireProvider(req.provider), {
                prompt: req.prompt,
                model: req.model,
                timeoutMs: req.timeoutMs || undefined,
            });
            return { response: result.response, model: result.model ?? '', sessionId: result.sessionId ?? '', durationMs: BigInt(result.durationMs) };
        },
    };
    router.service(ProviderService, impl);
}

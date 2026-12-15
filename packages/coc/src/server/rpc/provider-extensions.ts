/**
 * ExtensionService's agent providers (EXTENSION_KIND_PROVIDER, ids
 * `provider:<id>`): status, model catalog, model settings, SDK installs and
 * one-off model queries, over `agent-providers/agent-providers-routes.ts`.
 */

import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import {
    AgentProviderSchema, EffortTierSchema, ExtensionKind, ExtensionSchema, ModelSchema, ProviderQuotaSchema,
    type EffortTier, type Extension, type ExtensionService, type ListExtensionsRequest, type ListExtensionsResponseSchema, type Model,
    type ProviderQuota, type UpdateExtensionRequest,
} from '@plusplusoneplusplus/coc-api';
import type { ProviderQuotaResult } from '@plusplusoneplusplus/coc-shared/coc';
import { getSupportedReasoningEfforts } from '@plusplusoneplusplus/coc-shared/models/model-reasoning';
import {
    buildAgentProvidersResponse,
    clearProviderModelCache,
    getProviderEffortTiers,
    getProviderEnabledModels,
    getProviderModelEfforts,
    listProviderModels,
    listProviderModelsWithEnabled,
    queryProviderModel,
    replaceProviderEffortTiers,
    replaceProviderModelEfforts,
    setProviderEnabledModels,
    type AgentProvidersRouteContext,
    type EffortTiersMap,
    type ProviderEffortTiers,
} from '../agent-providers/agent-providers-routes';
import { getResolvedInstallState, installProviderSdk } from '../providers/provider-install';
import { AgentProvidersQuotaCache } from '../agent-providers/quota-cache';

export interface ProviderExtensionDeps {
    agentProviders: AgentProvidersRouteContext;
    /** The provider a new chat uses when none is picked. */
    getDefaultProvider: () => string;
    /** Where InstallProvider runs `npm install` (the coc package root). */
    cocInstallDir?: string;
    /** Tests: how long a built provider list is served before a background refresh. */
    providersFreshMs?: number;
    /** ListExtensions check_sdk: every registered SDK's own availability check, by provider id. */
    checkSdks?: () => Promise<Record<string, { available: boolean; error?: string }>>;
    /** Load every provider's model list in the background at creation, so the first page load does not wait for the provider CLIs. */
    warmModels?: boolean;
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

export const providerExtensionId = (id: string) => `provider:${id}`;
const PATHS = ['agent_provider.enabled_models', 'agent_provider.model_efforts', 'agent_provider.effort_tiers'];

type AgentProviderInit = MessageInitShape<typeof AgentProviderSchema>;

/** A provider as an Extension (name = label, enabled = turned on). */
const providerExtension = (id: string, name: string, enabled: boolean, agentProvider: AgentProviderInit): Extension => create(ExtensionSchema, {
    id: providerExtensionId(id), kind: ExtensionKind.PROVIDER, name, installed: true, supported: true, enabled, agentProvider,
});

export interface ProviderExtensions {
    list(req: ListExtensionsRequest): Promise<MessageInitShape<typeof ListExtensionsResponseSchema>>;
    get(provider: string): Promise<Extension>;
    install(provider: string): Promise<Extension>;
    update(req: UpdateExtensionRequest, provider: string): Promise<Extension>;
    queryModel: NonNullable<ServiceImpl<typeof ExtensionService>['queryModel']>;
}

/** ExtensionService's provider methods over the agent-provider status, model catalog, model settings and SDK installs. */
export function createProviderExtensions(deps: ProviderExtensionDeps): ProviderExtensions {
    const ctx = deps.agentProviders;
    const requireProvider = (provider: string) => {
        if (!provider) {throw new ConnectError('provider is required', Code.InvalidArgument);}
        return provider;
    };

    /** Every provider's status (turned-off ones too), without models. */
    async function statuses(): Promise<Extension[]> {
        const { providers } = await buildAgentProvidersResponse(ctx);
        return providers.map(p => providerExtension(p.id, p.label, p.enabled, {
            available: p.available,
            unavailableReason: p.available ? '' : p.reason ?? '',
            locked: p.locked === true,
            installStatus: p.installStatus ?? '',
            installError: p.installStatus === 'install-failed' ? getResolvedInstallState(p.id).error ?? '' : '',
        }));
    }

    // Building the list with models reads every provider's model catalog (~0.5 s on a
    // small VM). Answer from the last build and refresh in the background once it is
    // older than PROVIDERS_FRESH_MS; model setting changes drop it right away.
    let cached: { at: number; value: Extension[] } | undefined;
    let building: Promise<Extension[]> | undefined;
    let generation = 0;
    const rebuild = (): Promise<Extension[]> => {
        if (building) return building;
        const started = generation;
        const pending = buildProviders().then(value => {
            // A refresh/install/settings change revokes this build, including its readers.
            if (started !== generation) return withModels();
            cached = { at: Date.now(), value };
            return value;
        }).finally(() => { if (building === pending) building = undefined; });
        building = pending;
        return pending;
    };
    const withModels = async (): Promise<Extension[]> => {
        if (!cached) {return rebuild();}
        if (Date.now() - cached.at > (deps.providersFreshMs ?? PROVIDERS_FRESH_MS)) {rebuild().catch(() => { /* keep the last answer */ });}
        return cached.value;
    };
    const invalidate = () => { generation++; cached = undefined; building = undefined; };

    async function buildProviders(): Promise<Extension[]> {
        return Promise.all((await statuses()).map(async p => {
            if (!p.agentProvider?.available) {return p;}
            const models = await listProviderModels(ctx, keyOf(p));
            return create(ExtensionSchema, {
                ...p,
                agentProvider: create(AgentProviderSchema, {
                    ...p.agentProvider,
                    models: models.map(m => create(ModelSchema, {
                        id: m.id,
                        name: m.name || m.id,
                        efforts: (getSupportedReasoningEfforts(m as Parameters<typeof getSupportedReasoningEfforts>[0]) ?? [])
                            .map(e => ({ id: e, name: EFFORT_NAMES[e] ?? e })),
                    })),
                }),
            });
        }));
    }

    const keyOf = (x: Extension) => x.id.slice('provider:'.length);
    const patch = (x: Extension, fields: AgentProviderInit) => create(ExtensionSchema, { ...x, agentProvider: create(AgentProviderSchema, { ...x.agentProvider, ...fields } as AgentProviderInit) });

    // Quota reads go through the server's quota cache (single-flighted, refreshed on a timer).
    let quotaCache = ctx.quotaCache;
    const readQuota = (refresh: boolean) => (quotaCache ??= new AgentProvidersQuotaCache(ctx)).get({ force: refresh });

    async function status(provider: string): Promise<Extension> {
        const found = (await statuses()).find(p => keyOf(p) === provider);
        if (!found) {throw new ConnectError(`unknown provider ${provider}`, Code.NotFound);}
        return found;
    }

    async function get(provider: string): Promise<Extension> {
        const base = await status(provider);
        const models = await listProviderModelsWithEnabled(ctx, provider);
        const { tiers, defaults } = toEffortTiers(getProviderEffortTiers(ctx, provider));
        return patch(base, {
            models: models.map(m => toModel(m as CatalogModel)),
            enabledModels: getProviderEnabledModels(ctx, provider),
            modelEfforts: getProviderModelEfforts(ctx, provider),
            effortTiers: tiers,
            effortTierDefaults: defaults,
        });
    }

    if (deps.warmModels) {rebuild().catch(() => { /* the first list call retries */ });}

    return {
        async list(req) {
            // A refresh follows a sign-in or sign-out in a provider CLI, which the server cannot see.
            if (req.providerModels && req.refresh) {
                clearProviderModelCache();
                invalidate();
            }
            const [list, quota] = await Promise.all([
                req.providerModels ? withModels() : statuses(),
                req.providerQuota ? readQuota(req.refresh) : undefined,
            ]);
            let listed = list;
            if (req.checkSdk) {
                const sdks = await (deps.checkSdks?.() ?? Promise.resolve({} as Record<string, { available: boolean; error?: string }>));
                listed = listed.map(p => patch(p, { sdkAvailable: sdks[keyOf(p)]?.available ?? false, sdkError: sdks[keyOf(p)]?.error ?? '' }));
            }
            if (quota) {
                const byId = new Map(quota.providers.map(q => [q.id as string, q]));
                listed = listed.map(p => {
                    const entry = byId.get(keyOf(p));
                    return entry ? patch(p, { quota: toProviderQuota(entry) }) : p;
                });
            }
            return {
                extensions: listed,
                defaultProvider: deps.getDefaultProvider(),
                quotaUpdatedAt: quota?.lastUpdated ?? '',
            };
        },

        get,

        async install(provider) {
            if (!deps.cocInstallDir) {throw new ConnectError('provider installs are not available on this server', Code.Unimplemented);}
            const result = installProviderSdk(requireProvider(provider), deps.cocInstallDir, () => {
                clearProviderModelCache(provider);
                invalidate();
            });
            clearProviderModelCache(provider);
            invalidate();
            return patch(await status(provider), { installStatus: result.status === 'installed' ? 'installed' : 'installing' });
        },

        async update(req, provider) {
            const paths = req.updateMask?.paths ?? [];
            if (!paths.length) {throw new ConnectError('update_mask is required', Code.InvalidArgument);}
            const bad = paths.find(p => !PATHS.includes(p));
            if (bad) {throw new ConnectError(`cannot update ${bad} of a provider`, Code.InvalidArgument);}
            await status(provider);
            const fields = req.extension?.agentProvider;
            if (paths.includes('agent_provider.enabled_models')) {setProviderEnabledModels(ctx, provider, fields?.enabledModels ?? []);}
            if (paths.includes('agent_provider.model_efforts')) {replaceProviderModelEfforts(ctx, provider, { ...fields?.modelEfforts });}
            if (paths.includes('agent_provider.effort_tiers')) {
                const tiers: EffortTiersMap = {};
                for (const [key, entry] of Object.entries(fields?.effortTiers ?? {})) {
                    tiers[key as keyof EffortTiersMap] = { model: entry.model, reasoningEffort: entry.effort || null };
                }
                await replaceProviderEffortTiers(ctx, provider, tiers);
            }
            invalidate();
            return get(provider);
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
}

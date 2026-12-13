import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import { ModelSchema, ProviderSchema, ProviderService, type Model } from '@plusplusoneplusplus/coc-api';
import { loopbackJson } from './loopback';
import { getSupportedReasoningEfforts } from '@plusplusoneplusplus/coc-shared/models/model-reasoning';
import { buildAgentProvidersResponse, listProviderModels, type AgentProvidersRouteContext } from '../agent-providers/agent-providers-routes';

export interface ProviderServiceDeps {
    agentProviders: AgentProvidersRouteContext;
    /** The provider a new chat uses when none is picked. */
    getDefaultProvider: () => string;
    /** This server's own REST base URL; model settings go through its /api/agent-providers routes. */
    getLocalBaseUrl?: () => string;
    /** Tests: how long a built provider list is served before a background refresh. */
    providersFreshMs?: number;
}

/** A catalog model as GET /api/agent-providers/:provider/models lists it. */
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

/** How long a built provider list is served before a background refresh. */
export const PROVIDERS_FRESH_MS = 30_000;

const EFFORT_NAMES: Record<string, string> = { minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' };

/** ProviderService over the agent-provider status and model catalog the admin page uses. Turned-off providers are left out. */
export function registerProviderService(router: ConnectRouter, deps: ProviderServiceDeps): void {
    const call = <T>(pathname: string, method = 'GET', body?: unknown) => {
        if (!deps.getLocalBaseUrl) {throw new ConnectError('model settings are not available on this server', Code.Unimplemented);}
        return loopbackJson<T>(deps.getLocalBaseUrl(), pathname, method, body);
    };
    const modelsPath = (provider: string) => {
        if (!provider) {throw new ConnectError('provider is required', Code.InvalidArgument);}
        return `/api/agent-providers/${encodeURIComponent(provider)}/models`;
    };
    // Building the list reads every provider's status and model catalog (~0.5 s on a
    // small VM). Answer from the last build and refresh in the background once it is
    // older than PROVIDERS_FRESH_MS; model setting changes drop it right away.
    type Providers = Awaited<ReturnType<typeof buildProviders>>;
    let cached: { at: number; value: Providers } | undefined;
    let building: Promise<Providers> | undefined;
    const rebuild = () => building ??= buildProviders().then(value => {
        cached = { at: Date.now(), value };
        return value;
    }).finally(() => { building = undefined; });
    const providers = async (): Promise<Providers> => {
        if (!cached) {return rebuild();}
        if (Date.now() - cached.at > (deps.providersFreshMs ?? PROVIDERS_FRESH_MS)) {rebuild().catch(() => { /* keep the last answer */ });}
        return cached.value;
    };
    const invalidate = () => { cached = undefined; };

    async function buildProviders() {
            const { providers } = await buildAgentProvidersResponse(deps.agentProviders);
            const enabled = providers.filter(p => p.enabled);
            const result = await Promise.all(enabled.map(async p => {
                const models = p.available ? await listProviderModels(deps.agentProviders, p.id) : [];
                return create(ProviderSchema, {
                    id: p.id,
                    name: p.label,
                    available: p.available,
                    unavailableReason: p.available ? '' : p.reason ?? '',
                    models: models.map(m => ({
                        id: m.id,
                        name: m.name || m.id,
                        efforts: (getSupportedReasoningEfforts(m as Parameters<typeof getSupportedReasoningEfforts>[0]) ?? [])
                            .map(e => ({ id: e, name: EFFORT_NAMES[e] ?? e })),
                    })),
                });
            }));
            return result;
    }

    const impl: ServiceImpl<typeof ProviderService> = {
        async listProviders() {
            return { providers: await providers(), defaultProvider: deps.getDefaultProvider() };
        },

        async listModels(req) {
            const { models } = await call<{ models?: CatalogModel[] }>(`${modelsPath(req.provider)}`);
            return { models: (models ?? []).map(toModel) };
        },

        async setEnabledModels(req) {
            const { enabledModels } = await call<{ enabledModels?: string[] }>(`${modelsPath(req.provider)}/enabled`, 'PUT', { enabledModels: req.modelIds });
            invalidate();
            return { modelIds: enabledModels ?? req.modelIds };
        },

        async listModelEfforts(req) {
            const { reasoningEfforts } = await call<{ reasoningEfforts?: Record<string, string> }>(`${modelsPath(req.provider)}/reasoning-efforts`);
            return { efforts: reasoningEfforts ?? {} };
        },

        async setModelEffort(req) {
            const { reasoningEfforts } = await call<{ reasoningEfforts?: Record<string, string> }>(
                `${modelsPath(req.provider)}/reasoning-efforts`, 'PUT', { modelId: req.modelId, effort: req.effort });
            invalidate();
            return { efforts: reasoningEfforts ?? {} };
        },
    };
    router.service(ProviderService, impl);
}

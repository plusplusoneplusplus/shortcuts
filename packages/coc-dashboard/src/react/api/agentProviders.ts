/**
 * Agent provider status, SDK installs, effort tiers and model queries over
 * ProviderService RPC, aimed at the same server (and through the same fetch)
 * as the clone-aware `CocClient` the caller holds.
 *
 * `agentProvidersApi(client)` answers in the shapes the old
 * `/api/agent-providers*` and `/api/providers/sdk/*` routes answered, so the
 * hooks and their caches stay as they were. Servers too old to have these RPCs
 * get the old routes instead.
 */

import type { EffortTier, Provider } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import type { AgentProviderStatus, AgentProvidersResponse, ModelQueryRequest, ProviderEffortTiersResponse, ProviderInstallStatus, ProviderModelQueryResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { Code, ConnectError } from '@connectrpc/connect';
import { call, type ProviderRpcTarget } from './providerModels';

export interface ProviderInstallStatusResponse {
    status: ProviderInstallStatus;
    error?: string;
}

export interface ProviderInstallResponse {
    status: string;
    message?: string;
}

type EffortTierKey = 'very-low' | 'low' | 'medium' | 'high';
type EffortTiersInput = Partial<Record<EffortTierKey, { model: string; reasoningEffort?: string | null }>>;

export interface AgentProvidersApi {
    /** Every provider, turned off or not, with its live status. */
    list(): Promise<AgentProvidersResponse>;
    installProvider(provider: string): Promise<ProviderInstallResponse>;
    getProviderInstallStatus(provider: string): Promise<ProviderInstallStatusResponse>;
    getEffortTiers(provider: string): Promise<ProviderEffortTiersResponse>;
    /** Full-map replace: tiers left out fall back to the provider defaults. */
    replaceEffortTiers(provider: string, effortTiers: EffortTiersInput): Promise<ProviderEffortTiersResponse>;
    queryModel(provider: string, request: ModelQueryRequest): Promise<ProviderModelQueryResponse>;
    /** Each provider's own SDK check, turned-off providers too, by provider id. */
    sdkAvailability(): Promise<Record<string, { available: boolean; error?: string }>>;
}

const INSTALL_STATUSES = new Set<string>(['not-installed', 'installing', 'installed', 'install-failed']);

export function toProviderStatus(p: Provider): AgentProviderStatus {
    return {
        id: p.id as AgentProviderStatus['id'],
        label: p.name || p.id,
        enabled: p.enabled,
        available: p.available,
        ...(p.locked ? { locked: true } : {}),
        ...(!p.available && p.unavailableReason ? { reason: p.unavailableReason } : {}),
        ...(INSTALL_STATUSES.has(p.installStatus) ? { installStatus: p.installStatus as ProviderInstallStatus } : {}),
    };
}

function toTierMap(raw: Record<string, EffortTier>) {
    return Object.fromEntries(Object.entries(raw).map(([key, t]) => [key, {
        model: t.model,
        reasoningEffort: t.effort || null,
        ...(t.source ? { source: t.source } : {}),
    }])) as ProviderEffortTiersResponse['effortTiers'];
}

const restProvider = (provider: string) => encodeURIComponent(provider);

/** The ProviderService target for a CoC client (its server's REST base and fetch). */
export function providerTargetOf(client: Pick<CocClient, 'options'>): ProviderRpcTarget {
    const { baseUrl, apiBasePath, fetch } = client.options;
    return { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch };
}

export function agentProvidersApi(client: Pick<CocClient, 'options'>): AgentProvidersApi {
    const target = providerTargetOf(client);
    const statuses = async () => call(target,
        async c => (await c.listProviders({ includeDisabled: true, statusOnly: true })).providers,
        async () => undefined);
    return {
        async list() {
            return call(target,
                async c => ({ providers: (await c.listProviders({ includeDisabled: true, statusOnly: true })).providers.map(toProviderStatus) }),
                rest => rest<AgentProvidersResponse>('/agent-providers'));
        },

        async sdkAvailability() {
            return call(target,
                async c => Object.fromEntries((await c.listProviders({ includeDisabled: true, statusOnly: true, checkSdk: true })).providers
                    .map(p => [p.id, { available: p.sdkAvailable, ...(p.sdkError ? { error: p.sdkError } : {}) }])),
                rest => rest<Record<string, { available: boolean; error?: string }>>('/admin/providers/availability'));
        },

        async installProvider(provider) {
            return call(target,
                async c => {
                    try {
                        const { status, message } = await c.installProvider({ provider });
                        return { status, ...(message ? { message } : {}) };
                    } catch (error) {
                        // A second click while the install runs: the first one keeps going.
                        if (error instanceof ConnectError && error.code === Code.AlreadyExists) {return { status: 'installing', message: error.rawMessage };}
                        throw error;
                    }
                },
                rest => rest<ProviderInstallResponse>(`/providers/sdk/${restProvider(provider)}/install`, { method: 'POST', body: {} }));
        },

        async getProviderInstallStatus(provider) {
            const list = await statuses();
            if (!list) {return legacyGet<ProviderInstallStatusResponse>(target, `/providers/sdk/${restProvider(provider)}/install-status`);}
            const p = list.find(entry => entry.id === provider);
            const status = (p && INSTALL_STATUSES.has(p.installStatus) ? p.installStatus : 'not-installed') as ProviderInstallStatus;
            return { status, ...(p?.installError ? { error: p.installError } : {}) };
        },

        async getEffortTiers(provider) {
            return call(target,
                async c => {
                    const { tiers, defaults } = await c.getEffortTiers({ provider });
                    return { provider, effortTiers: toTierMap(tiers), defaults: toTierMap(defaults) as ProviderEffortTiersResponse['defaults'] };
                },
                rest => rest<ProviderEffortTiersResponse>(`/agent-providers/${restProvider(provider)}/effort-tiers`));
        },

        async replaceEffortTiers(provider, effortTiers) {
            return call(target,
                async c => {
                    const tiers: Record<string, { model: string; effort: string }> = {};
                    for (const [key, entry] of Object.entries(effortTiers)) {
                        if (entry) {tiers[key] = { model: entry.model, effort: entry.reasoningEffort ?? '' };}
                    }
                    const res = await c.setEffortTiers({ provider, tiers });
                    return { provider, effortTiers: toTierMap(res.tiers), defaults: toTierMap(res.defaults) as ProviderEffortTiersResponse['defaults'] };
                },
                rest => rest<ProviderEffortTiersResponse>(`/agent-providers/${restProvider(provider)}/effort-tiers`, { method: 'PUT', body: { effortTiers } }));
        },

        async queryModel(provider, request) {
            const startedAt = Date.now();
            try {
                return await call<ProviderModelQueryResponse>(target,
                    async c => {
                        const res = await c.queryModel({ provider, prompt: request.prompt, model: request.model ?? '', timeoutMs: request.timeoutMs ?? 0 });
                        return {
                            success: true, provider, response: res.response,
                            ...(res.model ? { model: res.model } : {}),
                            ...(res.sessionId ? { sessionId: res.sessionId } : {}),
                            durationMs: Number(res.durationMs),
                        };
                    },
                    rest => rest<ProviderModelQueryResponse>(`/agent-providers/${restProvider(provider)}/models/query`, { method: 'POST', body: request }));
            } catch (error) {
                // A provider that answered with an error: show its message, like the old route's 502 body.
                return {
                    success: false, provider,
                    error: error instanceof Error ? error.message : 'Model query failed',
                    ...(request.model ? { model: request.model } : {}),
                    durationMs: Date.now() - startedAt,
                };
            }
        },
    };
}

async function legacyGet<R>(target: ProviderRpcTarget, path: string): Promise<R> {
    const base = target.apiBase.replace(/\/+$/, '');
    const url = `${/\/api$/.test(base) ? base : `${base}/api`}${path}`;
    const response = await (target.fetch ?? ((u: string) => fetch(u)))(url);
    if (!response.ok) {throw new Error(`GET ${path} failed: ${response.status}`);}
    return await response.json() as R;
}

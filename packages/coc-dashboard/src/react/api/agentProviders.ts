/**
 * Agent provider status, SDK installs, effort tiers and model queries over ExtensionService (EXTENSION_KIND_PROVIDER,
 * ids `provider:<id>`), aimed at the same server (and through the same fetch) as the clone-aware `CocClient` the
 * caller holds.
 */

import { ExtensionKind, type EffortTier, type Extension } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from './coc-client';
import type { AgentProviderStatus, AgentProvidersResponse, ModelQueryRequest, ProviderEffortTiersResponse, ProviderInstallStatus, ProviderModelQueryResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { Code, ConnectError } from '@connectrpc/connect';
import { afterOpenChat } from './backgroundReads';
import { call, getAgentProvider, updateAgentProvider, type ProviderRpcTarget } from './providerModels';
import { tr } from '../../i18n';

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

const keyOf = (x: Extension) => x.id.replace(/^provider:/, '');

export function toProviderStatus(x: Extension): AgentProviderStatus {
    const p = x.agentProvider;
    const available = p?.available ?? false;
    return {
        id: keyOf(x) as AgentProviderStatus['id'],
        label: x.name || keyOf(x),
        enabled: x.enabled,
        available,
        ...(p?.locked ? { locked: true } : {}),
        ...(!available && p?.unavailableReason ? { reason: p.unavailableReason } : {}),
        ...(p && INSTALL_STATUSES.has(p.installStatus) ? { installStatus: p.installStatus as ProviderInstallStatus } : {}),
        ...(p?.toolVersion ? { toolVersion: p.toolVersion } : {}),
    };
}

function toTierMap(raw: Record<string, EffortTier>) {
    return Object.fromEntries(Object.entries(raw).map(([key, t]) => [key, {
        model: t.model,
        reasoningEffort: t.effort || null,
        ...(t.source ? { source: t.source } : {}),
    }])) as ProviderEffortTiersResponse['effortTiers'];
}

/** The ExtensionService target for a CoC client (its server's REST base and fetch). */
export function providerTargetOf(client: Pick<CocClient, 'options'>): ProviderRpcTarget {
    const { baseUrl, apiBasePath, fetch } = client.options;
    return { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch };
}

export function agentProvidersApi(client: Pick<CocClient, 'options'>): AgentProvidersApi {
    const target = providerTargetOf(client);
    const statuses = (flags: { checkSdk?: boolean } = {}) => call(target,
        async c => (await c.listExtensions({ kinds: [ExtensionKind.PROVIDER], ...flags })).extensions);
    const tiersOf = (provider: string, p: { effortTiers: Record<string, EffortTier>; effortTierDefaults: Record<string, EffortTier> }): ProviderEffortTiersResponse => ({
        provider, effortTiers: toTierMap(p.effortTiers), defaults: toTierMap(p.effortTierDefaults) as ProviderEffortTiersResponse['defaults'],
    });
    return {
        async list() {
            return afterOpenChat(async () => ({ providers: (await statuses()).map(toProviderStatus) }));
        },

        async sdkAvailability() {
            return Object.fromEntries((await statuses({ checkSdk: true }))
                .map(x => [keyOf(x), { available: x.agentProvider?.sdkAvailable ?? false, ...(x.agentProvider?.sdkError ? { error: x.agentProvider.sdkError } : {}) }]));
        },

        async installProvider(provider) {
            return call(target, async c => {
                try {
                    const { extension } = await c.installExtension({ kind: ExtensionKind.PROVIDER, source: provider });
                    return { status: extension?.agentProvider?.installStatus || 'installing' };
                } catch (error) {
                    // A second click while the install runs: the first one keeps going.
                    if (error instanceof ConnectError && error.code === Code.AlreadyExists) {return { status: 'installing', message: error.rawMessage };}
                    throw error;
                }
            });
        },

        async getProviderInstallStatus(provider) {
            const p = (await statuses()).find(entry => keyOf(entry) === provider)?.agentProvider;
            const status = (p && INSTALL_STATUSES.has(p.installStatus) ? p.installStatus : 'not-installed') as ProviderInstallStatus;
            return { status, ...(p?.installError ? { error: p.installError } : {}) };
        },

        async getEffortTiers(provider) {
            return call(target, async c => tiersOf(provider, await getAgentProvider(c, provider)));
        },

        async replaceEffortTiers(provider, effortTiers) {
            return call(target, async c => {
                const tiers: Record<string, EffortTier> = {};
                for (const [key, entry] of Object.entries(effortTiers)) {
                    if (entry) {tiers[key] = { model: entry.model, effort: entry.reasoningEffort ?? '' } as EffortTier;}
                }
                return tiersOf(provider, await updateAgentProvider(c, provider, { effortTiers: tiers }, 'effort_tiers'));
            });
        },

        async queryModel(provider, request) {
            const startedAt = Date.now();
            try {
                return await call<ProviderModelQueryResponse>(target, async c => {
                    const res = await c.queryModel({ provider, prompt: request.prompt, model: request.model ?? '', timeoutMs: request.timeoutMs ?? 0 });
                    return {
                        success: true, provider, response: res.response,
                        ...(res.model ? { model: res.model } : {}),
                        ...(res.sessionId ? { sessionId: res.sessionId } : {}),
                        durationMs: Number(res.durationMs),
                    };
                });
            } catch (error) {
                // A provider that answered with an error: show its message.
                return {
                    success: false, provider,
                    error: error instanceof Error ? error.message : tr('servers.modelQueryFailed'),
                    ...(request.model ? { model: request.model } : {}),
                    durationMs: Date.now() - startedAt,
                };
            }
        },
    };
}

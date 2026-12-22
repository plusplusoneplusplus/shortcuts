/**
 * A provider's model catalog and model settings over ExtensionService (EXTENSION_KIND_PROVIDER, ids `provider:<id>`).
 *
 * Answers keep the shapes the dashboard cached from the old `/api/agent-providers/:provider/models*` routes, so the
 * hooks' session cache and their model mapping stay as they were.
 */

import { ConnectError } from '@connectrpc/connect';
import { dashboardRemoteBaseUrl } from '@plusplusoneplusplus/coc-shared/coc';
import { ExtensionService, type AgentProvider, type Model } from '@plusplusoneplusplus/coc-api';
import { createRpcClient } from './rpc';
import { getApiBase } from '../utils/config';
import { tr } from '../../i18n';

/** Where the call goes: a REST base (`/api`, a remote origin, an agent prefix) and its fetch. */
export interface ProviderRpcTarget {
    apiBase: string;
    fetch?: (url: string, init?: RequestInit) => Promise<Response>;
}

/** A catalog model in the shape the models route answered. */
export interface CatalogModel {
    id: string;
    name?: string;
    enabled: boolean;
    supportedReasoningEfforts: string[];
    defaultReasoningEffort?: string;
    capabilities: {
        supports: { vision: boolean; reasoningEffort: boolean };
        limits: { max_context_window_tokens?: number; max_prompt_tokens?: number };
    };
    billing?: { multiplier?: number; tokenPrices?: { longContext?: { contextMax: number } } };
}

/** The target for a server origin (`https://m.test`), or the page's own server. */
export function providerTargetFor(baseUrl?: string): ProviderRpcTarget {
    return baseUrl ? { apiBase: dashboardRemoteBaseUrl(baseUrl, globalThis.location?.origin) } : { apiBase: getApiBase() };
}

const tokens = (value: bigint) => (value > 0n ? Number(value) : undefined);

export function toCatalogModel(m: Model): CatalogModel {
    const efforts = m.efforts.map(e => e.id);
    const billing = m.billingMultiplier || m.longContextMaxTokens > 0n
        ? {
            ...(m.billingMultiplier ? { multiplier: m.billingMultiplier } : {}),
            ...(m.longContextMaxTokens > 0n ? { tokenPrices: { longContext: { contextMax: Number(m.longContextMaxTokens) } } } : {}),
        }
        : undefined;
    return {
        id: m.id,
        ...(m.name && m.name !== m.id ? { name: m.name } : {}),
        enabled: m.enabled,
        supportedReasoningEfforts: efforts,
        ...(m.defaultEffort ? { defaultReasoningEffort: m.defaultEffort } : {}),
        capabilities: {
            supports: { vision: m.vision, reasoningEffort: efforts.length > 0 },
            limits: { max_context_window_tokens: tokens(m.contextWindowTokens), max_prompt_tokens: tokens(m.maxPromptTokens) },
        },
        ...(billing ? { billing } : {}),
    };
}

/** Runs an RPC; a Connect error becomes a plain Error with the server's message. */
export async function call<T>(target: ProviderRpcTarget | undefined, run: (client: ReturnType<typeof clientFor>) => Promise<T>): Promise<T> {
    try {
        return await run(clientFor(target));
    } catch (error) {
        if (error instanceof ConnectError) {throw new Error(error.rawMessage || error.message);}
        throw error;
    }
}

export function clientFor(target: ProviderRpcTarget | undefined) {
    return createRpcClient(ExtensionService, target ?? providerTargetFor());
}

export const providerId = (provider: string) => `provider:${provider}`;

/** A provider's whole catalog and model settings (GetExtension "provider:<id>"). */
export async function getAgentProvider(c: ReturnType<typeof clientFor>, provider: string): Promise<AgentProvider> {
    const { extension } = await c.getExtension({ id: providerId(provider) });
    if (!extension?.agentProvider) {throw new Error(tr('servers.unknownProviderProvider', { provider }));}
    return extension.agentProvider;
}

/** Writes the named agent_provider fields and answers the provider after the write. */
export async function updateAgentProvider(
    c: ReturnType<typeof clientFor>, provider: string, fields: Partial<Pick<AgentProvider, 'enabledModels' | 'modelEfforts' | 'effortTiers'>>, path: string,
): Promise<AgentProvider> {
    const { extension } = await c.updateExtension({ extension: { id: providerId(provider), agentProvider: fields }, updateMask: { paths: [`agent_provider.${path}`] } });
    if (!extension?.agentProvider) {throw new Error(tr('servers.unknownProviderProvider', { provider }));}
    return extension.agentProvider;
}

export async function listProviderModels(provider: string, target?: ProviderRpcTarget): Promise<{ provider: string; models: CatalogModel[] }> {
    return call(target, async c => ({ provider, models: (await getAgentProvider(c, provider)).models.map(toCatalogModel) }));
}

export async function setEnabledModels(provider: string, modelIds: string[], target?: ProviderRpcTarget): Promise<{ provider: string; enabledModels: string[] }> {
    return call(target, async c => ({ provider, enabledModels: (await updateAgentProvider(c, provider, { enabledModels: modelIds }, 'enabled_models')).enabledModels }));
}

export async function getModelEfforts(provider: string, target?: ProviderRpcTarget): Promise<{ provider: string; reasoningEfforts: Record<string, string> }> {
    return call(target, async c => ({ provider, reasoningEfforts: (await getAgentProvider(c, provider)).modelEfforts }));
}

/** Saves (or, with an empty effort, clears) one model's default effort. */
export async function setModelEffort(provider: string, modelId: string, effort: string, target?: ProviderRpcTarget): Promise<{ provider: string; reasoningEfforts: Record<string, string> }> {
    return call(target, async c => {
        const next = { ...(await getAgentProvider(c, provider)).modelEfforts };
        if (effort) {next[modelId] = effort;} else {delete next[modelId];}
        return { provider, reasoningEfforts: (await updateAgentProvider(c, provider, { modelEfforts: next }, 'model_efforts')).modelEfforts };
    });
}

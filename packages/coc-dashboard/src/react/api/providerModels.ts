/**
 * A provider's model catalog and model settings over ProviderService RPC.
 *
 * Answers keep the shapes the dashboard cached from the old
 * `/api/agent-providers/:provider/models*` routes, so the hooks' session
 * cache and their model mapping stay as they were.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { ProviderService, type Model } from '@plusplusoneplusplus/coc-api';
import { createRpcClient } from './rpc';
import { getApiBase } from '../utils/config';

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
    return baseUrl ? { apiBase: baseUrl } : { apiBase: getApiBase() };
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

/**
 * Run an RPC; on a server too old to have it (HTTP 404, which Connect reports as
 * Unimplemented) quietly use the REST route that server still has instead.
 */
export async function call<T>(
    target: ProviderRpcTarget | undefined,
    run: (client: ReturnType<typeof clientFor>) => Promise<T>,
    legacy: (rest: <R>(path: string, init?: { method: string; body: unknown }) => Promise<R>) => Promise<T>,
): Promise<T> {
    try {
        return await run(clientFor(target));
    } catch (error) {
        if (error instanceof ConnectError && error.code === Code.Unimplemented) {return legacy((path, init) => legacyRest(target, path, init));}
        if (error instanceof ConnectError) {throw new Error(error.rawMessage || error.message);}
        throw error;
    }
}

/** A REST call to `/api<path>` on the target's server (servers older than API 17). */
async function legacyRest<R>(target: ProviderRpcTarget | undefined, path: string, init?: { method: string; body: unknown }): Promise<R> {
    const base = (target ?? providerTargetFor()).apiBase.replace(/\/+$/, '');
    const url = `${/\/api$/.test(base) ? base : `${base}/api`}${path}`;
    const doFetch = target?.fetch ?? ((u: string, i?: RequestInit) => fetch(u, i));
    const response = await doFetch(url, init ? { method: init.method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(init.body) } : undefined);
    if (!response.ok) {throw new Error(`${init?.method ?? 'GET'} ${path} failed: ${response.status}`);}
    return await response.json() as R;
}

const restPath = (provider: string, suffix = '') => `/agent-providers/${encodeURIComponent(provider)}/models${suffix}`;

function clientFor(target: ProviderRpcTarget | undefined) {
    return createRpcClient(ProviderService, target ?? providerTargetFor());
}

export async function listProviderModels(provider: string, target?: ProviderRpcTarget): Promise<{ provider: string; models: CatalogModel[] }> {
    return call(target, async c => ({ provider, models: (await c.listModels({ provider })).models.map(toCatalogModel) }),
        rest => rest(restPath(provider)));
}

export async function setEnabledModels(provider: string, modelIds: string[], target?: ProviderRpcTarget): Promise<{ provider: string; enabledModels: string[] }> {
    return call(target, async c => ({ provider, enabledModels: (await c.setEnabledModels({ provider, modelIds })).modelIds }),
        rest => rest(restPath(provider, '/enabled'), { method: 'PUT', body: { enabledModels: modelIds } }));
}

export async function getModelEfforts(provider: string, target?: ProviderRpcTarget): Promise<{ provider: string; reasoningEfforts: Record<string, string> }> {
    return call(target, async c => ({ provider, reasoningEfforts: (await c.listModelEfforts({ provider })).efforts }),
        rest => rest(restPath(provider, '/reasoning-efforts')));
}

export async function setModelEffort(provider: string, modelId: string, effort: string, target?: ProviderRpcTarget): Promise<{ provider: string; reasoningEfforts: Record<string, string> }> {
    return call(target, async c => ({ provider, reasoningEfforts: (await c.setModelEffort({ provider, modelId, effort })).efforts }),
        rest => rest(restPath(provider, '/reasoning-efforts'), { method: 'PUT', body: { modelId, effort } }));
}

/**
 * useModels — fetches available models from a provider's model endpoint.
 *
 * Delegates to the provider-scoped GET /api/agent-providers/:provider/models endpoint. Consumers may pass an explicit
 * provider; otherwise the dashboard's active/default provider is used for backwards compatibility.
 */
import { listProviderModels, providerTargetFor } from '../api/providerModels';
import { useState, useEffect, useCallback } from 'react';
import { getSupportedReasoningEfforts, KNOWN_REASONING_EFFORTS } from '@plusplusoneplusplus/coc-shared/models/model-reasoning';
import { getSpaCocClientErrorMessage } from '../api/cocClient';
import { getActiveProvider } from '../utils/config';
import { getOrFetchConfig, peekConfig, invalidateConfig, configCacheKey } from '../api/staticConfigCache';
import { tr } from '../../i18n';

/** Billing metadata preserved from the model catalog (e.g. tokenPrices.longContext.contextMax). */
export interface ModelBillingInfo {
    multiplier?: number;
    tokenPrices?: {
        longContext?: { contextMax?: number; [key: string]: unknown };
        [key: string]: unknown;
    };
    [key: string]: unknown;
}

export interface ModelInfo {
    id: string;
    tokenLimit: number;
    name?: string;
    enabled: boolean;
    capabilities?: {
        supports: { vision: boolean; reasoningEffort: boolean };
        limits: { max_context_window_tokens: number; max_prompt_tokens?: number };
    };
    /** Reasoning efforts the model accepts (e.g. ['low','medium','high','xhigh']). Empty when unknown. */
    supportedReasoningEfforts: string[];
    /** Default reasoning effort the model picks when none is requested. */
    defaultReasoningEffort?: string;
    /** Billing metadata, including long-context tier support. */
    billing?: ModelBillingInfo;
}

interface RawModel {
    id: string;
    name?: string;
    enabled?: boolean;
    capabilities?: {
        supports?: {
            vision?: boolean;
            reasoningEffort?: boolean;
            /** Raw provider levels, subject to the SDK reasoningEffort opt-out. */
            reasoning_effort?: unknown;
        };
        limits?: { max_context_window_tokens?: number; max_prompt_tokens?: number };
    };
    /** SDK contract field with the supported reasoning efforts. */
    supportedReasoningEfforts?: unknown;
    defaultReasoningEffort?: unknown;
    billing?: ModelBillingInfo;
}

type KnownReasoningEffort = typeof KNOWN_REASONING_EFFORTS[number];

function normalizeDefaultReasoningEffort(value: unknown, supported: string[]): string | undefined {
    if (typeof value !== 'string') return undefined;
    if (!supported.includes(value)) return undefined;
    return value as KnownReasoningEffort;
}

function mapModel(m: RawModel): ModelInfo {
    const supported = getSupportedReasoningEfforts(m);
    const supportedReasoningEfforts = KNOWN_REASONING_EFFORTS.filter(e => supported?.includes(e));
    const defaultReasoningEffort = normalizeDefaultReasoningEffort(m.defaultReasoningEffort, supportedReasoningEfforts);
    const reasoningEffort = supportedReasoningEfforts.length > 0
        ? true
        : (m.capabilities?.supports?.reasoningEffort ?? false);
    return {
        id: m.id,
        tokenLimit: m.capabilities?.limits?.max_context_window_tokens ?? 0,
        name: m.name,
        enabled: m.enabled ?? false,
        capabilities: {
            supports: {
                vision: m.capabilities?.supports?.vision ?? false,
                reasoningEffort,
            },
            limits: {
                max_context_window_tokens: m.capabilities?.limits?.max_context_window_tokens ?? 0,
                max_prompt_tokens: m.capabilities?.limits?.max_prompt_tokens,
            },
        },
        supportedReasoningEfforts,
        defaultReasoningEffort,
        // Preserve billing metadata (long-context tier support) for future consumers.
        ...(m.billing !== undefined ? { billing: m.billing } : {}),
    };
}

/** Maps a raw provider models response (`{ models }`) into ModelInfo[]. */
function mapModelsResponse(data: unknown): ModelInfo[] {
    const models = (data as { models?: unknown } | null | undefined)?.models;
    return Array.isArray(models) ? models.map(mapModel) : [];
}

/**
 * Fetches models from the active provider's catalog. All model consumers (chat picker, queue dialogs, etc.) use this
 * hook so they automatically reflect the active provider's model list.
 */
export function useModels(providerOverride?: string, baseUrl?: string, enabled = true): { models: ModelInfo[]; loading: boolean; error: string | null; reload: () => void } {
    const provider = providerOverride ?? getActiveProvider();
    const modelsKey = configCacheKey.models(provider, baseUrl);
    // Seed from the session cache so a warm reopen (provider already seen this
    // session) paints the catalog immediately with no loading flash.
    const [models, setModels] = useState<ModelInfo[]>(() => {
        const cached = peekConfig(modelsKey);
        return cached !== undefined ? mapModelsResponse(cached) : [];
    });
    const [loading, setLoading] = useState(() => peekConfig(modelsKey) === undefined);
    const [error, setError] = useState<string | null>(null);
    const [reloadToken, setReloadToken] = useState(0);

    const load = useCallback(() => {
        // Force a fresh fetch: drop the cached response so the effect refetches.
        invalidateConfig(configCacheKey.models(provider, baseUrl));
        setReloadToken(token => token + 1);
    }, [provider, baseUrl]);

    useEffect(() => {
        const key = configCacheKey.models(provider, baseUrl);
        // Warm cache hit — serve synchronously without clearing models or
        // flipping to a loading state, so a conversation switch does not flash.
        const cached = peekConfig(key);
        if (cached !== undefined) {
            setModels(mapModelsResponse(cached));
            setError(null);
            setLoading(false);
            return;
        }
        // Not asked yet (the chat page loads its messages first); the effect runs again once enabled.
        if (!enabled) return;
        setLoading(true);
        setError(null);
        setModels([]);
        let cancelled = false;
        getOrFetchConfig(key, () => listProviderModels(provider, providerTargetFor(baseUrl)))
            .then((data: unknown) => {
                if (cancelled) return;
                setModels(mapModelsResponse(data));
            })
            .catch((e: unknown) => {
                if (!cancelled) setError(getSpaCocClientErrorMessage(e, tr('servers.failedToLoadModels')));
            })
            .finally(() => {
                if (!cancelled) setLoading(false);
            });
        return () => { cancelled = true; };
    }, [provider, baseUrl, reloadToken, enabled]);

    return { models, loading, error, reload: load };
}

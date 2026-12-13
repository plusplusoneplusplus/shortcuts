/**
 * useProviderModels — provider-scoped model hooks.
 * Fetches model catalog, enabled/reasoning-effort state, and query
 * operations from GET /api/agent-providers/:provider/models*.
 */
import { getModelEfforts, listProviderModels, providerTargetFor, setEnabledModels, setModelEffort, type ProviderRpcTarget } from '../api/providerModels';
import { useState, useEffect, useCallback } from 'react';
import {
    getSupportedReasoningEfforts,
    KNOWN_REASONING_EFFORTS,
} from '@plusplusoneplusplus/coc-shared/models/model-reasoning';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import { getSpaCocClientErrorMessage } from '../api/cocClient';
import { getOrFetchConfig, peekConfig, invalidateConfig, configCacheKey } from '../api/staticConfigCache';

/** Billing metadata preserved from the model catalog (e.g. tokenPrices.longContext.contextMax). */
export interface ProviderModelBillingInfo {
    multiplier?: number;
    tokenPrices?: {
        longContext?: { contextMax?: number; [key: string]: unknown };
        [key: string]: unknown;
    };
    [key: string]: unknown;
}

export interface ProviderModelInfo {
    id: string;
    tokenLimit: number;
    name?: string;
    enabled: boolean;
    capabilities?: {
        supports: { vision: boolean; reasoningEffort: boolean };
        limits: { max_context_window_tokens: number; max_prompt_tokens?: number };
    };
    supportedReasoningEfforts: string[];
    defaultReasoningEffort?: string;
    /** Billing metadata, including long-context tier support. Preserved verbatim from the catalog. */
    billing?: ProviderModelBillingInfo;
}

interface RawModel {
    id: string;
    name?: string;
    enabled?: boolean;
    capabilities?: {
        supports?: {
            vision?: boolean;
            reasoningEffort?: boolean;
            reasoning_effort?: unknown;
        };
        limits?: { max_context_window_tokens?: number; max_prompt_tokens?: number };
    };
    supportedReasoningEfforts?: unknown;
    defaultReasoningEffort?: unknown;
    billing?: ProviderModelBillingInfo;
}

function normalizeDefaultReasoningEffort(value: unknown, supported: string[]): string | undefined {
    if (typeof value !== 'string') return undefined;
    if (!supported.includes(value)) return undefined;
    return value;
}

function mapModel(m: RawModel): ProviderModelInfo {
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

/** Maps a raw provider models response (`{ models }`) into ProviderModelInfo[]. */
function mapModelsResponse(data: unknown): ProviderModelInfo[] {
    const models = (data as { models?: unknown } | null | undefined)?.models;
    return Array.isArray(models) ? models.map(mapModel) : [];
}

export type AgentProvider = 'copilot' | 'codex' | 'claude' | 'opencode' | 'freehand';

/**
 * Owning server for provider-model reads/writes: `baseUrl` scopes the shared
 * caches, `client` (when given) carries the requests — Desktop Admin passes
 * its target-scoped client. Both omitted means the page origin.
 */
export interface ProviderModelsOwner {
    baseUrl?: string;
    client?: CocClient;
    /** The Admin target's RPC route: its REST base and scoped fetch. */
    target?: ProviderRpcTarget;
}

function ownerTarget(owner?: ProviderModelsOwner): ProviderRpcTarget {
    return owner?.target ?? providerTargetFor(owner?.baseUrl);
}

export function useProviderModels(provider: AgentProvider, owner?: ProviderModelsOwner): {
    models: ProviderModelInfo[];
    loading: boolean;
    error: string | null;
    reload: () => void;
} {
    const baseUrl = owner?.baseUrl;
    const modelsKey = configCacheKey.models(provider, baseUrl);
    // Seed from the session cache so a warm reopen paints with no loading flash.
    const [models, setModels] = useState<ProviderModelInfo[]>(() => {
        const cached = peekConfig(modelsKey);
        return cached !== undefined ? mapModelsResponse(cached) : [];
    });
    const [loading, setLoading] = useState(() => peekConfig(modelsKey) === undefined);
    const [error, setError] = useState<string | null>(null);

    const load = useCallback(() => {
        const key = configCacheKey.models(provider, baseUrl);
        const cached = peekConfig(key);
        if (cached !== undefined) {
            setModels(mapModelsResponse(cached));
            setError(null);
            setLoading(false);
            return;
        }
        setLoading(true);
        setError(null);
        getOrFetchConfig(key, () => listProviderModels(provider, ownerTarget(owner)))
            .then((data: unknown) => {
                setModels(mapModelsResponse(data));
            })
            .catch((e: unknown) => { setError(getSpaCocClientErrorMessage(e, `Failed to load ${provider} models`)); })
            .finally(() => setLoading(false));
    }, [provider, baseUrl, owner?.client]);

    useEffect(() => { load(); }, [load]);

    /** Explicit reload: drop the cached catalog first so the fetch is fresh. */
    const reload = useCallback(() => {
        invalidateConfig(configCacheKey.models(provider, baseUrl));
        load();
    }, [provider, baseUrl, load]);

    return { models, loading, error, reload };
}

export function useProviderModelConfig(provider: AgentProvider, owner?: ProviderModelsOwner): {
    models: ProviderModelInfo[];
    loading: boolean;
    error: string | null;
    saving: boolean;
    reload: () => void;
    toggleModel: (modelId: string, enabled: boolean) => Promise<void>;
    reasoningEfforts: Record<string, string>;
    setReasoningEffort: (modelId: string, effort: string) => Promise<void>;
} {
    const { models, loading, error, reload } = useProviderModels(provider, owner);
    const baseUrl = owner?.baseUrl;
    const [localModels, setLocalModels] = useState<ProviderModelInfo[]>([]);
    const [saving, setSaving] = useState(false);
    const [reasoningEfforts, setReasoningEfforts] = useState<Record<string, string>>({});

    useEffect(() => {
        setLocalModels(models);
    }, [models]);

    useEffect(() => {
        let cancelled = false;
        getOrFetchConfig(
            configCacheKey.reasoningEfforts(provider, baseUrl),
            () => getModelEfforts(provider, ownerTarget(owner)),
        )
            .then((data) => {
                if (cancelled) return;
                if (data?.reasoningEfforts && typeof data.reasoningEfforts === 'object') {
                    setReasoningEfforts(data.reasoningEfforts);
                }
            })
            .catch(() => { /* reasoning efforts are optional */ });
        return () => { cancelled = true; };
    }, [provider, baseUrl, owner?.client]);

    const toggleModel = useCallback(async (modelId: string, enabled: boolean) => {
        setLocalModels(prev => prev.map(m => m.id === modelId ? { ...m, enabled } : m));
        setSaving(true);
        try {
            const updated = localModels.map(m => m.id === modelId ? { ...m, enabled } : m);
            const enabledModels = updated.filter(m => m.id === modelId ? enabled : m.enabled).map(m => m.id);
            await setEnabledModels(provider, enabledModels, ownerTarget(owner));
            // Enabled-model set changed — drop the cached catalog so other
            // consumers (e.g. the chat model picker) refetch (AC-05).
            invalidateConfig(configCacheKey.models(provider, baseUrl));
        } catch {
            setLocalModels(models);
        } finally {
            setSaving(false);
        }
    }, [localModels, models, provider, baseUrl, owner?.client]);

    const setReasoningEffortFn = useCallback(async (modelId: string, effort: string) => {
        const prev = { ...reasoningEfforts };
        if (effort === '') {
            const next = { ...reasoningEfforts };
            delete next[modelId];
            setReasoningEfforts(next);
        } else {
            setReasoningEfforts({ ...reasoningEfforts, [modelId]: effort });
        }
        try {
            await setModelEffort(provider, modelId, effort, ownerTarget(owner));
            // Reasoning-effort map changed — drop the cached map so the next
            // read refetches (AC-05).
            invalidateConfig(configCacheKey.reasoningEfforts(provider, baseUrl));
        } catch {
            setReasoningEfforts(prev);
        }
    }, [reasoningEfforts, provider, baseUrl, owner?.client]);

    return { models: localModels, loading, error, saving, reload, toggleModel, reasoningEfforts, setReasoningEffort: setReasoningEffortFn };
}

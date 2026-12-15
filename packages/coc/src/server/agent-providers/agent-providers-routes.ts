/**
 * Agent provider status, model settings, effort tiers and model queries.
 * ExtensionService (rpc/provider-extensions.ts, EXTENSION_KIND_PROVIDER) serves these, and account quota
 * (ListProviders `quota`, from quota-cache.ts); there are no REST routes.
 *
 * Provider status covers Copilot, Codex, Claude, OpenCode and Freehand.
 *
 * Copilot is always enabled, available, and locked.
 * Codex status is derived from:
 *   - `codex.enabled` in live runtime config (enabled flag)
 *   - `@openai/codex-sdk` SDK availability check (available flag)
 * Claude status is derived from:
 *   - `claude.enabled` in live runtime config (enabled flag)
 *   - `@anthropic-ai/claude-agent-sdk` SDK availability check (available flag)
 */

import { Code, ConnectError } from '@connectrpc/connect';
import type { RuntimeConfigService } from '../../config/runtime-config-service';
import type { AgentProviderStatus, AgentProvidersResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { getSupportedReasoningEfforts } from '@plusplusoneplusplus/coc-shared/models/model-reasoning';
import type {
    CopilotSDKService,
    IAvailabilityResult,
    CodexSDKService,
    ClaudeSDKService,
    ISDKService,
} from '@plusplusoneplusplus/coc-agent-sdk';
import type { ModelInfo } from '@plusplusoneplusplus/coc-shared';
import { getAllModels, modelMetadataStore, sdkServiceRegistry, SDK_PROVIDER_COPILOT, SDK_PROVIDER_CODEX, SDK_PROVIDER_CLAUDE, SDK_PROVIDER_OPENCODE, SDK_PROVIDER_FREEHAND, mergeEffortTiersWithDefaults, getDefaultEffortTiers, type MergedEffortTiersMap, type EffortTierDefaultsMap } from '@plusplusoneplusplus/coc-agent-sdk';
import { createCache } from '../cache';
import { getResolvedInstallState } from '../providers/provider-install';
import type { CLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import type { AgentProvidersQuotaCache, AgentProvidersQuotaContext } from './quota-cache';

export interface AgentProvidersRouteContext extends AgentProvidersQuotaContext {
    runtimeConfigService: RuntimeConfigService;
    /** Checks Codex SDK availability. Resolved per-request; the service caches the result. */
    getCodexAvailability: () => Promise<IAvailabilityResult>;
    /** Checks Claude SDK availability. Resolved per-request; the service caches the result. */
    getClaudeAvailability: () => Promise<IAvailabilityResult>;
    /** Checks OpenCode SDK availability. Resolved per-request; the service caches the result. */
    getOpenCodeAvailability: () => Promise<IAvailabilityResult>;
    /** Checks Freehand availability (an ACP handshake with `freehand acp`). Optional; the service caches the result. */
    getFreehandAvailability?: () => Promise<IAvailabilityResult>;
    /** Optional: getter for Copilot account quota. Used by the quota endpoint. */
    getCopilotSdkService?: () => CopilotSDKService;
    /** Optional: getter for Codex account quota. Used by the quota endpoint. */
    getCodexSdkService?: () => CodexSDKService | undefined;
    /** Optional: getter for Claude account quota. Used by the quota endpoint. */
    getClaudeSdkService?: () => ClaudeSDKService | undefined;
    /** Optional: getter for OpenCode SDK service. Used for model queries. OpenCode has no quota API. */
    getOpenCodeSdkService?: () => ISDKService | undefined;
    /** Optional: getter for the Freehand ACP service. Used for model queries. Freehand has no quota API. */
    getFreehandSdkService?: () => ISDKService | undefined;
    configPath?: string;
    loadConfigFile: (p?: string) => CLIConfig | undefined;
    writeConfigFile: (p: string, c: CLIConfig) => void;
    getConfigFilePath: () => string;
    quotaCache?: AgentProvidersQuotaCache;
}

/** Build the providers array from live config + SDK state. Exported for unit testing. */
export async function buildAgentProvidersResponse(ctx: AgentProvidersRouteContext): Promise<AgentProvidersResponse> {
    const config = ctx.runtimeConfigService.config;
    const codexEnabled = config.codex?.enabled ?? false;
    const claudeEnabled = config.claude?.enabled ?? false;

    const copilot: AgentProviderStatus = {
        id: 'copilot',
        label: 'Copilot',
        enabled: true,
        available: true,
        locked: true,
    };

    // Resolve SDK install status for optional providers.
    const codexInstallState = getResolvedInstallState('codex');
    const claudeInstallState = getResolvedInstallState('claude');

    let codexProvider: AgentProviderStatus;
    if (!codexEnabled) {
        codexProvider = {
            id: 'codex',
            label: 'Codex',
            enabled: false,
            available: false,
            installStatus: codexInstallState.status,
        };
    } else {
        const availability = await ctx.getCodexAvailability();
        if (availability.available) {
            codexProvider = {
                id: 'codex',
                label: 'Codex',
                enabled: true,
                available: true,
                installStatus: codexInstallState.status,
            };
        } else {
            codexProvider = {
                id: 'codex',
                label: 'Codex',
                enabled: true,
                available: false,
                reason: availability.error ?? 'Codex SDK is not available.',
                installStatus: codexInstallState.status,
            };
        }
    }

    let claudeProvider: AgentProviderStatus;
    if (!claudeEnabled) {
        claudeProvider = {
            id: 'claude',
            label: 'Claude',
            enabled: false,
            available: false,
            installStatus: claudeInstallState.status,
        };
    } else {
        const availability = await ctx.getClaudeAvailability();
        if (availability.available) {
            claudeProvider = {
                id: 'claude',
                label: 'Claude',
                enabled: true,
                available: true,
                installStatus: claudeInstallState.status,
            };
        } else {
            claudeProvider = {
                id: 'claude',
                label: 'Claude',
                enabled: true,
                available: false,
                reason: availability.error ?? 'Claude Code SDK is not available.',
                installStatus: claudeInstallState.status,
            };
        }
    }

    const opencodeEnabled = config.opencode?.enabled ?? false;
    const opencodeInstallState = getResolvedInstallState('opencode');

    let opencodeProvider: AgentProviderStatus;
    if (!opencodeEnabled) {
        opencodeProvider = {
            id: 'opencode',
            label: 'OpenCode',
            enabled: false,
            available: false,
            installStatus: opencodeInstallState.status,
        };
    } else {
        const availability = await ctx.getOpenCodeAvailability();
        if (availability.available) {
            opencodeProvider = {
                id: 'opencode',
                label: 'OpenCode',
                enabled: true,
                available: true,
                installStatus: opencodeInstallState.status,
            };
        } else {
            opencodeProvider = {
                id: 'opencode',
                label: 'OpenCode',
                enabled: true,
                available: false,
                reason: availability.error ?? 'OpenCode SDK is not available.',
                installStatus: opencodeInstallState.status,
            };
        }
    }

    const freehandEnabled = config.freehand?.enabled ?? false;
    let freehandProvider: AgentProviderStatus = { id: 'freehand', label: 'Freehand', enabled: freehandEnabled, available: false };
    if (freehandEnabled) {
        const availability = await (ctx.getFreehandAvailability?.() ?? Promise.resolve({ available: false, error: 'Freehand provider is not registered.' }));
        freehandProvider = availability.available
            ? { ...freehandProvider, available: true }
            : { ...freehandProvider, reason: availability.error ?? 'Freehand is not available.' };
    }

    return { providers: [copilot, codexProvider, claudeProvider, opencodeProvider, freehandProvider] };
}

// ── Effort-tier types ────────────────────────────────────────────────────────

export interface EffortTierEntry {
    model: string;
    reasoningEffort?: string | null;
}

export type EffortTiersMap = Partial<Record<'very-low' | 'low' | 'medium' | 'high', EffortTierEntry>>;

const VALID_TIER_KEYS = new Set<string>(['very-low', 'low', 'medium', 'high']);
const VALID_TIER_KEYS_LABEL = 'very-low, low, medium, high';

// ── Provider-scoped model helpers ────────────────────────────────────────────

const VALID_PROVIDERS = new Set(['copilot', 'codex', 'claude', 'opencode', 'freehand']);
const PROVIDER_SDK_KEYS: Record<string, string> = {
    copilot: SDK_PROVIDER_COPILOT,
    codex: SDK_PROVIDER_CODEX,
    claude: SDK_PROVIDER_CLAUDE,
    opencode: SDK_PROVIDER_OPENCODE,
    freehand: SDK_PROVIDER_FREEHAND,
};

export function getProviderModelSettings(cfg: CLIConfig | undefined, provider: string): { enabled: string[]; reasoningEfforts: Record<string, string>; effortTiers: EffortTiersMap } {
    const providerSettings = cfg?.models?.providers?.[provider];
    if (providerSettings) {
        return {
            enabled: providerSettings.enabled ?? [],
            reasoningEfforts: providerSettings.reasoningEfforts ?? {},
            effortTiers: (providerSettings.effortTiers ?? {}) as EffortTiersMap,
        };
    }
    // Legacy migration: treat global models.enabled/reasoningEfforts as Copilot defaults
    if (provider === 'copilot') {
        return {
            enabled: cfg?.models?.enabled ?? [],
            reasoningEfforts: cfg?.models?.reasoningEfforts ?? {},
            effortTiers: {},
        };
    }
    return { enabled: [], reasoningEfforts: {}, effortTiers: {} };
}

function writeProviderModelSettings(
    cfg: CLIConfig,
    provider: string,
    update: Partial<{ enabled: string[]; reasoningEfforts: Record<string, string>; effortTiers: EffortTiersMap }>,
): CLIConfig {
    const existing = cfg.models?.providers?.[provider] ?? {};
    const updated = { ...existing, ...update };
    return {
        ...cfg,
        models: {
            ...cfg.models,
            providers: {
                ...cfg.models?.providers,
                [provider]: updated,
            },
        },
    };
}

function getProviderSdkService(ctx: AgentProvidersRouteContext, provider: string): ISDKService | undefined {
    const sdkKey = PROVIDER_SDK_KEYS[provider];
    if (!sdkKey) return undefined;
    if (provider === 'copilot') {
        return ctx.getCopilotSdkService?.() as unknown as ISDKService | undefined;
    }
    if (provider === 'codex') {
        return ctx.getCodexSdkService?.() as unknown as ISDKService | undefined;
    }
    if (provider === 'claude') {
        return ctx.getClaudeSdkService?.() as unknown as ISDKService | undefined;
    }
    if (provider === 'opencode') {
        return ctx.getOpenCodeSdkService?.();
    }
    if (provider === 'freehand') {
        return ctx.getFreehandSdkService?.();
    }
    return undefined;
}

function getStaticFallbackModels(): ModelInfo[] {
    return getAllModels().map(m => ({
        id: m.id,
        name: m.label,
        capabilities: {
            supports: { vision: false, reasoningEffort: false },
            limits: { max_context_window_tokens: m.contextWindow ?? 128_000 },
        },
    }));
}

function getModelQueryError(error: string | undefined): string {
    if (!error) return 'Model query failed';
    try {
        const parsed = JSON.parse(error) as unknown;
        if (parsed && typeof parsed === 'object') {
            const record = parsed as Record<string, unknown>;
            const nested = record.error;
            if (nested && typeof nested === 'object') {
                const message = (nested as Record<string, unknown>).message;
                if (typeof message === 'string' && message.trim()) return message;
            }
            const message = record.message;
            if (typeof message === 'string' && message.trim()) return message;
        }
    } catch {
        // Non-JSON provider errors are already displayable.
    }
    return error;
}

/** How long a provider's SDK model list is reused before it is refreshed in the background. */
export const PROVIDER_MODELS_TTL_MS = 5 * 60_000;
/** How long a provider that returned an empty list or an error is left alone before it is asked again. */
export const PROVIDER_MODELS_RETRY_MS = 30_000;

interface ProviderModelEntry {
    /** The last non-empty answer. */
    models?: ModelInfo[];
    at: number;
    retryAt: number;
    loading?: Promise<ModelInfo[]>;
}
const providerModelCache = createCache<ProviderModelEntry>({ namespace: 'provider-models', maxSize: 5 });

/** Forgets cached SDK model lists: all of them (tests), or one provider's after its install or sign-in change. */
export function clearProviderModelCache(provider?: string): void {
    if (provider) providerModelCache.delete(provider);
    else providerModelCache.clear();
}

function loadProviderModels(provider: string, entry: ProviderModelEntry, sdkService: ISDKService): Promise<ModelInfo[]> {
    const loading: Promise<ModelInfo[]> = (async () => {
        let list: ModelInfo[] = [];
        try {
            list = await Promise.resolve().then(() => sdkService.listModels()) as unknown as ModelInfo[];
        } catch {
            // An error counts as an empty answer.
        }
        entry.loading = undefined;
        // Invalidation revokes pending readers as well as the cached answer.
        if (providerModelCache.get(provider) !== entry) return [];
        if (list.length > 0) {
            entry.models = list;
            entry.at = Date.now();
            entry.retryAt = 0;
        } else {
            entry.retryAt = Date.now() + PROVIDER_MODELS_RETRY_MS;
        }
        return entry.models ?? [];
    })();
    entry.loading = loading;
    return loading;
}

/** The models a provider offers right now, as the models route lists them (Copilot falls back to the static list). */
export async function listProviderModels(ctx: AgentProvidersRouteContext, provider: string): Promise<ModelInfo[]> {
    if (provider === 'copilot') {
        const storeModels = modelMetadataStore.getAll();
        return storeModels.length > 0 ? storeModels : getStaticFallbackModels();
    }
    const sdkService = getProviderSdkService(ctx, provider);
    if (!sdkService) return [];
    // Asking the SDK starts the provider's CLI (0.3-0.7 s for Claude, seconds on a
    // slow host), and the dashboard asks several times per page load. Concurrent
    // callers share one request. An expired list is still answered right away while
    // a background request refreshes it; only a provider with no list yet is waited
    // for. An empty or failed answer is not kept, and the provider is not asked
    // again until PROVIDER_MODELS_RETRY_MS has passed.
    let entry = providerModelCache.get(provider);
    if (!entry) {
        entry = { at: 0, retryAt: 0 };
        providerModelCache.set(provider, entry);
    }
    const now = Date.now();
    if (entry.models) {
        if (now - entry.at >= PROVIDER_MODELS_TTL_MS && !entry.loading && now >= entry.retryAt) {
            void loadProviderModels(provider, entry, sdkService);
        }
        return entry.models;
    }
    if (entry.loading) return entry.loading;
    if (now < entry.retryAt) return [];
    return loadProviderModels(provider, entry, sdkService);
}

/** Resolve the model catalog for a provider for write-time validation. Returns [] when unavailable — callers must skip validation when empty. */
async function getProviderCatalog(ctx: AgentProvidersRouteContext, provider: string): Promise<ModelInfo[]> {
    if (provider === 'copilot') {
        // Only use the live metadata store; if it hasn't been populated yet, return [] to skip validation.
        return modelMetadataStore.getAll();
    }
    const sdkService = getProviderSdkService(ctx, provider);
    if (!sdkService) return [];
    try {
        return await sdkService.listModels() as unknown as ModelInfo[];
    } catch {
        return [];
    }
}

// ── Provider model settings (ExtensionService providers) ───────────────────────────────

function checkProvider(provider: string): void {
    if (!VALID_PROVIDERS.has(provider)) {
        throw new ConnectError(`Invalid provider: ${provider}. Valid providers: ${[...VALID_PROVIDERS].join(', ')}`, Code.InvalidArgument);
    }
}

/** Every model the provider offers, each marked with whether the model pickers offer it. */
export async function listProviderModelsWithEnabled(ctx: AgentProvidersRouteContext, provider: string): Promise<Array<ModelInfo & { enabled: boolean }>> {
    checkProvider(provider);
    const models = await listProviderModels(ctx, provider);
    const enabledSet = new Set(getProviderModelSettings(ctx.loadConfigFile(ctx.configPath), provider).enabled);
    return models.map(m => ({ ...m, enabled: enabledSet.has(m.id) }));
}

export function setProviderEnabledModels(ctx: AgentProvidersRouteContext, provider: string, enabledModels: string[]): string[] {
    checkProvider(provider);
    const cfg = ctx.loadConfigFile(ctx.configPath) ?? {};
    ctx.writeConfigFile(ctx.getConfigFilePath(), writeProviderModelSettings(cfg, provider, { enabled: [...enabledModels] }));
    return [...enabledModels];
}

export function getProviderModelEfforts(ctx: AgentProvidersRouteContext, provider: string): Record<string, string> {
    checkProvider(provider);
    return getProviderModelSettings(ctx.loadConfigFile(ctx.configPath), provider).reasoningEfforts;
}

/** The models the model pickers offer. */
export function getProviderEnabledModels(ctx: AgentProvidersRouteContext, provider: string): string[] {
    checkProvider(provider);
    return [...getProviderModelSettings(ctx.loadConfigFile(ctx.configPath), provider).enabled];
}

/** Replaces the saved default efforts (model id -> effort); empty efforts are dropped. */
export function replaceProviderModelEfforts(ctx: AgentProvidersRouteContext, provider: string, efforts: Record<string, string>): Record<string, string> {
    checkProvider(provider);
    const next = Object.fromEntries(Object.entries(efforts).filter(([model, effort]) => model && effort));
    const cfg = ctx.loadConfigFile(ctx.configPath) ?? {};
    ctx.writeConfigFile(ctx.getConfigFilePath(), writeProviderModelSettings(cfg, provider, { reasoningEfforts: next }));
    return next;
}

export interface ProviderEffortTiers {
    effortTiers: MergedEffortTiersMap;
    defaults: EffortTierDefaultsMap | Record<string, never>;
}

/** The saved effort tiers merged over the provider defaults. */
export function getProviderEffortTiers(ctx: AgentProvidersRouteContext, provider: string): ProviderEffortTiers {
    checkProvider(provider);
    const settings = getProviderModelSettings(ctx.loadConfigFile(ctx.configPath), provider);
    return { effortTiers: mergeEffortTiersWithDefaults(provider, settings.effortTiers), defaults: getDefaultEffortTiers(provider) ?? {} };
}

/** Replaces the saved effort tiers (tiers left out fall back to the defaults), checking models and efforts against the catalog. */
export async function replaceProviderEffortTiers(ctx: AgentProvidersRouteContext, provider: string, tiers: EffortTiersMap): Promise<ProviderEffortTiers> {
    checkProvider(provider);
    const validated: EffortTiersMap = {};
    for (const [key, entry] of Object.entries(tiers)) {
        if (!VALID_TIER_KEYS.has(key)) {
            throw new ConnectError(`Invalid tier key: ${key}. Valid tiers: ${VALID_TIER_KEYS_LABEL}`, Code.InvalidArgument);
        }
        if (!entry || typeof entry.model !== 'string' || !entry.model) {
            throw new ConnectError(`model is required for tier: ${key}`, Code.InvalidArgument);
        }
        validated[key as keyof EffortTiersMap] = { model: entry.model, reasoningEffort: entry.reasoningEffort ?? null };
    }
    const catalog = await getProviderCatalog(ctx, provider);
    if (catalog.length > 0) {
        const catalogMap = new Map(catalog.map(m => [m.id, m]));
        for (const [tier, entry] of Object.entries(validated)) {
            if (!entry) continue;
            const modelInfo = catalogMap.get(entry.model);
            if (!modelInfo) {
                throw new ConnectError(`Model "${entry.model}" is not in the ${provider} catalog`, Code.InvalidArgument);
            }
            if (entry.reasoningEffort != null) {
                const supported = getSupportedReasoningEfforts(modelInfo);
                if (supported !== undefined && !supported.some(e => e === entry.reasoningEffort)) {
                    throw new ConnectError(`Reasoning effort "${entry.reasoningEffort}" is not supported by model "${entry.model}" for tier "${tier}". Supported: ${supported.join(', ') || 'none'}`, Code.InvalidArgument);
                }
            }
        }
    }
    const cfg = ctx.loadConfigFile(ctx.configPath) ?? {};
    ctx.writeConfigFile(ctx.getConfigFilePath(), writeProviderModelSettings(cfg, provider, { effortTiers: validated }));
    return { effortTiers: mergeEffortTiersWithDefaults(provider, validated), defaults: getDefaultEffortTiers(provider) ?? {} };
}

export interface ModelQueryResult {
    response: string;
    model?: string;
    sessionId?: string;
    durationMs: number;
}

/** Sends one prompt to a provider's model outside any chat. Provider failures throw with the provider's message. */
export async function queryProviderModel(
    ctx: AgentProvidersRouteContext,
    provider: string,
    request: { prompt: string; model?: string; timeoutMs?: number },
): Promise<ModelQueryResult> {
    checkProvider(provider);
    const config = ctx.runtimeConfigService.config;
    const labels: Record<string, string> = { codex: 'Codex', claude: 'Claude', opencode: 'OpenCode', freehand: 'Freehand' };
    const enabled: Record<string, boolean | undefined> = {
        codex: config.codex?.enabled, claude: config.claude?.enabled, opencode: config.opencode?.enabled, freehand: config.freehand?.enabled,
    };
    if (provider in labels && !(enabled[provider] ?? false)) {
        throw new ConnectError(`${labels[provider]} provider is not enabled`, Code.FailedPrecondition);
    }
    const sdkService = getProviderSdkService(ctx, provider);
    if (!sdkService) {
        throw new ConnectError(`${provider} AI service is not available`, Code.Unavailable);
    }
    const prompt = request.prompt.trim();
    if (!prompt) {throw new ConnectError('prompt is required', Code.InvalidArgument);}
    const model = request.model?.trim() || undefined;
    const timeoutMs = request.timeoutMs && Number.isFinite(request.timeoutMs)
        ? Math.max(1_000, Math.min(request.timeoutMs, 120_000))
        : 60_000;
    const startedAt = Date.now();
    const result = await sdkService.sendMessage({ prompt, ...(model ? { model } : {}), timeoutMs, mode: 'interactive' });
    const durationMs = Date.now() - startedAt;
    if (!result.success) {
        throw new ConnectError(getModelQueryError(result.error), Code.Unknown);
    }
    return { response: result.response ?? '', model, sessionId: result.sessionId, durationMs };
}

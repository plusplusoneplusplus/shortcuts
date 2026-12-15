import { clone, create, type MessageInitShape } from '@bufbuild/protobuf';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import { ExtensionKind, ExtensionSchema, type ExtensionService, type Extension } from '../gen/coc/v1/extension_pb';
import { EffortTierSchema, ModelSchema, ProviderQuotaSchema, type AgentProviderSchema, type EffortTier, type Model } from '../gen/coc/v1/provider_pb';

/** A mock agent provider: what the fixtures hold. */
export interface MockProvider {
    id: string;
    name: string;
    available: boolean;
    unavailableReason?: string;
    defaultModel?: string;
    models: Model[];
}

const PREFIX = 'provider:';
const TIER_KEYS = ['very-low', 'low', 'medium', 'high'];
const PATHS = ['agent_provider.enabled_models', 'agent_provider.model_efforts', 'agent_provider.effort_tiers'];

type Inner = Pick<ServiceImpl<typeof ExtensionService>, 'listExtensions' | 'getExtension' | 'installExtension' | 'updateExtension' | 'deleteExtension'>;
type Methods = Inner & Pick<ServiceImpl<typeof ExtensionService>, 'queryModel'>;

/**
 * ExtensionService's agent providers (EXTENSION_KIND_PROVIDER) over the mock
 * fixtures, wrapped around the other kinds' methods (`inner`).
 */
export function createMockProviders(providers: MockProvider[], defaultProvider: string, quotaUpdatedAt: () => string, inner: Inner): Methods {
    /** Per provider: the models turned off, saved efforts (model id -> effort) and saved tiers. */
    const disabledModels = new Map<string, Set<string>>();
    const modelEfforts = new Map<string, Record<string, string>>();
    const effortTiers = new Map<string, Record<string, EffortTier>>();
    const byId = (id: string) => {
        const found = providers.find(p => p.id === id);
        if (!found) {throw new ConnectError(`unknown provider ${id}`, Code.NotFound);}
        return found;
    };
    const keyOf = (id: string) => id.slice(PREFIX.length);
    const isProviderId = (id: string | undefined) => !!id?.startsWith(PREFIX);
    const enabledOf = (p: MockProvider) => {
        const off = disabledModels.get(p.id) ?? new Set<string>();
        return p.models.filter(m => !off.has(m.id)).map(m => m.id);
    };
    const status = (p: MockProvider, extra: MessageInitShape<typeof AgentProviderSchema> = {}): Extension => create(ExtensionSchema, {
        id: `${PREFIX}${p.id}`, kind: ExtensionKind.PROVIDER, name: p.name, installed: true, supported: true, enabled: true,
        agentProvider: { available: p.available, unavailableReason: p.unavailableReason ?? '', defaultModel: p.defaultModel ?? '', ...extra },
    });
    const full = (p: MockProvider) => {
        const enabled = new Set(enabledOf(p));
        return status(p, {
            models: p.models.map(m => create(ModelSchema, {
                ...clone(ModelSchema, m), enabled: enabled.has(m.id), contextWindowTokens: 200_000n, maxPromptTokens: 180_000n, vision: true, billingMultiplier: 1,
            })),
            enabledModels: [...enabled],
            modelEfforts: modelEfforts.get(p.id) ?? {},
            effortTiers: effortTiers.get(p.id) ?? {},
            effortTierDefaults: {},
        });
    };

    return {
        listExtensions: (req, context) => {
            if (!req.kinds.includes(ExtensionKind.PROVIDER)) {return inner.listExtensions(req, context);}
            if (req.kinds.length > 1) {throw new ConnectError('list providers on their own', Code.InvalidArgument);}
            return {
                extensions: providers.map(p => status(p, {
                    ...(req.providerModels ? { models: p.models.map(m => clone(ModelSchema, m)) } : {}),
                    ...(req.checkSdk ? { sdkAvailable: p.available, sdkError: p.available ? '' : p.unavailableReason ?? '' } : {}),
                    // The mock's account quota: Copilot only, like a server with Codex and Claude off.
                    ...(req.providerQuota && p.id === 'copilot' ? { quota: create(ProviderQuotaSchema, { snapshots: [
                        { type: 'premium_interactions', usedRequests: 120, entitlementRequests: 300, remainingPercentage: 0.6 },
                    ] }) } : {}),
                })),
                defaultProvider,
                ...(req.providerQuota ? { quotaUpdatedAt: quotaUpdatedAt() } : {}),
            };
        },
        getExtension: (req, context) => isProviderId(req.id) ? { extension: full(byId(keyOf(req.id))) } : inner.getExtension(req, context),
        installExtension: (req, context) => {
            if (req.kind !== ExtensionKind.PROVIDER) {return inner.installExtension(req, context);}
            const p = byId(req.source.trim());
            return { extension: status(p, { installStatus: 'installed' }) };
        },
        updateExtension: (req, context) => {
            const x = req.extension;
            if (!isProviderId(x?.id)) {return inner.updateExtension(req, context);}
            const p = byId(keyOf(x!.id));
            const paths = req.updateMask?.paths ?? [];
            if (!paths.length) {throw new ConnectError('update_mask is required', Code.InvalidArgument);}
            const bad = paths.find(path => !PATHS.includes(path));
            if (bad) {throw new ConnectError(`cannot update ${bad} of a provider`, Code.InvalidArgument);}
            const patch = x!.agentProvider;
            if (paths.includes('agent_provider.enabled_models')) {
                const ids = new Set(patch?.enabledModels ?? []);
                disabledModels.set(p.id, ids.size ? new Set(p.models.map(m => m.id).filter(id => !ids.has(id))) : new Set());
            }
            if (paths.includes('agent_provider.model_efforts')) {modelEfforts.set(p.id, { ...patch?.modelEfforts });}
            if (paths.includes('agent_provider.effort_tiers')) {
                const known = new Set(p.models.map(m => m.id));
                const next: Record<string, EffortTier> = {};
                for (const [key, tier] of Object.entries(patch?.effortTiers ?? {})) {
                    if (!TIER_KEYS.includes(key)) {throw new ConnectError(`Invalid tier key: ${key}`, Code.InvalidArgument);}
                    if (!known.has(tier.model)) {throw new ConnectError(`Model "${tier.model}" is not in the ${p.id} catalog`, Code.InvalidArgument);}
                    next[key] = create(EffortTierSchema, { model: tier.model, effort: tier.effort, source: 'config' });
                }
                effortTiers.set(p.id, next);
            }
            return { extension: full(p) };
        },
        deleteExtension: (req, context) => {
            if (isProviderId(req.id)) {throw new ConnectError('providers are built in; turn one off in settings instead', Code.InvalidArgument);}
            return inner.deleteExtension(req, context);
        },
        queryModel: (req) => {
            byId(req.provider);
            if (!req.prompt.trim()) {throw new ConnectError('prompt is required', Code.InvalidArgument);}
            return { response: `Mock answer to: ${req.prompt.trim()}`, model: req.model, sessionId: 'mock-session', durationMs: 1n };
        },
    };
}

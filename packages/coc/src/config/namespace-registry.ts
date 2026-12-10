import type { ConfigFieldSource } from '../config';
import type {
    AutoProviderRoutingConfig,
    CLIConfig,
    ResolvedCLIConfig,
} from '@plusplusoneplusplus/coc-client';
import {
    ADMIN_SETTING_DEFINITIONS,
    NAMESPACED_ADMIN_SETTING_KEYS,
    getConfigValueAtPath,
    setConfigValueAtPath,
} from '@plusplusoneplusplus/coc-client';
import { CONFIG_SPEC } from '@plusplusoneplusplus/coc-client';
import { flattenSpec } from '@plusplusoneplusplus/coc-client';

type ConfigObject = Record<string, unknown>;
type ResolvedAutoProviderRoutingConfig = ResolvedCLIConfig['agentProviderRouting']['auto'];

export interface ConfigNamespaceDescriptor {
    readonly name: string;
    readonly merge: (base: ResolvedCLIConfig, override: CLIConfig | undefined) => Partial<ResolvedConfigNamespaceValues>;
}

export type ResolvedConfigNamespaceValues = Pick<
    ResolvedCLIConfig,
    | 'chat'
    | 'serve'
    | 'queue'
    | 'models'
    | 'logging'
    | 'terminal'
    | 'myWork'
    | 'myLife'
    | 'scratchpad'
    | 'workflows'
    | 'pullRequests'
    | 'servers'
    | 'ralph'
    | 'forEach'
    | 'mapReduce'
    | 'dangerousCommandGuard'
    | 'vimNavigation'
    | 'cron'
    | 'dreams'
    | 'mcpOauth'
    | 'excalidraw'
    | 'canvas'
    | 'kusto'
    | 'LLMToolSystemOne'
    | 'containerDefaultAgent'
    | 'agentProviderRouting'
    | 'codex'
    | 'claude'
    | 'opencode'
    | 'freehand'
    | 'features'
    | 'teamsIc3OwnCommands'
    | 'teamsRouting'
    | 'teamsReactionDelegation'
    | 'teamsOutboundCompliance'
    | 'memoryPromotion'
    | 'store'
    | 'monitoring'
    | 'skills'
    | 'workItems'
    | 'effortLevels'
>;

// ── file-only config leaves ─────────────────────────────────────────────────

/**
 * A generically merged CONFIG_SPEC leaf that is not admin-editable (no
 * `runtime`, no `customMerge`). Resolved with the same
 * `override ?? base ?? default` rule as admin leaves.
 */
export interface FileOnlyConfigLeaf {
    readonly key: string;
    readonly default: unknown;
    /**
     * Track this key in CONFIG_SOURCE_KEYS (admin source badges). Defaults to
     * true; set false for a merged-but-not-source-badged field (e.g.
     * features.gitCommitLookup, which today carries no source indicator).
     */
    readonly sourceTracked?: boolean;
}

const FILE_ONLY_LEAVES: readonly FileOnlyConfigLeaf[] = flattenSpec(CONFIG_SPEC)
    .filter(({ leaf }) => leaf.runtime === undefined && !leaf.customMerge)
    .map(({ key, leaf }) => ({ key, default: leaf.default, sourceTracked: leaf.sourceTracked }));

/** Top-level (non-namespaced) file-only scalars — merged by config.ts. */
export const FILE_ONLY_TOP_LEVEL_LEAVES: readonly FileOnlyConfigLeaf[] =
    FILE_ONLY_LEAVES.filter(leaf => !leaf.key.includes('.'));

/**
 * Namespaced file-only leaves — resolved generically and (unless
 * `sourceTracked` is false) reported in per-field source tracking.
 */
export const FILE_ONLY_NAMESPACE_LEAVES: readonly FileOnlyConfigLeaf[] =
    FILE_ONLY_LEAVES.filter(leaf => leaf.key.includes('.'));

const FILE_ONLY_NAMESPACE_SOURCE_KEYS: readonly string[] = FILE_ONLY_NAMESPACE_LEAVES
    .filter(leaf => leaf.sourceTracked !== false)
    .map(leaf => leaf.key);

/**
 * All namespaced (dot-notation) config keys with per-field source tracking:
 * every namespaced admin setting plus the source-tracked file-only leaves.
 */
export const CONFIG_NAMESPACE_SOURCE_KEYS: readonly string[] = [
    ...NAMESPACED_ADMIN_SETTING_KEYS,
    ...FILE_ONLY_NAMESPACE_SOURCE_KEYS,
];

const NAMESPACE_SOURCE_KEY_SET = new Set<string>([
    ...NAMESPACED_ADMIN_SETTING_KEYS,
    ...FILE_ONLY_NAMESPACE_SOURCE_KEYS,
]);

const DEFAULT_AUTO_PROVIDER_ROUTING = CONFIG_SPEC.agentProviderRouting.auto.default as ResolvedAutoProviderRoutingConfig;

/**
 * Registry of namespaced CoC config sections that need HAND-WRITTEN merge
 * logic — genuinely structural sections (provider routing, model provider maps,
 * logging, store, queue) that do not fit the generic leaf model. Their leaves
 * are marked `customMerge` in CONFIG_SPEC.
 *
 * Admin-editable leaves and file-only leaves are merged GENERICALLY from the
 * setting registries (see mergeConfigNamespaces / applyLeafSettings) — a new
 * leaf in an existing or new namespace needs NO entry here.
 *
 * Top-level scalar fields are merged generically in config.ts.
 */
export function createConfigNamespaceRegistry(): readonly ConfigNamespaceDescriptor[] {
    return [
        {
            name: 'queue',
            merge: (base, override) => ({
                queue: (override?.queue || base.queue) ? {
                    historyLimit: override?.queue?.historyLimit ?? base.queue?.historyLimit,
                    restartPolicy: override?.queue?.restartPolicy ?? base.queue?.restartPolicy,
                    restartPickupDelayMs: override?.queue?.restartPickupDelayMs ?? base.queue?.restartPickupDelayMs,
                } : undefined,
            }),
        },
        {
            name: 'models',
            merge: (base, override) => {
                const enabled = override?.models?.enabled ?? base.models?.enabled;
                const reasoningEfforts = override?.models?.reasoningEfforts ?? base.models?.reasoningEfforts;
                const providers = override?.models?.providers ?? base.models?.providers;
                return {
                    models: (override?.models || base.models) ? {
                        ...(enabled !== undefined ? { enabled } : {}),
                        ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
                        ...(providers !== undefined ? { providers } : {}),
                    } : undefined,
                };
            },
        },
        {
            name: 'logging',
            merge: (base, override) => ({ logging: override?.logging ?? base.logging }),
        },
        {
            name: 'agentProviderRouting',
            merge: (base, override) => ({
                agentProviderRouting: {
                    auto: resolveAutoProviderRouting(base.agentProviderRouting?.auto, override?.agentProviderRouting?.auto),
                },
            }),
        },
        {
            name: 'store',
            merge: () => ({ store: { backend: 'sqlite' } }),
        },
    ];
}

/**
 * Generic merge for source-tracked leaves:
 *   - admin leaves (except top-level scalars and custom-merged ones) are
 *     resolved `override ?? base ?? default` and skipped when undefined.
 *   - file-only namespace leaves are always written (preserving present-as-
 *     undefined fields such as memoryPromotion.model), so structural containers
 *     keep the same shape they had under hand-written merges.
 */
function applyLeafSettings(
    result: ConfigObject,
    base: ResolvedCLIConfig,
    override: CLIConfig | undefined
): void {
    for (const def of ADMIN_SETTING_DEFINITIONS) {
        if (!def.key.includes('.') || def.customMerge) {
            continue;
        }
        const value = getConfigValueAtPath(override, def.key)
            ?? getConfigValueAtPath(base, def.key)
            ?? def.default;
        if (value !== undefined) {
            setConfigValueAtPath(result, def.key, value);
        }
    }

    for (const leaf of FILE_ONLY_NAMESPACE_LEAVES) {
        const value = getConfigValueAtPath(override, leaf.key)
            ?? getConfigValueAtPath(base, leaf.key)
            ?? leaf.default;
        setConfigValueAtPath(result, leaf.key, value);
    }
}

export function mergeConfigNamespaces(
    base: ResolvedCLIConfig,
    override: CLIConfig | undefined,
): ResolvedConfigNamespaceValues {
    const merged = createConfigNamespaceRegistry().reduce<Partial<ResolvedConfigNamespaceValues>>(
        (merged, descriptor) => ({ ...merged, ...descriptor.merge(base, override) }),
        {}
    );
    applyLeafSettings(merged as ConfigObject, base, override);
    return merged as ResolvedConfigNamespaceValues;
}

export function getNamespaceFieldSource(key: string, fileConfig: CLIConfig | undefined): ConfigFieldSource | undefined {
    if (!fileConfig) {
        return 'default';
    }

    if (NAMESPACE_SOURCE_KEY_SET.has(key)) {
        return getConfigValueAtPath(fileConfig, key) !== undefined ? 'file' : 'default';
    }

    return undefined;
}

function resolveAutoProviderRouting(
    base: ResolvedAutoProviderRoutingConfig | undefined,
    override: AutoProviderRoutingConfig | undefined
): ResolvedAutoProviderRoutingConfig {
    const fallback = base ?? DEFAULT_AUTO_PROVIDER_ROUTING;
    if (!override) {
        return fallback;
    }

    return {
        fallbackProvider: override.fallbackProvider ?? fallback.fallbackProvider,
        rules: override.rules?.map(rule => ({
            provider: rule.provider,
            enabled: rule.enabled ?? true,
            minimumRemainingPercent: rule.minimumRemainingPercent ?? 0,
            weeklyGuard: {
                enabled: rule.weeklyGuard?.enabled ?? false,
                minimumRemainingPercent: rule.weeklyGuard?.minimumRemainingPercent ?? rule.minimumRemainingPercent ?? 0,
            },
        })) ?? fallback.rules,
    };
}

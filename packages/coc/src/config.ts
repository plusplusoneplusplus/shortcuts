/**
 * Resolves CLI configuration from config files and environment variables.
 * Configuration file: ~/.coc/config.yaml
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import yaml from 'js-yaml';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { validateConfigWithSchema } from './config/schema';
import { TOP_LEVEL_ADMIN_SETTING_KEYS } from './config/admin-setting-definitions';
import { printWarning } from './logger';
import {
    CONFIG_NAMESPACE_SOURCE_KEYS,
    FILE_ONLY_TOP_LEVEL_LEAVES,
    getNamespaceFieldSource,
    mergeConfigNamespaces,
} from './config/namespace-registry';
import { CONFIG_SPEC, DEFAULT_BUNDLED_SKILLS } from './config/config-spec';
import { buildSpecDefaults, type FileConfigOf, type ResolvedConfigOf } from './config/setting-spec';

// ============================================================================
// Types
// ============================================================================

export type ConcreteAgentProvider = 'copilot' | 'codex' | 'claude' | 'opencode' | 'freehand';
export type DefaultAgentProvider = ConcreteAgentProvider;
export type AutoProviderRoutingRule = {
    provider: ConcreteAgentProvider;
    enabled?: boolean;
    minimumRemainingPercent?: number;
    weeklyGuard?: {
        enabled?: boolean;
        minimumRemainingPercent?: number;
    };
};
export interface AutoProviderRoutingConfig {
    rules?: AutoProviderRoutingRule[];
    fallbackProvider?: ConcreteAgentProvider;
}
export interface AgentProviderRoutingConfig {
    auto?: AutoProviderRoutingConfig;
}

/** Provider-scoped model settings under `models.providers.<provider>`. */
export interface ProviderModelSettings {
    enabled?: string[];
    reasoningEfforts?: Record<string, string>;
    /** Per-provider effort-tier mappings (tier → model + reasoningEffort). */
    effortTiers?: {
        'very-low'?: { model: string; reasoningEffort?: string | null };
        low?: { model: string; reasoningEffort?: string | null };
        medium?: { model: string; reasoningEffort?: string | null };
        high?: { model: string; reasoningEffort?: string | null };
    };
}

/** Fully resolved auto provider routing (`agentProviderRouting.auto`). */
export interface ResolvedAutoProviderRoutingConfig {
    rules: {
        provider: ConcreteAgentProvider;
        enabled: boolean;
        minimumRemainingPercent: number;
        weeklyGuard: {
            enabled: boolean;
            minimumRemainingPercent: number;
        };
    }[];
    fallbackProvider: ConcreteAgentProvider;
}

/**
 * CLI configuration as stored in the config file — derived from CONFIG_SPEC
 * (config/config-spec.ts), where each setting and its docs live.
 */
export type CLIConfig = FileConfigOf<typeof CONFIG_SPEC>;

// ============================================================================
// Logging Types
// ============================================================================

/** Per-store logging overrides */
export interface LoggingStoreConfig {
    level?: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';
    file?: boolean;
}

/** Logging section of the config file */
export interface LoggingConfig {
    level?: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';
    /** Log file directory, default '~/.coc/logs' */
    dir?: string;
    /** 'auto' = true if TTY, true/false to force */
    pretty?: 'auto' | boolean;
    stores?: {
        [store: string]: LoggingStoreConfig | undefined;
    };
}

/** Fully resolved logging configuration with defaults applied */
export interface ResolvedLoggingConfig {
    /** Effective log level */
    level: string;
    /** Log file directory. No file logging when undefined. */
    dir?: string;
    /** Pretty mode: 'auto' means use TTY detection at logger creation time */
    pretty: 'auto' | boolean;
    /** Per-store level/file overrides */
    stores: {
        [store: string]: LoggingStoreConfig | undefined;
    };
}

/**
 * Resolved CLI configuration with all defaults applied — derived from
 * CONFIG_SPEC: a leaf with a default (and every section holding one) is
 * required.
 */
export type ResolvedCLIConfig = ResolvedConfigOf<typeof CONFIG_SPEC>;

// ============================================================================
// Constants
// ============================================================================

/** CoC directory name under home */
export const COC_DIR = '.coc';

/** Default configuration file name (within COC_DIR) */
export const CONFIG_FILE_NAME = 'config.yaml';

export { DEFAULT_BUNDLED_SKILLS };

/** Defaults for every setting, built from CONFIG_SPEC. */
export const DEFAULT_CONFIG: ResolvedCLIConfig = buildSpecDefaults(CONFIG_SPEC) as ResolvedCLIConfig;

/**
 * Source indicator for each config field.
 * 'runtime' marks a value overlaid from live infrastructure (e.g. the actual
 * bound listening address) rather than the config file or a static default.
 */
export type ConfigFieldSource = 'default' | 'file' | 'runtime';

/**
 * Top-level (non-namespaced) scalar keys, generated from the admin registry
 * (editable scalars) plus the file-only scalar leaves. These are both the
 * source-tracked keys and the keys resolved by the generic top-level merge.
 */
const TOP_LEVEL_CONFIG_SOURCE_KEYS: readonly string[] = [
    ...TOP_LEVEL_ADMIN_SETTING_KEYS,
    ...FILE_ONLY_TOP_LEVEL_LEAVES.map(leaf => leaf.key),
];

/**
 * All tracked config field keys (flat, with dot notation for nested fields)
 */
export const CONFIG_SOURCE_KEYS = [
    ...TOP_LEVEL_CONFIG_SOURCE_KEYS,
    ...CONFIG_NAMESPACE_SOURCE_KEYS,
] as const;

export type ConfigSourceKey = typeof CONFIG_SOURCE_KEYS[number];

/**
 * Resolved config with per-field source indicators
 */
export interface AdminConfigWithSource {
    /** Fully resolved config with defaults applied */
    resolved: ResolvedCLIConfig;
    /** Per-field source indicator: 'default' or 'file' */
    sources: Record<ConfigSourceKey, ConfigFieldSource>;
    /** Canonical config file path */
    configFilePath: string;
}

// ============================================================================
// Default Values
// ============================================================================

/**
 * Extract the default value for a dot-notation config key from DEFAULT_CONFIG.
 * Returns the primitive value at the leaf, or undefined if the path doesn't exist.
 */
function getDefaultValueAtPath(key: string): unknown {
    const segments = key.split('.');
    let current: unknown = DEFAULT_CONFIG;
    for (const seg of segments) {
        if (typeof current !== 'object' || current === null) return undefined;
        current = (current as Record<string, unknown>)[seg];
    }
    return current;
}

/**
 * Build a flat map of default values for all tracked config source keys.
 * Keyed by the same dot-notation used in `sources`.
 */
export function getDefaultValues(): Record<ConfigSourceKey, unknown> {
    const defaults = {} as Record<ConfigSourceKey, unknown>;
    for (const key of CONFIG_SOURCE_KEYS) {
        defaults[key] = getDefaultValueAtPath(key);
    }
    return defaults;
}

// ============================================================================
// Config Resolution
// ============================================================================

/**
 * Get the path to the config file (~/.coc/config.yaml)
 */
export function getConfigFilePath(): string {
    return path.join(os.homedir(), COC_DIR, CONFIG_FILE_NAME);
}

/**
 * Load CLI configuration from the config file (~/.coc/config.yaml).
 * Returns undefined if the file doesn't exist or can't be parsed.
 * When no explicit configPath is provided, loads from ~/.coc/config.yaml.
 */
export function loadConfigFile(configPath?: string): CLIConfig | undefined {
    return loadConfigFromPath(configPath ?? getConfigFilePath());
}

/**
 * Load and parse a config file from a specific path.
 * Returns undefined if the file does not exist.
 * @throws {Error} if the file exists but contains invalid config
 */
function loadConfigFromPath(filePath: string): CLIConfig | undefined {
    if (!fs.existsSync(filePath)) {
        return undefined;
    }
    try {
        const content = fs.readFileSync(filePath, 'utf-8');
        const config = yaml.load(content);
        return validateConfig(config);
    } catch (error) {
        if (error instanceof Error && error.message.startsWith('Invalid config file:')) {
            throw new Error(`Failed to load ${filePath}: ${error.message}`);
        }
        throw new Error(`Failed to parse ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
    }
}

/**
 * Validate and sanitize a config object using Zod schema.
 * @throws {Error} if config is invalid with detailed error message
 */
function validateConfig(config: unknown): CLIConfig | undefined {
    if (typeof config !== 'object' || config === null) {
        return undefined;
    }
    return validateConfigWithSchema(config) as CLIConfig;
}

/**
 * Write a CLIConfig to disk using atomic write (write-then-rename).
 * Creates parent directory if it does not exist.
 */
export function writeConfigFile(configPath: string, config: CLIConfig): void {
    const dir = path.dirname(configPath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = configPath + '.tmp';
    fs.writeFileSync(tmpPath, yaml.dump(config, { lineWidth: -1 }), 'utf-8');
    fs.renameSync(tmpPath, configPath);
}

/**
 * Resolve CLI configuration by merging config file with defaults.
 * Command-line options should be applied on top of the result.
 *
 * @param configPath - Optional path to the config file.
 * @param preloaded  - Optional pre-loaded config (skips file I/O when provided).
 */
export function resolveConfig(configPath?: string, preloaded?: CLIConfig): ResolvedCLIConfig {
    const fileConfig = preloaded ?? loadConfigFile(configPath);
    return mergeConfig(DEFAULT_CONFIG, fileConfig);
}

export function mergeConfig(base: ResolvedCLIConfig, override?: CLIConfig): ResolvedCLIConfig {
    if (!override) {
        return { ...base };
    }

    return {
        ...mergeTopLevelScalars(base, override),
        ...mergeConfigNamespaces(base, override),
    } as ResolvedCLIConfig;
}

/**
 * Resolve every top-level scalar key with the same `override ?? base` rule the
 * hand-written merge used, driven by the registry-generated key list. Every key
 * is written (undefined included) so optional scalars keep present-as-undefined
 * shape, matching the prior literal merge.
 */
function mergeTopLevelScalars(base: ResolvedCLIConfig, override: CLIConfig): Partial<ResolvedCLIConfig> {
    const result: Record<string, unknown> = {};
    const baseRecord = base as unknown as Record<string, unknown>;
    const overrideRecord = override as unknown as Record<string, unknown>;
    for (const key of TOP_LEVEL_CONFIG_SOURCE_KEYS) {
        result[key] = overrideRecord[key] ?? baseRecord[key];
    }
    return result as Partial<ResolvedCLIConfig>;
}

/**
 * Get resolved config with per-field source indicators.
 * For each field, reports whether the value comes from the config file or defaults.
 */
export function getResolvedConfigWithSource(configPath?: string): AdminConfigWithSource {
    const fileConfig = loadConfigFile(configPath);
    const resolved = mergeConfig(DEFAULT_CONFIG, fileConfig);

    const sources = {} as Record<ConfigSourceKey, ConfigFieldSource>;
    for (const key of CONFIG_SOURCE_KEYS) {
        sources[key] = getFieldSource(key, fileConfig);
    }

    return {
        resolved,
        sources,
        configFilePath: getConfigFilePath(),
    };
}

/**
 * Determine whether a config field value comes from file or default
 */
function getFieldSource(key: ConfigSourceKey, fileConfig: CLIConfig | undefined): ConfigFieldSource {
    if (!fileConfig) {
        return 'default';
    }

    const namespaceSource = getNamespaceFieldSource(key, fileConfig);
    if (namespaceSource) {
        return namespaceSource;
    }

    return (fileConfig as Record<string, unknown>)[key] !== undefined ? 'file' : 'default';
}

// ============================================================================
// Logging Config Resolution
// ============================================================================

/**
 * Resolve logging configuration by merging CLI flags with config file values and defaults.
 *
 * Precedence: CLI flag > config file logging section > defaults
 *
 * @param cliFlags - CLI flag values (--log-level, --log-dir, --verbose)
 * @param loggingConfig - The `logging:` section from the loaded config file
 */
export function resolveLoggingConfig(
    cliFlags: { logLevel?: string; logDir?: string; verbose?: boolean },
    loggingConfig?: LoggingConfig
): ResolvedLoggingConfig {
    const fileLevel = loggingConfig?.level;
    const level = cliFlags.verbose ? 'debug' : (cliFlags.logLevel ?? fileLevel ?? 'info');
    const dir = cliFlags.logDir ?? loggingConfig?.dir;
    const pretty = loggingConfig?.pretty ?? 'auto';
    const stores = loggingConfig?.stores ?? {};
    return { level, dir, pretty, stores };
}

// ============================================================================
// Process Store Factory
// ============================================================================

/**
 * Create the native SQLite process store. A configured file backend is ignored.
 */
export function createProcessStore(
    dataDir: string,
    backend?: 'file' | 'sqlite',
): SqliteProcessStore {
    if (backend === 'file') {
        printWarning('store.backend: file is unsupported; using the SQLite process store.');
    }
    return new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
}

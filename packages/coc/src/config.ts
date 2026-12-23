/**
 * Resolves CLI configuration from config files and environment variables.
 * Configuration file: ~/.coc/config.yaml
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { resolveDataDir, resolveHomePath } from './data-dir';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { validateConfigWithSchema } from './config/schema';
import { printWarning } from './logger';
import {
    CONFIG_NAMESPACE_SOURCE_KEYS,
    FILE_ONLY_TOP_LEVEL_LEAVES,
    getNamespaceFieldSource,
    mergeConfigNamespaces,
} from './config/namespace-registry';
import { type CLIConfig, type LoggingConfig, type ResolvedCLIConfig, type ResolvedLoggingConfig } from '@plusplusoneplusplus/coc-shared/coc';
import {
    assertNodeMayOpenStore,
    buildSpecDefaults,
    changeSettingsFile,
    CONFIG_SPEC,
    DEFAULT_BUNDLED_SKILLS,
    dumpYaml,
    loadYaml,
    TOP_LEVEL_ADMIN_SETTING_KEYS,
} from '@plusplusoneplusplus/coc-native';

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

let configFilePathOverride: string | undefined;

/**
 * Point this process at another config file than `~/.coc/config.yaml`.
 * `coc serve --data-dir <dir>`, `COC_DATA_DIR`, `--config`, and the desktop server
 * call this once at start-up, so every reader and writer of the config file
 * (runtime config, admin settings, skills, providers) uses the same file and
 * a separate data dir never touches the real `~/.coc/config.yaml`.
 * Pass `undefined` to go back to the default.
 */
export function setConfigFilePathOverride(configPath: string | undefined): void {
    configFilePathOverride = configPath ? path.resolve(configPath) : undefined;
}

/** The config file that belongs to a data dir: `<dataDir>/config.yaml`. */
export function configFilePathForDataDir(dataDir: string): string {
    return path.join(dataDir, CONFIG_FILE_NAME);
}

/** A selected CLI or environment data directory has its own config file. */
export function resolveServeConfigPath(options: { config?: unknown; dataDir?: unknown }): string | undefined {
    if (typeof options.config === 'string' && options.config) return resolveHomePath(options.config);
    const explicit = typeof options.dataDir === 'string' ? options.dataDir : undefined;
    if (explicit || process.env.COC_DATA_DIR) return configFilePathForDataDir(resolveDataDir(explicit));
    return undefined;
}

/**
 * Get the path to the config file: the override when one is set, else
 * `~/.coc/config.yaml`.
 */
export function getConfigFilePath(): string {
    return configFilePathOverride ?? path.join(os.homedir(), COC_DIR, CONFIG_FILE_NAME);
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
    return parseConfigText(fs.readFileSync(filePath, 'utf-8'), filePath);
}

function parseConfigText(content: string, filePath: string): CLIConfig | undefined {
    try {
        const config = loadYaml(content);
        return validateConfig(removeRetiredOpenCodeRouting(config, filePath));
    } catch (error) {
        if (error instanceof Error && error.message.startsWith('Invalid config file:')) {
            throw new Error(`Failed to load ${filePath}: ${error.message}`);
        }
        throw new Error(`Failed to parse ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
    }
}

function isConfigObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function removeRetiredOpenCodeRouting(config: unknown, filePath: string): unknown {
    if (!isConfigObject(config) || !isConfigObject(config.agentProviderRouting)) return config;
    const routing = config.agentProviderRouting;
    if (!isConfigObject(routing.auto)) return config;
    const auto = routing.auto;
    let removed = false;
    if (Array.isArray(auto.rules)) {
        const rules = auto.rules.filter(rule => !isConfigObject(rule) || rule.provider !== 'opencode');
        if (rules.length !== auto.rules.length) {
            auto.rules = rules;
            removed = true;
        }
    }
    if (auto.fallbackProvider === 'opencode') {
        delete auto.fallbackProvider;
        removed = true;
    }
    if (removed) {
        printWarning(`Ignoring removed OpenCode provider routing in ${filePath}. Save routing settings to remove it from the file.`);
    }
    return config;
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
 * Change the config file: `change` gets its validated content (`undefined`
 * without a file) and may run again when another write got in first. Rejects
 * for a file that is invalid, unless `replaceInvalid` treats it as missing.
 */
export async function updateConfigFile(
    configPath: string,
    change: (current: CLIConfig | undefined) => CLIConfig,
    options: { replaceInvalid?: boolean } = {},
): Promise<void> {
    await changeSettingsFile(configPath, text => changedConfigText(configPath, text, change, options));
}

/** The text {@link updateConfigFile} writes for a file that holds `text`. */
export function changedConfigText(
    configPath: string,
    text: string | undefined,
    change: (current: CLIConfig | undefined) => CLIConfig,
    { replaceInvalid = false }: { replaceInvalid?: boolean } = {},
): string {
    let current: CLIConfig | undefined;
    try {
        current = text === undefined ? undefined : parseConfigText(text, configPath);
    } catch (error) {
        if (!replaceInvalid) {throw error;}
    }
    return dumpConfig(change(current));
}

function dumpConfig(config: CLIConfig): string {
    return dumpYaml(config, { lineWidth: -1 });
}

/**
 * Write a CLIConfig to disk using atomic write (write-then-rename).
 * Creates parent directory if it does not exist. Server code changes the file
 * with {@link updateConfigFile}; this one refuses when `coc-server` owns it.
 */
export function writeConfigFile(configPath: string, config: CLIConfig): void {
    assertNodeMayOpenStore('settings');
    const dir = path.dirname(configPath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = configPath + '.tmp';
    fs.writeFileSync(tmpPath, dumpConfig(config), 'utf-8');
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
 * A preloaded config avoids rereading the file and is also used for source tracking.
 */
export function getResolvedConfigWithSource(configPath?: string, preloaded?: CLIConfig): AdminConfigWithSource {
    const fileConfig = preloaded ?? loadConfigFile(configPath);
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

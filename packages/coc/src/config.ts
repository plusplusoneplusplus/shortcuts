/**
 * Resolves CLI configuration from config files and environment variables.
 * Configuration file: ~/.coc/config.yaml
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { resolveDataDir, resolveHomePath } from './data-dir';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { printWarning } from './logger';
import { type CLIConfig, type LoggingConfig, type ResolvedCLIConfig, type ResolvedLoggingConfig } from '@plusplusoneplusplus/coc-shared/coc';
import {
    assertNodeMayOpenStore,
    changeSettingsFile,
    configSourceKeys,
    configSources,
    DEFAULT_BUNDLED_SKILLS,
    defaultConfig,
    dumpYaml,
    getConfigValueAtPath,
    mergeConfigFile,
    parseConfigFile,
} from '@plusplusoneplusplus/coc-native';

// ============================================================================
// Constants
// ============================================================================

/** CoC directory name under home */
export const COC_DIR = '.coc';

/** Default configuration file name (within COC_DIR) */
export const CONFIG_FILE_NAME = 'config.yaml';

export { DEFAULT_BUNDLED_SKILLS };

/** Defaults for every setting. */
export const DEFAULT_CONFIG: ResolvedCLIConfig = defaultConfig();

/**
 * Source indicator for each config field.
 * 'runtime' marks a value overlaid from live infrastructure (e.g. the actual
 * bound listening address) rather than the config file or a static default.
 */
export type ConfigFieldSource = 'default' | 'file' | 'runtime';

/** The settings whose source is reported (flat, with dot notation for nested ones). */
export const CONFIG_SOURCE_KEYS: readonly string[] = configSourceKeys();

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
 * Build a flat map of default values for all tracked config source keys.
 * Keyed by the same dot-notation used in `sources`.
 */
export function getDefaultValues(): Record<ConfigSourceKey, unknown> {
    const defaults = {} as Record<ConfigSourceKey, unknown>;
    for (const key of CONFIG_SOURCE_KEYS) {
        defaults[key] = getConfigValueAtPath(DEFAULT_CONFIG, key);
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
    const { config, droppedRetiredRouting } = parseConfigFile(content, filePath);
    if (droppedRetiredRouting) {
        printWarning(`Ignoring removed OpenCode provider routing in ${filePath}. Save routing settings to remove it from the file.`);
    }
    return config;
}

/**
 * Change the config file: `change` gets its validated content (`undefined`
 * without a file) and may run again when another write got in first. Rejects
 * for a file that is invalid, unless `replaceInvalid` treats it as missing.
 */
export async function updateConfigFile(
    configPath: string,
    change: (current: CLIConfig | undefined) => CLIConfig,
    { replaceInvalid = false } = {},
): Promise<void> {
    await changeSettingsFile(configPath, text => {
        let current: CLIConfig | undefined;
        try {
            current = text === undefined ? undefined : parseConfigText(text, configPath);
        } catch (error) {
            if (!replaceInvalid) {throw error;}
        }
        return dumpConfig(change(current));
    });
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
    return mergeConfigFile(base, override);
}

/**
 * Get resolved config with per-field source indicators.
 * For each field, reports whether the value comes from the config file or defaults.
 * A preloaded config avoids rereading the file and is also used for source tracking.
 */
export function getResolvedConfigWithSource(configPath?: string, preloaded?: CLIConfig): AdminConfigWithSource {
    const fileConfig = preloaded ?? loadConfigFile(configPath);
    return {
        resolved: mergeConfig(DEFAULT_CONFIG, fileConfig),
        sources: configSources(fileConfig),
        configFilePath: getConfigFilePath(),
    };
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
 * Fails when the chats are in a Postgres database (`coc admin move-db`): only a
 * coc-server that runs without Node opens that one.
 */
export function createProcessStore(
    dataDir: string,
    backend?: 'file' | 'sqlite',
): SqliteProcessStore {
    if (backend === 'file') {
        printWarning('store.backend: file is unsupported; using the SQLite process store.');
    }
    if (fs.existsSync(path.join(dataDir, 'chat-database.json'))) {
        throw new Error('the chats are in a Postgres database, which only a CoC that runs without Node can open. Remove COC_SERVER_WITHOUT_NODE=0, or run `coc admin move-db --back`');
    }
    return new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
}

/**
 * The config file's rules, natively (`rust/core/src/config_file`): what
 * `config.yaml` may hold, the config it resolves to with the defaults, and
 * changes to its settings. coc and coc-server share them.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { AdminConfigFieldRuntime, CLIConfig, ResolvedCLIConfig } from './shared-config';

/** The slice of the addon this capability needs. */
export interface NativeConfigFileAddon {
    configFileRun: typeof Bindings.configFileRun;
}

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeConfigFile(): NativeConfigFileAddon {
    const addon = loadNativeAddon() as unknown as NativeConfigFileAddon | null;
    if (typeof addon?.configFileRun === 'function') return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the config file capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

function run<T>(op: { op: string } & Record<string, unknown>): T {
    return JSON.parse(loadNativeConfigFile().configFileRun(JSON.stringify(op))) as T;
}

/** What a config file's text holds; `config` is absent for a file without settings. Throws for an invalid one, naming `filePath`. */
export function parseConfigFile(text: string, filePath: string): { config?: CLIConfig; droppedRetiredRouting: boolean } {
    return run({ op: 'parse', text, filePath });
}

/** The config with its known keys first; throws an error that lists every problem. */
export function validateConfigFile(config: unknown): CLIConfig {
    return run({ op: 'validate', config });
}

/** The config without a file. */
export function defaultConfig(): ResolvedCLIConfig {
    return run({ op: 'defaults' });
}

/** Each setting from `override`, else from `base`, else its default. */
export function mergeConfigFile(base: ResolvedCLIConfig, override?: CLIConfig): ResolvedCLIConfig {
    return run({ op: 'merge', base, override });
}

/** The settings whose source is reported. */
export function configSourceKeys(): string[] {
    return run({ op: 'sourceKeys' });
}

/** Where each of those comes from, given the file's config. */
export function configSources(config: CLIConfig | undefined): Record<string, 'default' | 'file'> {
    return run({ op: 'sources', config });
}

/** A changed setting. */
export interface ConfigChangeEffect {
    field: string;
    runtime: AdminConfigFieldRuntime;
    requiresRestart: boolean;
}

/** The config with `patch` saved and the settings in `remove` dropped, or a thrown error that says what doesn't fit. */
export function updateConfigFileSettings(
    config: CLIConfig | undefined,
    patch: Record<string, unknown>,
    remove: readonly string[],
): { config: CLIConfig; effects: ConfigChangeEffect[] } {
    return run({ op: 'update', config, patch, remove });
}

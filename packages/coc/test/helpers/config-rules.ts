/** The config file's rules, in the shapes the config tests read them. */
import {
    ADMIN_SETTING_DEFINITIONS, applyAdminSettingValue, CONFIG_SPEC, configSources, flattenSpec, validateAdminSettingValue, validateConfigFile,
    type CLIConfig,
} from '@plusplusoneplusplus/coc-native';

export const CLIConfigSchema = {
    parse: (config: unknown): CLIConfig => validateConfigFile(config),
    safeParse(config: unknown): { success: boolean; data?: CLIConfig; error?: Error } {
        try {
            return { success: true, data: validateConfigFile(config) };
        } catch (error) {
            return { success: false, error: error as Error };
        }
    },
};

/** Each setting the dashboard may change, with its check and its change to a config. */
export const ADMIN_CONFIG_FIELDS = ADMIN_SETTING_DEFINITIONS.map(def => ({
    key: def.key,
    runtime: def.runtime,
    validate: (value: unknown) => validateAdminSettingValue(def, value),
    apply: (config: CLIConfig, value: unknown) => applyAdminSettingValue(config, def, value),
}));
export type AdminConfigFieldSpec = (typeof ADMIN_CONFIG_FIELDS)[number];

/** The settings the dashboard can't change that take the file's value, else the default. */
const FILE_ONLY_LEAVES = flattenSpec(CONFIG_SPEC)
    .filter(({ leaf }) => leaf.runtime === undefined && !leaf.customMerge)
    .map(({ key, leaf }) => ({ key, default: leaf.default, sourceTracked: leaf.sourceTracked }));
export const FILE_ONLY_TOP_LEVEL_LEAVES = FILE_ONLY_LEAVES.filter(leaf => !leaf.key.includes('.'));
export const FILE_ONLY_NAMESPACE_LEAVES = FILE_ONLY_LEAVES.filter(leaf => leaf.key.includes('.'));

export const sourceOf = (key: string, config: CLIConfig) => configSources(config)[key];

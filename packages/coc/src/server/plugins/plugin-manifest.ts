/**
 * Reading plugin folders and marketplace catalogs lives in coc-native
 * (`rust/core/src/plugins`); this module keeps the import path the sandbox
 * plugin code uses.
 */

export {
    MARKETPLACE_FILES, PLUGIN_JSON_FILES, PLUGIN_MAX_DEPTH, PluginInputError,
    isValidPluginName, parseGitHubRepo, parsePluginSource, readMarketplace, readPluginManifest,
} from '@plusplusoneplusplus/coc-native';
export type {
    MarketplaceCatalog, MarketplaceEntry, PluginComponents, PluginFormat, PluginManifestSummary, PluginProvider, PluginSourceSpec,
} from '@plusplusoneplusplus/coc-native';

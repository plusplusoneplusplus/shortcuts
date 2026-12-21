/**
 * MCP server config files, read natively (`rust/core/src/mcp_config.rs`).
 * coc-agent-sdk's `mcp-config-loader.ts` drives it.
 *
 * Rust reads and parses `~/.copilot/mcp-config.json` (global) and
 * `.vscode/mcp.json` (workspace), normalizes workspace entries to the SDK's
 * shape, defaults `tools` to `["*"]`, caches one result per path and merges
 * sources (later wins, explicit `{}` turns every server off). Server maps
 * cross as JSON text. The caller picks the paths and logs.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

export type NativeMcpConfigCache = Bindings.NativeMcpConfigCache;
export type McpConfigFileLoad = Bindings.McpConfigFileLoad;
export type McpSkippedServer = Bindings.McpSkippedServer;

/** The slice of the addon this capability needs. */
export interface NativeMcpConfigAddon {
    NativeMcpConfigCache: typeof Bindings.NativeMcpConfigCache;
    mergeMcpServers: typeof Bindings.mergeMcpServers;
}

function isMcpConfigAddon(addon: unknown): addon is NativeMcpConfigAddon {
    const candidate = addon as Partial<NativeMcpConfigAddon> | null;
    return typeof candidate?.NativeMcpConfigCache === 'function'
        && typeof candidate.mergeMcpServers === 'function';
}

let cached: NativeMcpConfigAddon | undefined;

/** Required MCP config capability; a missing or stale addon is a hard error. */
export function loadNativeMcpConfig(): NativeMcpConfigAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isMcpConfigAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the MCP config capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** A new, empty per-path cache of MCP config file reads. */
export function createMcpConfigCache(): NativeMcpConfigCache {
    return new (loadNativeMcpConfig().NativeMcpConfigCache)();
}

/** Merge `{ name: config }` maps, later ones winning; an explicit `{}` turns every server off. */
export function mergeMcpServerMaps<T>(layers: Array<Record<string, T>>, explicit?: Record<string, T>): Record<string, T> {
    const merged = loadNativeMcpConfig().mergeMcpServers(
        layers.map(layer => JSON.stringify(layer)),
        explicit === undefined ? undefined : JSON.stringify(explicit),
    );
    return JSON.parse(merged) as Record<string, T>;
}
